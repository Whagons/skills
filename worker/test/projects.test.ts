// Projects, the owner-only Personal project, project grants, feedback and
// the server-side publish gate.
import { describe, expect, it } from "vitest";
import type { CredentialSyncRow, Project, SkillSyncRow } from "../../shared/vault-api.ts";
import { call, fails, membershipID, ok, team } from "./helpers";

async function fixture() {
  const t = await team();
  const projects = await ok<Project[]>("projects.list", { sessionToken: t.owner });
  const shared = projects.find((p) => !p.personal)!;
  const personal = projects.find((p) => p.personal)!;
  const membership = await membershipID(t.owner, "member@fixtures.invalid");
  const assign = async (role: Record<string, unknown>) => {
    const saved = await ok("access.saveRole", { sessionToken: t.owner, role: { name: "Member role", ...role } });
    await ok("access.assignRole", { sessionToken: t.owner, id: membership, role_id: saved.id });
    return saved;
  };
  return { ...t, shared, personal, membership, assign };
}

const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");

describe("projects", () => {
  it("every workspace gets a default and a Personal project; records carry project_id", async () => {
    const f = await fixture();
    expect(f.shared.name).toBe("Whagons");
    expect(f.personal.name).toBe("Personal");
    const skill = await ok("skills.save", { sessionToken: f.owner, name: "s1", content: "one two three" });
    expect(skill).toMatchObject({ project_id: f.shared.id, word_count: 3, open_feedback: 0 });
    const listed = (await ok("skills.list", { sessionToken: f.owner }))[0];
    expect(listed).toMatchObject({ project_id: f.shared.id, word_count: 3, open_feedback: 0 });
    const credential = await ok("credentials.save", { sessionToken: f.owner, name: "c1", value: "v" });
    expect(credential.project_id).toBe(f.shared.id);
    const counts = await ok<Project[]>("projects.list", { sessionToken: f.owner });
    expect(counts.find((p) => p.id === f.shared.id)).toMatchObject({ skill_count: 1, credential_count: 1 });
  });

  it("the UI's row sources (owner syncs, member snapshot) carry project_id, word_count and open_feedback", async () => {
    const f = await fixture();
    await f.assign({ scopes: ["skills:read", "credentials:read"], project_ids: [f.shared.id] });
    const skill = await ok("skills.save", { sessionToken: f.owner, name: "rows", content: "---\nname: rows\ndescription: d\n---\none two three" });
    await ok("credentials.save", { sessionToken: f.owner, name: "row-cred", value: "v" });
    await ok("feedback.report", { sessionToken: f.member, skill: "rows", body: "step two is wrong" });
    const expected = { id: skill.id, project_id: f.shared.id, word_count: 3, open_feedback: 1 };
    const workspace = (await ok("auth.me", { sessionToken: f.owner })).workspace_id;
    const synced = await ok<SkillSyncRow[]>("skills.sync", { sessionToken: f.owner, ownerId: workspace });
    expect(synced.find((row) => row.id === skill.id)).toMatchObject(expected);
    const credentials = await ok<CredentialSyncRow[]>("credentials.sync", { sessionToken: f.owner, ownerId: workspace });
    expect(credentials.find((row) => row.name === "row-cred")).toMatchObject({ project_id: f.shared.id });
    const snapshot = await ok<{ vault: { skills: SkillSyncRow[]; credentials: CredentialSyncRow[] } }>("access.snapshot", { sessionToken: f.member });
    expect(snapshot.vault.skills.find((row) => row.id === skill.id)).toMatchObject(expected);
    expect(snapshot.vault.credentials.find((row) => row.name === "row-cred")).toMatchObject({ project_id: f.shared.id });
  });

  it("owner creates, renames and deletes empty projects; Personal is fixed", async () => {
    const f = await fixture();
    const infra = await ok<Project>("projects.save", { sessionToken: f.owner, project: { name: "Infra" } });
    expect(infra).toMatchObject({ name: "Infra", personal: false, skill_count: 0 });
    expect((await ok<Project>("projects.save", { sessionToken: f.owner, project: { id: infra.id, name: "Infra 2" } })).name).toBe("Infra 2");
    await fails("projects.save", { sessionToken: f.owner, project: { name: "x", personal: true } }, "a workspace has exactly one Personal project");
    await fails("projects.save", { sessionToken: f.owner, project: { name: "whagons" } }, "a project with this name already exists");
    await fails("projects.save", { sessionToken: f.member, project: { name: "Nope" } }, "only the workspace owner can manage projects");
    await fails("projects.delete", { sessionToken: f.owner, id: f.personal.id }, "the Personal project cannot be deleted");
    const skill = await ok("skills.save", { sessionToken: f.owner, name: "in-infra", content: "x", project_id: infra.id });
    await fails("projects.delete", { sessionToken: f.owner, id: infra.id }, "move or delete this project's skills and credentials first");
    const moved = await ok("skills.move", { sessionToken: f.owner, id: skill.id, project_id: f.shared.id });
    expect(moved.project_id).toBe(f.shared.id);
    await fails("skills.move", { sessionToken: f.member, id: skill.id, project_id: infra.id }, "only the workspace owner can move items between projects");
    expect(await ok("projects.delete", { sessionToken: f.owner, id: infra.id })).toEqual({ deleted: true });
  });

  it("hides Personal items from members everywhere, even with full access", async () => {
    const f = await fixture();
    await ok("skills.save", { sessionToken: f.owner, name: "shared-skill", content: "shared" });
    const mine = await ok("skills.save", { sessionToken: f.owner, name: "my-notes", content: "private", project: "Personal" });
    const secret = await ok("credentials.save", { sessionToken: f.owner, name: "my-token", value: "private-value", project_id: f.personal.id });
    expect(mine.project_id).toBe(f.personal.id);
    // The member still has the built-in Full access role.
    const memberKey = (await ok("apiKeys.create", { sessionToken: f.member, scopes: ["skills:read", "skills:write", "credentials:read"] })).apiKey;
    expect((await ok("skills.list", { sessionToken: f.member })).map((s: any) => s.name)).toEqual(["shared-skill"]);
    expect((await ok("agent.skills.list", { apiKey: memberKey })).map((s: any) => s.name)).toEqual(["shared-skill"]);
    expect(await ok("credentials.list", { sessionToken: f.member })).toEqual([]);
    const snapshot = await ok("access.snapshot", { sessionToken: f.member });
    expect(JSON.stringify(snapshot)).not.toContain("my-notes");
    expect(JSON.stringify(snapshot)).not.toContain("my-token");
    expect((await ok<Project[]>("projects.list", { sessionToken: f.member })).map((p) => p.name)).toEqual(["Whagons"]);
    await fails("skills.get", { sessionToken: f.member, id: mine.id }, /your role does not allow/);
    await fails("agent.skills.get", { apiKey: memberKey, name: "my-notes" }, /your role does not allow/);
    await fails("credentials.get", { sessionToken: f.member, id: secret.id }, /your role does not allow/);
    // A member cannot overwrite or create into Personal.
    await fails("agent.skills.upload", { apiKey: memberKey, name: "my-notes", content: "overwrite" }, /your role does not allow/);
    await fails("skills.save", { sessionToken: f.member, name: "new", content: "x", project: "Personal" }, /your role does not allow/);
    // Personal is never grantable.
    await fails("access.saveRole", { sessionToken: f.owner, role: { name: "r", scopes: ["skills:read"], project_ids: [f.personal.id] } }, "the Personal project cannot be granted");
    await fails("access.saveRole", { sessionToken: f.owner, role: { name: "r", scopes: ["skills:read"], skill_ids: [mine.id] } }, "items in the Personal project cannot be granted");
    // The owner's own key still syncs Personal items.
    const ownerKey = (await ok("apiKeys.create", { sessionToken: f.owner, scopes: ["skills:read"] })).apiKey;
    await ok("skills.approve", { sessionToken: f.owner, id: mine.id });
    expect((await ok("agent.skills.list", { apiKey: ownerKey })).map((s: any) => s.name).sort()).toEqual(["my-notes", "shared-skill"]);
  });

  it("a project grant covers items added later, and only that project", async () => {
    const f = await fixture();
    const infra = await ok<Project>("projects.save", { sessionToken: f.owner, project: { name: "Infra" } });
    await ok("skills.save", { sessionToken: f.owner, name: "outside", content: "x" });
    const role = await f.assign({ scopes: ["skills:read", "credentials:read"], project_ids: [infra.id] });
    expect(role.project_ids).toEqual([infra.id]);
    expect(await ok("skills.list", { sessionToken: f.member })).toEqual([]);
    const later = await ok("skills.save", { sessionToken: f.owner, name: "deploy", content: "later", project_id: infra.id });
    await ok("credentials.save", { sessionToken: f.owner, name: "infra-token", value: "v", project: "infra" });
    expect((await ok("skills.list", { sessionToken: f.member })).map((s: any) => s.id)).toEqual([later.id]);
    expect((await ok("credentials.get", { sessionToken: f.member, name: "infra-token" })).value).toBe("v");
    const visible = await ok<Project[]>("projects.list", { sessionToken: f.member });
    expect(visible).toEqual([{ id: infra.id, name: "Infra", personal: false, skill_count: 1, credential_count: 1 }]);
    // Grants are stored relationally and survive a client that omits project_ids.
    const state = await ok("access.state", { sessionToken: f.owner });
    const { project_ids: _omit, ...legacy } = state.roles.find((r: any) => r.id === role.id);
    await ok("access.saveRole", { sessionToken: f.owner, role: legacy });
    expect((await ok("skills.list", { sessionToken: f.member })).map((s: any) => s.id)).toEqual([later.id]);
    // Moving the item out of the project removes access.
    await ok("skills.move", { sessionToken: f.owner, id: later.id, project_id: f.shared.id });
    expect(await ok("skills.list", { sessionToken: f.member })).toEqual([]);
  });

  it("a write grant on a project lets members create there but not elsewhere", async () => {
    const f = await fixture();
    const infra = await ok<Project>("projects.save", { sessionToken: f.owner, project: { name: "Infra" } });
    await f.assign({ scopes: ["skills:read", "skills:write"], project_ids: [infra.id] });
    const proposal = await ok("skills.save", { sessionToken: f.member, name: "idea", content: "x", project: "Infra" });
    expect(proposal).toMatchObject({ approved: false, project_id: infra.id });
    await fails("skills.save", { sessionToken: f.member, name: "elsewhere", content: "x" }, "your role does not allow creating items");
  });
});

