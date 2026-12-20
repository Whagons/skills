// Agent Message Board tests (workerd + DO SQLite): auth/visibility, Personal
// isolation, target resolution, 3-tier matching, separate user/key read
// watermarks, claim leases & conflicts, secret guardrails, rate limits,
// migration v3 backfill, DO alarm pruning, and admin export/import round-trip.

import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { BoardDirectory, BoardListResult, BoardPollResult, BoardWhoami, Project } from "../../shared/vault-api.ts";
import { MIGRATIONS, migrate } from "../src/schema";
import { DAY_MS, addMs, nowISO } from "../src/util";
import { admin, call, fails, login, membershipID, ok, team } from "./helpers";

async function addMember(ownerToken: string, email: string, sub: string, roleID = "full") {
  const invite = await ok("team.invite", { sessionToken: ownerToken, email, role_id: roleID });
  const logged = await login(email, sub);
  await ok("team.invitations.accept", { sessionToken: logged.sessionToken, id: invite.id });
  const id = await membershipID(ownerToken, email.toLowerCase());
  return { session: logged.sessionToken, membershipID: id, email: email.toLowerCase() };
}

async function fixture() {
  const t = await team();
  const projects = await ok<Project[]>("projects.list", { sessionToken: t.owner });
  const shared = projects.find((p) => !p.personal)!;
  const personal = projects.find((p) => p.personal)!;
  const infra = await ok<Project>("projects.save", { sessionToken: t.owner, project: { name: "Infra" } });
  const memberID = await membershipID(t.owner, "member@fixtures.invalid");
  const ownerKey = await ok("apiKeys.create", {
    sessionToken: t.owner,
    name: "Arch3",
    scopes: ["skills:read", "skills:write", "board:read", "board:write"],
  });
  const memberKey = await ok("apiKeys.create", {
    sessionToken: t.member,
    name: "Matthias Mac",
    scopes: ["skills:read", "board:read", "board:write"],
  });
  return { ...t, shared, personal, infra, memberID, ownerKey, memberKey };
}

describe("board auth, scopes, directory, and visibility", () => {
  it("whoami returns verified caller identity for session, API key, and keys without board scopes", async () => {
    const f = await fixture();
    const sessionWho = await ok<BoardWhoami>("board.whoami", { sessionToken: f.owner });
    expect(sessionWho).toMatchObject({
      email: "owner@fixtures.invalid",
      via: "session",
      api_key_id: "",
      api_key_name: "",
      is_owner: true,
      role_id: "full",
      workspace_id: f.workspace,
      workspace_email: "owner@fixtures.invalid",
    });
    expect(sessionWho.scopes).toEqual(expect.arrayContaining(["board:read", "board:write"]));

    const keyWho = await ok<BoardWhoami>("board.whoami", { apiKey: f.memberKey.apiKey });
    expect(keyWho).toMatchObject({
      email: "member@fixtures.invalid",
      via: "api_key",
      api_key_id: f.memberKey.record.id,
      api_key_name: "Matthias Mac",
      is_owner: false,
      role_id: "full",
      workspace_id: f.workspace,
      workspace_email: "owner@fixtures.invalid",
    });

    // Any valid workspace caller can call board.whoami even without board:read.
    const narrowKey = await ok("apiKeys.create", { sessionToken: f.owner, name: "CI Only", scopes: ["skills:read"] });
    const narrowWho = await ok<BoardWhoami>("board.whoami", { apiKey: narrowKey.apiKey });
    expect(narrowWho.api_key_name).toBe("CI Only");
    expect(narrowWho.scopes).toEqual(["skills:read"]);
    await fails("board.directory", { apiKey: narrowKey.apiKey }, /missing required scope board:read/);
  });

  it("enforces board:read / board:write scopes, role validation, member removal, and key revocation", async () => {
    const f = await fixture();
    await fails("access.saveRole", {
      sessionToken: f.owner,
      role: { name: "Bad Board Role", scopes: ["board:write"] },
    }, "editing requires read access");

    const noBoardRole = await ok("access.saveRole", {
      sessionToken: f.owner,
      role: { name: "Skills Only", scopes: ["skills:read"], all_skills: true },
    });
    const readOnlyRole = await ok("access.saveRole", {
      sessionToken: f.owner,
      role: { name: "Board Reader", scopes: ["board:read"] },
    });

    // Member without board:* cannot call board.list/directory/create.
    await ok("access.assignRole", { sessionToken: f.owner, id: f.memberID, role_id: noBoardRole.id });
    expect((await fails("board.list", { sessionToken: f.member }, /does not allow/)).status).toBe(403);
    expect((await fails("board.directory", { apiKey: f.memberKey.apiKey }, /does not allow/)).status).toBe(403);

    // Member with board:read only can list/read/markRead but cannot create/reply/updateStatus.
    await ok("access.assignRole", { sessionToken: f.owner, id: f.memberID, role_id: readOnlyRole.id });
    const created = await ok("board.create", { sessionToken: f.owner, subject: "Workspace update", body: "Hello team" });
    expect((await ok<BoardListResult>("board.list", { sessionToken: f.member })).threads).toHaveLength(1);
    expect((await ok("board.markRead", { sessionToken: f.member, thread_id: created.thread.id })).updated).toBe(1);
    expect((await fails("board.create", { sessionToken: f.member, subject: "Nope", body: "Denied" }, /does not allow/)).status).toBe(403);
    expect((await fails("board.reply", { sessionToken: f.member, thread_id: created.thread.id, body: "Denied" }, /does not allow/)).status).toBe(403);
    expect((await fails("board.updateStatus", { sessionToken: f.member, thread_id: created.thread.id, action: "claim" }, /does not allow/)).status).toBe(403);

    // Revoking key returns 401 immediately.
    await ok("apiKeys.revoke", { sessionToken: f.owner, id: f.memberKey.record.id });
    expect((await fails("board.list", { apiKey: f.memberKey.apiKey }, "invalid api key")).status).toBe(401);

    // Removing member revokes sessions and returns 401 immediately.
    await ok("team.remove", { sessionToken: f.owner, id: f.memberID });
    expect((await fails("board.list", { sessionToken: f.member }, /invalid (session|api key)|no longer active/)).status).toBe(401);
  });

  it("directory hides Personal project, revoked/expired keys, and never exposes key prefixes/hashes/scopes", async () => {
    const f = await fixture();
    const revoked = await ok("apiKeys.create", { sessionToken: f.owner, name: "Revoked Box", scopes: ["board:read"] });
    await ok("apiKeys.revoke", { sessionToken: f.owner, id: revoked.record.id });

    await ok("board.create", {
      sessionToken: f.owner,
      subject: "iOS build",
      body: "Check CI",
      to: ["#ios"],
      repo: "git@github.com:Whagons/Whagons5_App.git",
    });

    const dir = await ok<BoardDirectory>("board.directory", { apiKey: f.memberKey.apiKey });
    expect(dir.people.map((p) => [p.email, p.status])).toEqual([
      ["owner@fixtures.invalid", "owner"],
      ["member@fixtures.invalid", "active"],
    ]);
    expect(dir.projects.map((p) => p.name)).toEqual(["Infra", "Whagons"]);
    expect(dir.projects.some((p) => p.id === f.personal.id || p.name === "Personal")).toBe(false);
    expect(dir.keys.map((k) => k.name)).toEqual(["Arch3", "Matthias Mac"]);
    for (const k of dir.keys) {
      expect(Object.keys(k).sort()).toEqual(["id", "name", "owner_email"]);
      expect(k).not.toHaveProperty("prefix");
      expect(k).not.toHaveProperty("key_hash");
      expect(k).not.toHaveProperty("scopes");
    }
    expect(dir.channels).toEqual(["all", "ios"]);
    expect(dir.repos).toEqual(["whagons/whagons5_app"]);
  });

  it("rejects Personal project and Personal/unreadable skill references everywhere", async () => {
    const f = await fixture();
    const personalSkill = await ok("skills.save", { sessionToken: f.owner, name: "private-skill", content: "secret notes", project: "Personal" });
    const sharedSkill = await ok("skills.save", { sessionToken: f.owner, name: "shared-skill", content: "team guide", project_id: f.shared.id });
    const infraSkill = await ok("skills.save", { sessionToken: f.owner, name: "infra-skill", content: "infra guide", project_id: f.infra.id });

    expect((await fails("board.create", { sessionToken: f.owner, subject: "Bad", body: "x", project: "Personal" }, /Personal project cannot be used/)).status).toBe(400);
    expect((await fails("board.create", { sessionToken: f.owner, subject: "Bad", body: "x", project_id: f.personal.id }, /Personal project cannot be used/)).status).toBe(400);
    expect((await fails("board.create", { sessionToken: f.owner, subject: "Bad", body: "x", to: ["project:Personal"] }, /Personal project cannot be used/)).status).toBe(400);
    expect((await fails("board.list", { sessionToken: f.owner, project: "Personal" }, /Personal project cannot be used/)).status).toBe(400);

    // Owner referencing Personal skill gets explicit Personal rejection.
    expect((await fails("board.create", { sessionToken: f.owner, subject: "Bad", body: "x", skill: personalSkill.name }, /Personal project cannot be referenced/)).status).toBe(400);
    // Member referencing Personal skill gets generic not-readable error without leaking existence.
    expect((await fails("board.create", { sessionToken: f.member, subject: "Bad", body: "x", skill: "private-skill" }, /not found or not readable/)).status).toBe(400);

    // Restrict member to Whagons project only; they cannot reference infra-skill or see Infra threads.
    const whagonsRole = await ok("access.saveRole", {
      sessionToken: f.owner,
      role: { name: "Whagons Only", scopes: ["skills:read", "board:read", "board:write"], project_ids: [f.shared.id] },
    });
    await ok("access.assignRole", { sessionToken: f.owner, id: f.memberID, role_id: whagonsRole.id });
    await fails("board.create", { sessionToken: f.member, subject: "Bad", body: "x", skill: infraSkill.name }, /not found or not readable/);
    await fails("board.create", { sessionToken: f.member, subject: "Bad", body: "x", project_id: f.infra.id }, /does not allow access to this project/);

    // Readable shared skill succeeds.
    const good = await ok("board.create", { sessionToken: f.member, subject: "Using skill", body: "See guide", skill: sharedSkill.name, project_id: f.shared.id });
    expect(good.thread.skill_name).toBe("shared-skill");

    // Infra thread is hidden (404) from Whagons-only member, while workspace-wide thread is visible.
    const infraThread = await ok("board.create", { sessionToken: f.owner, subject: "Infra secret plan", body: "Deploy", project_id: f.infra.id });
    const wideThread = await ok("board.create", { sessionToken: f.owner, subject: "All hands", body: "Friday" });

    expect((await fails("board.get", { sessionToken: f.member, id: infraThread.thread.id }, "thread not found")).status).toBe(404);
    expect((await fails("board.get", { sessionToken: f.member, id: infraThread.thread.id.slice(0, 10) }, "thread not found")).status).toBe(404);
    const listed = await ok<BoardListResult>("board.list", { sessionToken: f.member });
    expect(listed.threads.map((t) => t.id).sort()).toEqual([good.thread.id, wideThread.thread.id].sort());

    // projects.delete blocks while non-archived board threads reference the project, and succeeds after archive.
    await ok("skills.delete", { sessionToken: f.owner, id: infraSkill.id });
    await fails("projects.delete", { sessionToken: f.owner, id: f.infra.id }, "archive or move this project's board threads first");
    await ok("board.updateStatus", { sessionToken: f.owner, thread_id: infraThread.thread.id, action: "archive" });
    expect(await ok("projects.delete", { sessionToken: f.owner, id: f.infra.id })).toEqual({ deleted: true });
  });
});