describe("feedback", () => {
  async function withSkill() {
    const f = await fixture();
    const skill = await ok("skills.save", { sessionToken: f.owner, name: "deploy-guide", content: "Run deploy.sh v1" });
    const readOnly = (await ok("apiKeys.create", { sessionToken: f.member, name: "laptop", scopes: ["skills:read"] })).apiKey as string;
    const writer = (await ok("apiKeys.create", { sessionToken: f.owner, name: "owner cli", scopes: ["skills:read", "skills:write"] })).apiKey as string;
    return { ...f, skill, readOnly, writer };
  }

  it("a read-only API key reports; the report is audited and counted", async () => {
    const f = await withSkill();
    const report = await ok("feedback.report", { apiKey: f.readOnly, skill: "deploy-guide", kind: "outdated", body: "deploy.sh moved to bin/" });
    expect(report).toMatchObject({
      skill_id: f.skill.id, skill_name: "deploy-guide", kind: "outdated", status: "open", resolved_at: null,
      author: "member@fixtures.invalid (key laptop)", skill_revision: f.skill.updated_at,
    });
    expect((await ok("skills.list", { sessionToken: f.owner }))[0].open_feedback).toBe(1);
    expect((await ok("feedback.list", { apiKey: f.readOnly })).map((r: any) => r.id)).toEqual([report.id]);
    expect((await ok("feedback.list", { sessionToken: f.owner, skill: "deploy-guide" }))).toHaveLength(1);
    const audit = await ok("audit.list", { sessionToken: f.owner });
    expect(audit.some((e: any) => e.action === "feedback.report" && e.target_id === f.skill.id)).toBe(true);
    await fails("feedback.report", { apiKey: f.readOnly, skill: "deploy-guide", kind: "bogus", body: "x" }, /feedback kind must be one of/);
    await fails("feedback.report", { apiKey: f.readOnly, skill: "deploy-guide", body: "x".repeat(4001) }, "feedback is limited to 4000 characters");
    await fails("feedback.report", { apiKey: f.readOnly, skill: "missing", body: "x" }, "skill not found");
  });

  it("resolving needs write access on the skill", async () => {
    const f = await withSkill();
    const report = await ok("feedback.report", { apiKey: f.readOnly, skill: f.skill.id, body: "wrong path" });
    await fails("feedback.resolve", { apiKey: f.readOnly, id: report.id, status: "fixed" }, "your role does not allow resolving feedback on this skill");
    const resolved = await ok("feedback.resolve", { apiKey: f.writer, id: report.id, status: "dismissed", note: "works as written" });
    expect(resolved).toMatchObject({ status: "dismissed", note: "works as written", resolved_by: "owner@fixtures.invalid (key owner cli)" });
    expect(await ok("feedback.list", { sessionToken: f.owner })).toEqual([]);
    expect(await ok("feedback.list", { sessionToken: f.owner, status: "all" })).toHaveLength(1);
    const audit = await ok("audit.list", { sessionToken: f.owner });
    expect(audit.filter((e: any) => e.action === "feedback.resolve").map((e: any) => e.outcome).sort()).toEqual(["denied", "ok"]);
  });

  it("publish with resolves closes the reports in the same write", async () => {
    const f = await withSkill();
    const a = await ok("feedback.report", { apiKey: f.readOnly, skill: "deploy-guide", body: "one" });
    const b = await ok("feedback.report", { apiKey: f.readOnly, skill: "deploy-guide", body: "two" });
    const other = await ok("skills.save", { sessionToken: f.owner, name: "other", content: "x" });
    const c = await ok("feedback.report", { apiKey: f.readOnly, skill: other.id, body: "three" });
    await fails("agent.skills.upload", { apiKey: f.writer, name: "deploy-guide", content: "v2", publish: true, resolves: [c.id] }, /is not a report on this skill/);
    const published = await ok("agent.skills.upload", { apiKey: f.writer, name: "deploy-guide", content: "Run bin/deploy.sh", publish: true, resolves: [a.id, b.id] });
    expect(published).toMatchObject({ approved: true, open_feedback: 0 });
    const all = await ok("feedback.list", { sessionToken: f.owner, status: "fixed" });
    expect(all.map((r: any) => r.id).sort()).toEqual([a.id, b.id].sort());
    expect(all[0].note).toBe("fixed by publish");
  });

  it("rate limits reports per caller", async () => {
    const f = await withSkill();
    for (let i = 0; i < 30; i++) await ok("feedback.report", { apiKey: f.readOnly, skill: "deploy-guide", body: `report ${i}` });
    const limited = await call("feedback.report", { apiKey: f.readOnly, skill: "deploy-guide", body: "one more" });
    expect(limited.status).toBe(429);
    // Another caller is unaffected.
    await ok("feedback.report", { sessionToken: f.owner, skill: "deploy-guide", body: "owner report" });
  });

  it("members never see feedback on skills they cannot read", async () => {
    const f = await withSkill();
    const mine = await ok("skills.save", { sessionToken: f.owner, name: "notes", content: "x", project: "Personal" });
    await ok("feedback.report", { sessionToken: f.owner, skill: mine.id, body: "personal note" });
    expect(await ok("feedback.list", { apiKey: f.readOnly })).toEqual([]);
    await fails("feedback.report", { apiKey: f.readOnly, skill: "notes", body: "x" }, "skill not found");
  });
});