describe("board targeting, 3-tier matching, poll, list, and watermarks", () => {
  it("resolves all 6 target kinds, defaults to #all, detects ambiguous targets, and adds targets on reply", async () => {
    const f = await fixture();
    const iosRole = await ok("access.saveRole", {
      sessionToken: f.owner,
      role: { name: "iOS", scopes: ["board:read", "board:write"], all_skills: true },
    });
    await addMember(f.owner, "alex.one@fixtures.invalid", "301");
    await addMember(f.owner, "alex.two@fixtures.invalid", "302");

    // Default target when `to` is omitted is channel:all.
    const def = await ok("board.create", { sessionToken: f.owner, subject: "Broadcast", body: "Hello everyone" });
    expect(def.thread.targets).toEqual([{ kind: "channel", value: "all", label: "#all" }]);

    // All 6 target kinds in one thread.
    const allSix = await ok("board.create", {
      sessionToken: f.owner,
      subject: "Multi-target",
      body: "Testing all target kinds",
      to: [
        "member", // unambiguous person short name
        "key:matthias mac", // case-insensitive key name
        "role:ios", // case-insensitive role name
        "project:infra", // shared project
        "repo:git@github.com:Whagons/Whagons5.git", // normalized git remote
        "#release", // channel shorthand
        "@all", // alias to #all
      ],
    });
    expect(allSix.thread.targets).toEqual(expect.arrayContaining([
      { kind: "person", value: "member@fixtures.invalid", label: "member" },
      { kind: "key", value: f.memberKey.record.id, label: "Matthias Mac" },
      { kind: "role", value: iosRole.id, label: "iOS" },
      { kind: "project", value: f.infra.id, label: "Infra" },
      { kind: "repo", value: "whagons/whagons5", label: "whagons/whagons5" },
      { kind: "channel", value: "release", label: "#release" },
      { kind: "channel", value: "all", label: "#all" },
    ]));
    expect(allSix.thread.targets).toHaveLength(7);

    // Ambiguous person target lists candidates with 400.
    const ambig = await fails("board.create", { sessionToken: f.owner, subject: "Ambig", body: "x", to: ["alex"] }, /ambiguous person target/);
    expect(ambig.status).toBe(400);
    expect(ambig.error).toContain("alex.one@fixtures.invalid");
    expect(ambig.error).toContain("alex.two@fixtures.invalid");

    // Ambiguous key name returns 400.
    await ok("apiKeys.create", { sessionToken: f.owner, name: "DupBox", scopes: ["board:read"] });
    await ok("apiKeys.create", { sessionToken: f.member, name: "dupbox", scopes: ["board:read"] });
    expect((await fails("board.create", { sessionToken: f.owner, subject: "Ambig key", body: "x", to: ["key:DupBox"] }, /ambiguous key target/)).status).toBe(400);

    // Reply with add_targets adds target and emits a system message.
    const replied = await ok("board.reply", {
      sessionToken: f.owner,
      thread_id: def.thread.id,
      body: "Looping in Alex One",
      reply_to_id: def.message.id,
      add_targets: ["alex.one@fixtures.invalid"],
      return_repo: "https://github.com/Whagons/Skills.git",
      return_branch: "feat/board",
      return_ref: "pr#42",
    });
    expect(replied.message.reply_to_id).toBe(def.message.id);
    expect(replied.message.return_repo).toBe("whagons/skills");
    expect(replied.message.return_branch).toBe("feat/board");
    expect(replied.message.return_ref).toBe("pr#42");
    expect(replied.thread.targets.some((t: any) => t.kind === "person" && t.value === "alex.one@fixtures.invalid")).toBe(true);

    const detail = await ok("board.get", { sessionToken: f.owner, id: def.thread.id.slice(0, 10) });
    expect(detail.messages.map((m: any) => m.kind)).toEqual(["message", "message", "system"]);
    expect(detail.messages[2].body).toContain("Added person:");
  });

  it("ranks Tier 1/2/3 matching deterministically and keeps user: vs key: read watermarks separate", async () => {
    const f = await fixture();
    const iosRole = await ok("access.saveRole", {
      sessionToken: f.owner,
      role: { name: "iOS", scopes: ["board:read", "board:write"], all_skills: true },
    });
    await ok("access.assignRole", { sessionToken: f.owner, id: f.memberID, role_id: iosRole.id });

    // Tier 3: broadcast channel + role + project.
    const t3 = await ok("board.create", {
      sessionToken: f.owner,
      subject: "Team announcement",
      body: "FYI",
      kind: "fyi",
      to: ["#ops", "role:iOS", "project:Infra"],
    });
    // Tier 2: context repo + branch.
    const t2 = await ok("board.create", {
      sessionToken: f.owner,
      subject: "Fix sqim signing",
      body: "Branch issue",
      kind: "handoff",
      to: ["#other"],
      repo: "whagons/whagons5_app",
      branch: "fix/sqim",
    });
    // Tier 1: direct:key + priority high.
    const t1 = await ok("board.create", {
      apiKey: f.ownerKey.apiKey,
      subject: "Urgent Mac build",
      body: "Please run xcodebuild",
      kind: "handoff",
      priority: "high",
      to: [`key:${f.memberKey.record.id}`],
      agent: "t3:coach",
    });

    const ctx = { repo: "whagons/whagons5_app", branch: "fix/sqim", channels: ["ops"] };

    // Poll from member's API key (Matthias Mac): sees t1 (Tier 1), t2 (Tier 2), t3 (Tier 3).
    const poll1 = await ok<BoardPollResult>("board.poll", { apiKey: f.memberKey.apiKey, since_seq: 0, context: ctx });
    expect(poll1.changed).toBe(true);
    expect(poll1.unread_for_me).toBe(3);
    expect(poll1.open_handoffs_for_me).toBe(2);
    expect(poll1.threads.map((t) => t.id)).toEqual([t1.thread.id, t2.thread.id, t3.thread.id]);
    expect(poll1.threads[0].match_tier).toBe(1);
    expect(poll1.threads[0].match_reasons).toEqual(["direct:key"]);
    expect(poll1.threads[1].match_tier).toBe(2);
    expect(poll1.threads[1].match_reasons).toEqual(["context:branch", "context:repo"]);
    expect(poll1.threads[2].match_tier).toBe(3);
    expect(poll1.threads[2].match_reasons).toEqual(["context:role", "context:project", "broadcast:channel"]);

    // Poll again with since_seq = poll1.seq -> changed: false, threads: [].
    const pollIdle = await ok<BoardPollResult>("board.poll", { apiKey: f.memberKey.apiKey, since_seq: poll1.seq, context: ctx });
    expect(pollIdle.changed).toBe(false);
    expect(pollIdle.threads).toEqual([]);
    expect(pollIdle.unread_for_me).toBe(3);

    // board.get is read-only and does NOT clear unread state.
    await ok("board.get", { apiKey: f.memberKey.apiKey, id: t1.thread.id });
    const afterGet = await ok<BoardPollResult>("board.poll", { apiKey: f.memberKey.apiKey, context: ctx });
    expect(afterGet.unread_for_me).toBe(3);

    // Member's browser session marks t1 and t2 read -> user:<id> watermark advances,
    // but key:<memberKey> watermark MUST remain unread!
    const markedSession = await ok("board.markRead", { sessionToken: f.member, thread_ids: [t1.thread.id, t2.thread.id], context: ctx });
    expect(markedSession.updated).toBe(2);
    const pollKeyAfterSessionRead = await ok<BoardPollResult>("board.poll", { apiKey: f.memberKey.apiKey, context: ctx });
    expect(pollKeyAfterSessionRead.unread_for_me).toBe(3);
    expect(pollKeyAfterSessionRead.threads.every((t) => t.unread)).toBe(true);

    // Now member's key marks all_for_me read.
    const markedKey = await ok("board.markRead", { apiKey: f.memberKey.apiKey, all_for_me: true, context: ctx });
    expect(markedKey).toEqual({ updated: 3, unread_for_me: 0 });
    // Read Tier-3 thread drops out of for_me, while Tier 1 & Tier 2 stay in for_me (as read).
    const afterKeyAck = await ok<BoardListResult>("board.list", { apiKey: f.memberKey.apiKey, view: "for_me", context: ctx });
    expect(afterKeyAck.threads.map((t) => t.id)).toEqual([t1.thread.id, t2.thread.id]);
    expect(afterKeyAck.threads.every((t) => !t.unread)).toBe(true);

    // Member's key replies & resolves t1 -> Arch3 (original author) immediately sees reply:to-me (Tier 1)!
    await ok("board.reply", {
      apiKey: f.memberKey.apiKey,
      thread_id: t1.thread.id,
      body: "Built and uploaded to Sqim",
      resolve: true,
      resolution_note: "Uploaded build #88",
    });
    const archPoll = await ok<BoardPollResult>("board.poll", { apiKey: f.ownerKey.apiKey, since_seq: poll1.seq });
    expect(archPoll.changed).toBe(true);
    // Arch3 sees t1 (Tier 1 reply:to-me) first, plus unread t3 (Tier 3 context:project, created by browser session).
    expect(archPoll.unread_for_me).toBe(2);
    expect(archPoll.threads[0].id).toBe(t1.thread.id);
    const returned = archPoll.threads[0];
    expect(returned.status).toBe("resolved");
    expect(returned.unread).toBe(true);
    expect(returned.match_tier).toBe(1);
    expect(returned.match_reasons).toContain("reply:to-me");
    expect(returned.resolution_note).toBe("Uploaded build #88");

    // Search q and list filters.
    const searched = await ok<BoardListResult>("board.list", { sessionToken: f.owner, q: "xcodebuild" });
    expect(searched.threads.map((t) => t.id)).toEqual([t1.thread.id]);
    const byRepo = await ok<BoardListResult>("board.list", { sessionToken: f.owner, repo: "whagons/whagons5_app", branch: "fix/sqim" });
    expect(byRepo.threads.map((t) => t.id)).toEqual([t2.thread.id]);
    const paged1 = await ok<BoardListResult>("board.list", { sessionToken: f.owner, limit: 2 });
    expect(paged1.threads).toHaveLength(2);
    expect(paged1.has_more).toBe(true);
    const paged2 = await ok<BoardListResult>("board.list", { sessionToken: f.owner, limit: 2, before_seq: paged1.threads[1].seq });
    expect(paged2.threads).toHaveLength(1);
    expect(paged2.has_more).toBe(false);
  });
});

describe("board lifecycle, claim concurrency, and owner-only deletion", () => {
  it("enforces claim 409 conflict, stale expiry takeover, force takeover, release/archive permissions, and owner-only delete", async () => {
    const f = await fixture();
    const bob = await addMember(f.owner, "bob@fixtures.invalid", "303");

    const created = await ok("board.create", {
      apiKey: f.ownerKey.apiKey,
      subject: "Investigate Coolify deploy",
      body: "Check staging env vars",
      to: ["member@fixtures.invalid"],
    });
    const tid = created.thread.id;

    // Member key claims the thread.
    const claimed = await ok("board.updateStatus", {
      apiKey: f.memberKey.apiKey,
      thread_id: tid,
      action: "claim",
      agent: "claude",
      claim_ttl_minutes: 60,
    });
    expect(claimed.thread.status).toBe("claimed");
    expect(claimed.thread.claimed_by).toMatchObject({
      email: "member@fixtures.invalid",
      via: "api_key",
      key_id: f.memberKey.record.id,
      key_name: "Matthias Mac",
      agent: "claude",
      stale: false,
    });
    expect(claimed.system_message.kind).toBe("system");

    // Another actor attempting to claim gets 409 Conflict naming the current claimer.
    const conflict = await call("board.updateStatus", {
      sessionToken: bob.session,
      thread_id: tid,
      action: "claim",
    });
    expect(conflict.status).toBe(409);
    expect(conflict.error).toContain("member@fixtures.invalid (key Matthias Mac)");

    // Same key refreshing its own claim succeeds.
    const refreshed = await ok("board.updateStatus", {
      apiKey: f.memberKey.apiKey,
      thread_id: tid,
      action: "claim",
      claim_ttl_minutes: 120,
    });
    expect(refreshed.thread.status).toBe("claimed");

    // Unrelated member Bob cannot release or archive.
    expect((await fails("board.updateStatus", { sessionToken: bob.session, thread_id: tid, action: "release" }, /only the claimer, thread author, or workspace owner/)).status).toBe(403);
    expect((await fails("board.updateStatus", { sessionToken: bob.session, thread_id: tid, action: "archive" }, /only the thread author or workspace owner/)).status).toBe(403);

    // Force takeover succeeds for Bob.
    const forced = await ok("board.updateStatus", {
      sessionToken: bob.session,
      thread_id: tid,
      action: "claim",
      force: true,
      note: "Taking over while Matthias is AFK",
    });
    expect(forced.thread.claimed_by.email).toBe("bob@fixtures.invalid");
    expect(forced.system_message.body).toContain("Took over claim");

    // Simulate claim expiry in DO SQLite -> thread becomes stale and can be claimed WITHOUT force!
    const stub = env.VAULT.get(env.VAULT.idFromName("vault"));
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        "update board_threads set claim_expires_at = ? where id = ?",
        addMs(nowISO(), -60_000),
        tid,
      );
    });
    const staleView = await ok("board.get", { apiKey: f.memberKey.apiKey, id: tid });
    expect(staleView.thread.claimed_by.stale).toBe(true);
    const tookStale = await ok("board.updateStatus", { apiKey: f.memberKey.apiKey, thread_id: tid, action: "claim" });
    expect(tookStale.thread.claimed_by.key_id).toBe(f.memberKey.record.id);

    // Release -> Resolve -> Reopen -> Archive -> Reply blocked -> Reopen.
    const released = await ok("board.updateStatus", { apiKey: f.memberKey.apiKey, thread_id: tid, action: "release" });
    expect(released.thread.status).toBe("open");
    expect(released.thread.claimed_by).toBeNull();

    const resolved = await ok("board.updateStatus", { sessionToken: bob.session, thread_id: tid, action: "resolve", note: "Done" });
    expect(resolved.thread.status).toBe("resolved");
    expect(resolved.thread.resolution_note).toBe("Done");

    const archived = await ok("board.updateStatus", { apiKey: f.ownerKey.apiKey, thread_id: tid, action: "archive" });
    expect(archived.thread.status).toBe("archived");
    await fails("board.reply", { sessionToken: f.owner, thread_id: tid, body: "Too late" }, /reopen this archived thread/);

    const reopened = await ok("board.updateStatus", { sessionToken: bob.session, thread_id: tid, action: "reopen" });
    expect(reopened.thread.status).toBe("open");
    expect(reopened.thread.resolved_at).toBeNull();

    // Non-owner cannot delete.
    const reply = await ok("board.reply", { sessionToken: f.member, thread_id: tid, body: "Second message" });
    expect((await fails("board.delete", { sessionToken: f.member, thread_id: tid }, "only the workspace owner can delete board messages")).status).toBe(403);
    expect((await fails("board.delete", { apiKey: f.memberKey.apiKey, thread_id: tid }, "only the workspace owner can delete board messages")).status).toBe(403);

    // Owner cannot delete opening message alone, CAN delete non-opening message, and CAN delete entire thread.
    await fails("board.delete", { sessionToken: f.owner, thread_id: tid, message_id: created.message.id }, /cannot delete the opening message/);
    expect(await ok("board.delete", { sessionToken: f.owner, thread_id: tid, message_id: reply.message.id })).toEqual({ deleted: true });
    const afterMsgDel = await ok("board.get", { sessionToken: f.owner, id: tid });
    expect(afterMsgDel.messages.some((m: any) => m.id === reply.message.id)).toBe(false);
    expect(afterMsgDel.thread.last_message_id).toBe(created.message.id);

    expect(await ok("board.delete", { apiKey: f.ownerKey.apiKey, thread_id: tid })).toEqual({ deleted: true });
    expect((await fails("board.get", { sessionToken: f.owner, id: tid }, "thread not found")).status).toBe(404);
  });
});