describe("publish gate", () => {
  it("rejects banned terms outside Personal, whole word and case-insensitive", async () => {
    const f = await fixture();
    await fails("settings.save", { sessionToken: f.member, banned_terms: ["x"] }, "only the workspace owner can change workspace settings");
    expect(await ok("settings.get", { sessionToken: f.owner })).toEqual({ banned_terms: [] });
    expect(await ok("settings.save", { sessionToken: f.owner, banned_terms: ["Alice", "alice", " bob@example.test ", ""] }))
      .toEqual({ banned_terms: ["Alice", "bob@example.test"] });
    const outcome = await fails("skills.save", { sessionToken: f.owner, name: "s", content: "Ask ALICE before deploying" }, /banned term "Alice"/);
    expect(outcome.error).toContain("the Whagons developer");
    await fails("skills.save", { sessionToken: f.owner, name: "s", summary: "mail BOB@example.test", content: "x" }, /banned term "bob@example.test"/);
    // Whole word only.
    await ok("skills.save", { sessionToken: f.owner, name: "s", content: "Use the Malice detector" });
    // Members' proposals and API keys are gated too.
    const key = (await ok("apiKeys.create", { sessionToken: f.owner, scopes: ["skills:read", "skills:write"] })).apiKey;
    await fails("agent.skills.upload", { apiKey: key, name: "k", content: "alice", publish: true }, /banned term/);
    // Personal is exempt from banned terms but not from size limits.
    const personal = await ok("skills.save", { sessionToken: f.owner, name: "p", content: "alice's notes", project: "Personal" });
    await fails("skills.move", { sessionToken: f.owner, id: personal.id, project_id: f.shared.id }, /banned term "Alice"/);
    await fails("skills.save", { sessionToken: f.owner, name: "p", content: words(2001), project: "Personal" }, /2001 words; the limit is 2000/);
  });

  it("warns over 1000 words and fails over 2000 words or a 300-character description", async () => {
    const f = await fixture();
    const fine = await ok("skills.save", { sessionToken: f.owner, name: "ok", content: words(1000) });
    expect(fine.warnings).toEqual([]);
    const long = await ok("skills.save", { sessionToken: f.owner, name: "long", content: words(1001) });
    expect(long.warnings).toEqual(["skill body is 1001 words; keep skills under 1000 words"]);
    expect(long.word_count).toBe(1001);
    await fails("skills.save", { sessionToken: f.owner, name: "huge", content: words(2001) }, "skill body is 2001 words; the limit is 2000. Split it or move reference material out");
    await fails("skills.save", { sessionToken: f.owner, name: "d", summary: "d".repeat(301), content: "x" }, "skill description is 301 characters; the limit is 300");
    const frontmatter = `---\nname: d\ndescription: ${"d".repeat(301)}\n---\nbody`;
    await fails("skills.save", { sessionToken: f.owner, name: "d", content: frontmatter }, "skill description is 301 characters; the limit is 300");
    // Frontmatter does not count toward the body.
    expect((await ok("skills.save", { sessionToken: f.owner, name: "fm", content: "---\nname: fm\ndescription: short\n---\none two" })).word_count).toBe(2);
  });
});