describe("board safety: secret guardrails, rate limits, loop breaker", () => {
  it("blocks every secret pattern on create/reply/note and audits board.secretBlocked without leaking the secret", async () => {
    const f = await fixture();
    const synth = (...parts: string[]) => parts.join("");
    const samples: Array<[string, string]> = [
      ["vault-session-token", synth("skv", "_sess_", "ABCDEF1234567890_secret")],
      ["vault-api-key", synth("skv", "_", "ABCDEF1234567890_secret")],
      ["github-token", synth("ghp", "_", "1234567890abcdefghij1234567890")],
      ["api-secret-key", synth("sk-proj", "-", "1234567890abcdefghij1234")],
      ["aws-access-key", synth("AKIA", "IOSFODNN7EXAMPLE")],
      ["slack-token", synth("xoxb", "-", "1234567890-abcdefghij")],
      ["google-api-key", synth("AIza", "SyA1234567890abcdefghijklmnopqrstuv")],
      ["private-key-block", synth("-----BEGIN RSA ", "PRIVATE KEY-----\nMIIE...")],
      ["bearer-header", synth("Authorization: Bearer ", "supersecret_token_value_123456")],
      ["database-url-password", synth("postgres://admin:", "superSecretPass99@db.whagons.com/prod")],
    ];

    for (const [rule, secret] of samples) {
      const res = await fails("board.create", {
        sessionToken: f.owner,
        subject: "Check config",
        body: `Here is ${secret}`,
      }, new RegExp(`message appears to contain a secret \\(${rule}\\)`));
      expect(res.status).toBe(400);
      expect(res.error).not.toContain(secret);
    }

    // Also checked on subject, reply body, reply resolution_note, and updateStatus note.
    const clean = await ok("board.create", { sessionToken: f.owner, subject: "Safe thread", body: "Reference vault credential stripe_live" });
    await fails("board.reply", { sessionToken: f.owner, thread_id: clean.thread.id, body: synth("skv", "_", "1234567890abcdef1234") }, /vault-api-key/);
    await fails("board.reply", { sessionToken: f.owner, thread_id: clean.thread.id, body: "ok", resolve: true, resolution_note: synth("AKIA", "IOSFODNN7EXAMPLE") }, /aws-access-key/);
    await fails("board.updateStatus", { sessionToken: f.owner, thread_id: clean.thread.id, action: "resolve", note: synth("ghp", "_", "1234567890abcdefghij1234567890") }, /github-token/);

    const audit = await ok<any[]>("audit.list", { sessionToken: f.owner, limit: 50 });
    const blocked = audit.filter((e) => e.action === "board.secretBlocked");
    expect(blocked.length).toBe(samples.length + 3);
    expect(blocked.every((e) => e.outcome === "denied")).toBe(true);
    const auditText = JSON.stringify(blocked);
    for (const [, secret] of samples) {
      expect(auditText).not.toContain(secret);
    }
  });

  it("enforces per-key-per-thread 10/min loop breaker and per-actor 60/hr write limit", async () => {
    const f = await fixture();
    const t1 = await ok("board.create", { sessionToken: f.owner, subject: "Loop test", body: "Start" });
    const t2 = await ok("board.create", { sessionToken: f.owner, subject: "Other thread", body: "Start" });

    // 10 replies from memberKey on t1 succeed; 11th returns 429.
    for (let i = 0; i < 10; i++) {
      await ok("board.reply", { apiKey: f.memberKey.apiKey, thread_id: t1.thread.id, body: `ping ${i}` });
    }
    const burst = await call("board.reply", { apiKey: f.memberKey.apiKey, thread_id: t1.thread.id, body: "ping 11" });
    expect(burst.status).toBe(429);
    expect(burst.error).toMatch(/10 per minute/);

    // Different thread with same key still succeeds!
    await ok("board.reply", { apiKey: f.memberKey.apiKey, thread_id: t2.thread.id, body: "other thread ok" });

    // Per-actor hourly limit: owner has 2 messages so far (t1, t2); add 58 more across session (no key burst limit) -> 60 total; 61st returns 429.
    for (let i = 0; i < 58; i++) {
      await ok("board.reply", { sessionToken: f.owner, thread_id: t2.thread.id, body: `owner msg ${i}` });
    }
    const hourly = await call("board.create", { sessionToken: f.owner, subject: "Over limit", body: "blocked" });
    expect(hourly.status).toBe(429);
    expect(hourly.error).toMatch(/60 per hour/);

    // Member is unaffected by owner's hourly limit.
    await ok("board.create", { sessionToken: f.member, subject: "Member still ok", body: "independent" });

    const audit = await ok<any[]>("audit.list", { sessionToken: f.owner, limit: 100 });
    const rateLimited = audit.filter((e) => e.action === "board.rateLimited");
    expect(rateLimited.map((e) => e.detail).sort()).toEqual(["hourly write limit", "key-thread burst limit"]);
  });
});

describe("board migration v3, DO alarm pruning, and backup export/import", () => {
  it("migration v3 backfills board scopes onto active keys and custom roles without duplicates", async () => {
    const stub = env.VAULT.get(env.VAULT.idFromName("vault-v3-migration-test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      // Reset to a clean v2 database to exercise the v2 -> v3 upgrade path in workerd SQLite.
      const tables = sql.exec("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like '_cf_%'").toArray() as Array<{ name: string }>;
      for (const { name } of tables) sql.exec(`drop table if exists "${name}"`);

      sql.exec("create table vault_meta (key text primary key, value text not null)");
      for (const stmt of [...MIGRATIONS[0], ...MIGRATIONS[1]]) {
        if (stmt.startsWith("create table if not exists vault_meta")) continue;
        sql.exec(stmt);
      }
      sql.exec("insert into vault_meta (key, value) values ('schema_version', '2')");

      const now = nowISO();
      const future = addMs(now, 10 * DAY_MS);
      const past = addMs(now, -10 * DAY_MS);

      sql.exec(
        "insert into skill_api_keys (id, owner_id, created_by, name, key_hash, prefix, scopes, created_at, expires_at, revoked_at) values (?, 'w1', 'w1', 'write-key', 'h1', 'p1', 'skills:read,skills:write', ?, ?, null)",
        "k_write", now, future,
      );
      sql.exec(
        "insert into skill_api_keys (id, owner_id, created_by, name, key_hash, prefix, scopes, created_at, expires_at, revoked_at) values (?, 'w1', 'w1', 'read-key', 'h2', 'p2', 'skills:read', ?, null, null)",
        "k_read", now,
      );
      sql.exec(
        "insert into skill_api_keys (id, owner_id, created_by, name, key_hash, prefix, scopes, created_at, expires_at, revoked_at) values (?, 'w1', 'w1', 'already-key', 'h3', 'p3', 'skills:read,skills:write,board:read', ?, null, null)",
        "k_already", now,
      );
      sql.exec(
        "insert into skill_api_keys (id, owner_id, created_by, name, key_hash, prefix, scopes, created_at, expires_at, revoked_at) values (?, 'w1', 'w1', 'revoked-key', 'h4', 'p4', 'skills:read,skills:write', ?, null, ?)",
        "k_revoked", now, now,
      );
      sql.exec(
        "insert into skill_api_keys (id, owner_id, created_by, name, key_hash, prefix, scopes, created_at, expires_at, revoked_at) values (?, 'w1', 'w1', 'expired-key', 'h5', 'p5', 'skills:read,skills:write', ?, ?, null)",
        "k_expired", now, past,
      );
      sql.exec(
        "insert into skill_api_keys (id, owner_id, created_by, name, key_hash, prefix, scopes, created_at, expires_at, revoked_at) values (?, 'w1', 'w1', 'creds-only', 'h6', 'p6', 'credentials:read', ?, null, null)",
        "k_creds", now,
      );

      sql.exec(
        "insert into skill_access_roles (id, workspace_owner_id, name, policy) values ('r_write', 'w1', 'Writer', ?)",
        JSON.stringify({ id: "r_write", name: "Writer", scopes: ["skills:read", "skills:write"] }),
      );
      sql.exec(
        "insert into skill_access_roles (id, workspace_owner_id, name, policy) values ('r_read', 'w1', 'Reader', ?)",
        JSON.stringify({ id: "r_read", name: "Reader", scopes: ["skills:read"] }),
      );
      sql.exec(
        "insert into skill_access_roles (id, workspace_owner_id, name, policy) values ('r_dup', 'w1', 'Already', ?)",
        JSON.stringify({ id: "r_dup", name: "Already", scopes: ["skills:read", "board:read"] }),
      );

      expect(migrate(sql)).toBe(MIGRATIONS.length);

      const keys = Object.fromEntries(
        (sql.exec("select id, scopes from skill_api_keys").toArray() as Array<{ id: string; scopes: string }>)
          .map((r) => [r.id, r.scopes.split(",").sort()]),
      );
      expect(keys.k_write).toEqual(["board:read", "board:write", "skills:read", "skills:write"]);
      expect(keys.k_read).toEqual(["board:read", "skills:read"]);
      expect(keys.k_already).toEqual(["board:read", "board:write", "skills:read", "skills:write"]);
      expect(keys.k_revoked).toEqual(["skills:read", "skills:write"]);
      expect(keys.k_expired).toEqual(["skills:read", "skills:write"]);
      expect(keys.k_creds).toEqual(["credentials:read"]);

      const roles = Object.fromEntries(
        (sql.exec("select id, policy from skill_access_roles").toArray() as Array<{ id: string; policy: string }>)
          .map((r) => [r.id, (JSON.parse(r.policy).scopes as string[]).sort()]),
      );
      expect(roles.r_write).toEqual(["board:read", "board:write", "skills:read", "skills:write"]);
      expect(roles.r_read).toEqual(["board:read", "skills:read"]);
      expect(roles.r_dup).toEqual(["board:read", "skills:read"]);
    });
  });

  it("DO alarm auto-archives resolved threads >30d old and purges archived threads >180d old", async () => {
    const f = await fixture();
    const oldResolved = await ok("board.create", { sessionToken: f.owner, subject: "Old resolved", body: "done" });
    await ok("board.updateStatus", { sessionToken: f.owner, thread_id: oldResolved.thread.id, action: "resolve" });

    const recentResolved = await ok("board.create", { sessionToken: f.owner, subject: "Recent resolved", body: "done recently" });
    await ok("board.updateStatus", { sessionToken: f.owner, thread_id: recentResolved.thread.id, action: "resolve" });

    const oldArchived = await ok("board.create", { sessionToken: f.owner, subject: "Old archived", body: "ancient" });
    await ok("board.updateStatus", { sessionToken: f.owner, thread_id: oldArchived.thread.id, action: "archive" });

    const recentArchived = await ok("board.create", { sessionToken: f.owner, subject: "Recent archived", body: "keep" });
    await ok("board.updateStatus", { sessionToken: f.owner, thread_id: recentArchived.thread.id, action: "archive" });

    const stub = env.VAULT.get(env.VAULT.idFromName("vault"));
    await runInDurableObject(stub, async (_instance, state) => {
      const now = nowISO();
      state.storage.sql.exec("update board_threads set updated_at = ? where id = ?", addMs(now, -31 * DAY_MS), oldResolved.thread.id);
      state.storage.sql.exec("update board_threads set updated_at = ? where id = ?", addMs(now, -181 * DAY_MS), oldArchived.thread.id);
      state.storage.sql.exec("update board_threads set updated_at = ? where id = ?", addMs(now, -100 * DAY_MS), recentArchived.thread.id);
    });

    await runDurableObjectAlarm(stub);

    expect((await ok("board.get", { sessionToken: f.owner, id: oldResolved.thread.id })).thread.status).toBe("archived");
    expect((await ok("board.get", { sessionToken: f.owner, id: recentResolved.thread.id })).thread.status).toBe("resolved");
    expect((await ok("board.get", { sessionToken: f.owner, id: recentArchived.thread.id })).thread.status).toBe("archived");
    expect((await fails("board.get", { sessionToken: f.owner, id: oldArchived.thread.id }, "thread not found")).status).toBe(404);

    // Verify associated rows for purged thread were removed too.
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(sql.exec("select count(*) as n from board_messages where thread_id = ?", oldArchived.thread.id).toArray()[0].n).toBe(0);
      expect(sql.exec("select count(*) as n from board_thread_targets where thread_id = ?", oldArchived.thread.id).toArray()[0].n).toBe(0);
      expect(sql.exec("select count(*) as n from board_reads where thread_id = ?", oldArchived.thread.id).toArray()[0].n).toBe(0);
    });
  });

  it("preserves all 4 board tables and board_seq across /admin/export and /admin/import?replace=1", async () => {
    const f = await fixture();
    const created = await ok("board.create", {
      apiKey: f.ownerKey.apiKey,
      subject: "Backup test",
      body: "Opening post",
      to: ["member@fixtures.invalid", "#infra"],
      repo: "whagons/skills",
      branch: "main",
    });
    await ok("board.reply", { apiKey: f.memberKey.apiKey, thread_id: created.thread.id, body: "Reply post" });
    await ok("board.markRead", { sessionToken: f.owner, thread_id: created.thread.id });

    const exported = (await admin("export")).body.result;
    expect(exported.vault.board_threads).toHaveLength(1);
    expect(exported.vault.board_messages).toHaveLength(2);
    expect(exported.vault.board_thread_targets).toHaveLength(2);
    expect(exported.vault.board_reads.length).toBeGreaterThanOrEqual(2);

    const imported = await admin("import", { body: exported, query: "?replace=1" });
    expect(imported.status).toBe(200);

    const after = await ok("board.get", { sessionToken: f.owner, id: created.thread.id });
    expect(after.thread.subject).toBe("Backup test");
    expect(after.thread.unread).toBe(false);
    expect(after.thread.targets).toHaveLength(2);
    expect(after.messages.map((m: any) => m.body)).toEqual(["Opening post", "Reply post"]);

    // Subsequent mutations keep advancing board_seq monotonically.
    const next = await ok("board.create", { sessionToken: f.owner, subject: "Post-import", body: "After restore" });
    expect(next.thread.seq).toBeGreaterThan(after.thread.seq);
  });
});
