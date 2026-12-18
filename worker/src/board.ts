// Agent Message Board: dual-auth (session or API key) workspace messaging,
// deterministic 3-tier matching, claim leases, secret-leak guardrails, and
// retention pruning. See docs/message-board/DESIGN.md.

import {
  BOARD_KINDS, BOARD_LIMITS, BOARD_PRIORITIES, BOARD_STATUSES, BOARD_TARGET_KINDS,
  findBoardSecretRule, normalizeBoardRepo,
  type BoardActor, type BoardClaim, type BoardDirectory, type BoardKind, type BoardListResult,
  type BoardMessage, type BoardPollResult, type BoardPriority, type BoardStatus,
  type BoardTarget, type BoardTargetKind, type BoardThreadSummary, type BoardWhoami,
} from "../../shared/vault-api.ts";
import {
  Ctx, LIMITS, SCOPES, allows, callerAny, type Caller, type Row,
} from "./context";
import {
  DAY_MS, VaultError, addMs, deny, hasControl, hasSpace, int, nowISO, splitCSV, str,
} from "./util";

type Args = Record<string, unknown>;
type FunctionKind = "query" | "mutation";
type BoardFunctionDef = { kind: FunctionKind; handler: (c: Ctx, args: Args) => Promise<unknown> };

// Newlines and tabs are allowed in bodies and notes; other control chars are not.
const BODY_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const CHANNEL_RE = /^[a-z0-9_-]{1,32}$/;
const REPO_RE = /^[a-z0-9._-]+\/[a-z0-9._-]+$/;
const LIST_VIEWS = ["for_me", "all", "mine", "unclaimed", "archived"] as const;
type ListView = (typeof LIST_VIEWS)[number];
const LIST_STATUSES = ["active", "open", "claimed", "resolved", "archived", "all"] as const;
const STATUS_ACTIONS = ["claim", "release", "resolve", "reopen", "archive"] as const;
type StatusAction = (typeof STATUS_ACTIONS)[number];

type BoardContext = { repo: string; branch: string; channels: Set<string> };

type ResolvedCaller = {
  caller: Caller;
  actorID: string;
  actorEmail: string;
  actorName: string;
  via: "session" | "api_key";
  apiKeyID: string;
  apiKeyName: string;
  actorLabel: string;
  readerKey: string;
  roleID: string;
  roleName: string;
  visibleProjects: Set<string>;
};

type ThreadRow = {
  id: string;
  workspace_owner_id: string;
  project_id: string;
  subject: string;
  kind: BoardKind;
  status: BoardStatus;
  priority: BoardPriority;
  repo: string;
  branch: string;
  pr_url: string;
  skill_name: string;
  author_id: string;
  author_email: string;
  author_via: "session" | "api_key";
  author_key_id: string;
  author_key_name: string;
  author_agent: string;
  claimed_by_id: string;
  claimed_by_email: string;
  claimed_by_key_id: string;
  claimed_by_key_name: string;
  claimed_by_agent: string;
  claimed_at: string | null;
  claim_expires_at: string | null;
  resolved_by: string;
  resolved_at: string | null;
  resolution_note: string;
  message_count: number;
  last_message_id: string;
  last_message_at: string;
  last_message_author: string;
  last_message_preview: string;
  seq: number;
  created_at: string;
  updated_at: string;
};

type MessageRow = {
  id: string;
  workspace_owner_id: string;
  thread_id: string;
  reply_to_id: string;
  kind: "message" | "system";
  body: string;
  author_id: string;
  author_email: string;
  author_via: "session" | "api_key";
  author_key_id: string;
  author_key_name: string;
  author_agent: string;
  return_repo: string;
  return_branch: string;
  return_ref: string;
  seq: number;
  created_at: string;
};

type ParticipationInfo = {
  firstSeq: number;
  callerPosted: boolean;
  callerKeyPosted: boolean;
  messages: Array<{ author_id: string; author_via: string; author_key_id: string; seq: number }>;
};

// ---------------------------------------------------------------------------
// IDs, sequence counter, and caller resolution

function randomHexID(prefix: "thr_" | "msg_"): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return prefix + [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function charLen(value: string): number {
  return [...value].length;
}

function makePreview(body: string): string {
  const collapsed = body.replace(/\s+/g, " ").trim();
  const chars = [...collapsed];
  return chars.length > 160 ? chars.slice(0, 159).join("") + "…" : collapsed;
}

function currentBoardSeq(c: Ctx, workspace: string): number {
  const setting = Number(
    c.one<{ value: string }>(
      "select value from skill_workspace_settings where workspace_owner_id = ? and key = 'board_seq'",
      workspace,
    )?.value ?? 0,
  );
  const maxThread = Number(
    c.one<{ s: number | null }>(
      "select max(seq) as s from board_threads where workspace_owner_id = ?",
      workspace,
    )?.s ?? 0,
  );
  return Math.max(
    Number.isFinite(setting) && setting > 0 ? Math.trunc(setting) : 0,
    Number.isFinite(maxThread) && maxThread > 0 ? Math.trunc(maxThread) : 0,
  );
}

function nextBoardSeq(c: Ctx, workspace: string, now: string): number {
  const next = currentBoardSeq(c, workspace) + 1;
  c.run(
    `insert into skill_workspace_settings (workspace_owner_id, key, value, updated_at) values (?, 'board_seq', ?, ?)
     on conflict (workspace_owner_id, key) do update set value = excluded.value, updated_at = excluded.updated_at`,
    workspace, String(next), now,
  );
  return next;
}

function visibleSharedProjectIDs(c: Ctx, caller: Caller): Set<string> {
  const shared = c.all<{ id: string }>(
    "select id from skill_projects where workspace_owner_id = ? and personal = 0",
    caller.workspace,
  );
  const { role, owner } = caller.access;
  if (owner || role.id === "full" || role.all_skills || role.all_credentials) {
    return new Set(shared.map((p) => p.id));
  }
  const granted = new Set(role.project_ids ?? []);
  return new Set(shared.filter((p) => granted.has(p.id)).map((p) => p.id));
}

function canViewThread(threadProjectID: string, visibleProjects: Set<string>, personalID: string): boolean {
  if (!threadProjectID) return true;
  if (threadProjectID === personalID) return false;
  return visibleProjects.has(threadProjectID);
}

function resolveCaller(c: Ctx, caller: Caller): ResolvedCaller {
  const actorID = caller.identity.ownerID;
  const user = c.one<{ email: string; name: string }>("select email, name from skill_users where owner_id = ?", actorID);
  const actorEmail = (user?.email ?? "").trim().toLowerCase();
  const actorName = (user?.name ?? "").trim();
  const via: "session" | "api_key" = caller.key ? "api_key" : "session";
  const apiKeyID = caller.key?.keyID ?? "";
  const apiKeyName = apiKeyID
    ? (c.one<{ name: string }>("select name from skill_api_keys where id = ?", apiKeyID)?.name ?? "")
    : "";
  const baseEmail = actorEmail || actorID;
  const actorLabel = apiKeyID ? `${baseEmail} (key ${apiKeyName || apiKeyID})` : baseEmail;
  const readerKey = apiKeyID ? `key:${apiKeyID}` : `user:${actorID}`;
  return {
    caller,
    actorID,
    actorEmail,
    actorName,
    via,
    apiKeyID,
    apiKeyName,
    actorLabel,
    readerKey,
    roleID: caller.role.id || "full",
    roleName: caller.role.name || "Full access",
    visibleProjects: visibleSharedProjectIDs(c, caller),
  };
}

function checkBoardScope(caller: Caller, scope: string): void {
  if (caller.role.scopes.includes(scope)) return;
  if (caller.key && !splitCSV(caller.key.scopes).includes(scope)) {
    throw deny(`api key is missing required scope ${scope}`);
  }
  throw deny("your role does not allow this action");
}

async function requireBoardCaller(c: Ctx, args: Args, scope: string): Promise<ResolvedCaller> {
  const caller = await callerAny(c, args);
  checkBoardScope(caller, scope);
  return resolveCaller(c, caller);
}

// ---------------------------------------------------------------------------
// Input validation and secret guardrails

function parseContext(raw: unknown): BoardContext {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const rawRepo = str(obj.repo).trim();
  const repo = rawRepo ? normalizeBoardRepo(rawRepo) : "";
  const branch = str(obj.branch).trim();
  const channels = new Set<string>(["all"]);
  if (Array.isArray(obj.channels)) {
    for (const item of obj.channels) {
      const slug = str(item).trim().replace(/^#/, "").toLowerCase();
      if (slug && CHANNEL_RE.test(slug)) channels.add(slug);
    }
  }
  return { repo, branch, channels };
}

function validateSubject(raw: unknown): string {
  const subject = str(raw).trim();
  if (!subject) throw new VaultError("subject is required");
  if (charLen(subject) > LIMITS.maxBoardSubjectChars) {
    throw new VaultError(`subject is limited to ${LIMITS.maxBoardSubjectChars} characters`);
  }
  if (hasControl(subject)) throw new VaultError("subject contains control characters");
  return subject;
}

function validateBody(raw: unknown): string {
  const body = str(raw).trim();
  if (!body) throw new VaultError("message body is required");
  if (charLen(body) > LIMITS.maxBoardBodyChars) {
    throw new VaultError(`message body is limited to ${LIMITS.maxBoardBodyChars} characters`);
  }
  if (BODY_CONTROL.test(body)) throw new VaultError("message body contains control characters");
  return body;
}

function validateNote(raw: unknown): string {
  const note = str(raw).trim();
  if (!note) return "";
  if (charLen(note) > LIMITS.maxBoardNoteChars) {
    throw new VaultError(`note is limited to ${LIMITS.maxBoardNoteChars} characters`);
  }
  if (BODY_CONTROL.test(note)) throw new VaultError("note contains control characters");
  return note;
}

function validateSingleLine(raw: unknown, field: string, maxChars: number): string {
  const value = str(raw).trim();
  if (!value) return "";
  if (charLen(value) > maxChars) throw new VaultError(`${field} is limited to ${maxChars} characters`);
  if (hasControl(value)) throw new VaultError(`${field} contains control characters`);
  return value;
}

function validateRepo(raw: unknown, field = "repo"): string {
  const trimmed = str(raw).trim();
  if (!trimmed) return "";
  if (hasControl(trimmed)) throw new VaultError(`${field} contains control characters`);
  const normalized = normalizeBoardRepo(trimmed);
  if (!normalized || charLen(normalized) > 160 || hasSpace(normalized) || !REPO_RE.test(normalized)) {
    throw new VaultError(`${field} must be in org/repo format`);
  }
  return normalized;
}

function validatePRURL(raw: unknown): string {
  const value = str(raw).trim();
  if (!value) return "";
  if (charLen(value) > 500) throw new VaultError("pr_url is limited to 500 characters");
  if (hasControl(value) || hasSpace(value)) throw new VaultError("pr_url must be a valid https:// URL");
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:") throw new Error("not https");
  } catch {
    throw new VaultError("pr_url must be a valid https:// URL");
  }
  return value;
}

function checkSecretGuard(c: Ctx, texts: string[], threadID: string, subject: string): void {
  for (const text of texts) {
    if (!text) continue;
    const rule = findBoardSecretRule(text);
    if (rule) {
      c.audit({
        action: "board.secretBlocked",
        outcome: "denied",
        targetType: "board_thread",
        targetID: threadID,
        targetName: subject.slice(0, 120),
        detail: rule,
      });
      throw new VaultError(`message appears to contain a secret (${rule}); reference the vault credential name instead`, 400);
    }
  }
}

// ---------------------------------------------------------------------------
// Directory and target resolution

type WorkspacePeople = Array<{ email: string; name: string; status: "owner" | "active" }>;
type WorkspaceKeys = Array<{ id: string; name: string; owner_email: string }>;
type WorkspaceRoles = Array<{ id: string; name: string }>;

function activeWorkspacePeople(c: Ctx, workspace: string): WorkspacePeople {
  const people: WorkspacePeople = [];
  const seen = new Set<string>();
  const owner = c.one<{ email: string; name: string }>("select email, name from skill_users where owner_id = ?", workspace);
  if (owner?.email) {
    const email = owner.email.trim().toLowerCase();
    seen.add(email);
    people.push({ email, name: (owner.name ?? "").trim(), status: "owner" });
  }
  const members = c.all<{ email: string; name: string | null }>(
    `select m.email, u.name
     from skill_workspace_members m
     left join skill_users u on lower(u.email) = lower(m.email)
     where m.workspace_owner_id = ?
     order by lower(m.email)`,
    workspace,
  );
  for (const member of members) {
    const email = member.email.trim().toLowerCase();
    if (!email || seen.has(email)) continue;
    seen.add(email);
    people.push({ email, name: (member.name ?? "").trim(), status: "active" });
  }
  return people;
}

function activeWorkspaceKeys(c: Ctx, workspace: string, now: string): WorkspaceKeys {
  const rows = c.all<{ id: string; name: string; owner_email: string }>(
    `select k.id, k.name, coalesce(nullif(u.email, ''), o.email, '') as owner_email
     from skill_api_keys k
     left join skill_users u on u.owner_id = k.created_by
     left join skill_users o on o.owner_id = k.owner_id
     where k.owner_id = ? and k.revoked_at is null and (k.expires_at is null or k.expires_at > ?)
     order by lower(k.name), k.created_at desc`,
    workspace, now,
  );
  return rows.map((row) => ({
    id: str(row.id),
    name: str(row.name),
    owner_email: str(row.owner_email).trim().toLowerCase(),
  }));
}

function workspaceRoles(c: Ctx, workspace: string): WorkspaceRoles {
  const custom = c.all<{ id: string; name: string }>(
    "select id, name from skill_access_roles where workspace_owner_id = ? order by lower(name)",
    workspace,
  );
  return [{ id: "full", name: "Full access" }, ...custom.map((r) => ({ id: str(r.id), name: str(r.name) }))];
}

function parseRawTarget(raw: unknown): { kind: BoardTargetKind; value: string } {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const kind = str(obj.kind).trim().toLowerCase();
    if (!(BOARD_TARGET_KINDS as readonly string[]).includes(kind)) {
      throw new VaultError(`unsupported target kind ${JSON.stringify(kind)}`);
    }
    const value = str(obj.value).trim();
    if (!value) throw new VaultError(`${kind} target cannot be empty`);
    if (hasControl(value)) throw new VaultError("target contains control characters");
    return { kind: kind as BoardTargetKind, value };
  }
  const text = str(raw).trim();
  if (!text) throw new VaultError("target cannot be empty");
  if (hasControl(text)) throw new VaultError("target contains control characters");
  if (text.toLowerCase() === "@all") return { kind: "channel", value: "all" };
  if (text.startsWith("#")) return { kind: "channel", value: text.slice(1).trim() };
  if (text.startsWith("@")) return { kind: "person", value: text.slice(1).trim() };
  const prefixed = /^(person|key|role|project|repo|channel):(.*)$/i.exec(text);
  if (prefixed) {
    return { kind: prefixed[1].toLowerCase() as BoardTargetKind, value: prefixed[2].trim() };
  }
  return { kind: "person", value: text };
}

function resolveTargets(c: Ctx, rc: ResolvedCaller, rawList: unknown, defaultToAll: boolean): BoardTarget[] {
  let items: unknown[];
  if (rawList === undefined || rawList === null) {
    items = [];
  } else if (Array.isArray(rawList)) {
    items = rawList;
  } else {
    throw new VaultError("targets must be a list");
  }
  if (!items.length) {
    return defaultToAll ? [{ kind: "channel", value: "all", label: "#all" }] : [];
  }
  const workspace = rc.caller.workspace;
  const now = nowISO();
  let people: WorkspacePeople | null = null;
  let keys: WorkspaceKeys | null = null;
  let roles: WorkspaceRoles | null = null;

  const resolved: BoardTarget[] = [];
  const seen = new Set<string>();

  for (const item of items) {
    const parsed = parseRawTarget(item);
    let target: BoardTarget;
    switch (parsed.kind) {
      case "person": {
        const query = parsed.value.replace(/^@/, "").trim().toLowerCase();
        if (!query) throw new VaultError("person target cannot be empty");
        people ??= activeWorkspacePeople(c, workspace);
        const exactEmail = people.find((p) => p.email === query);
        if (exactEmail) {
          target = { kind: "person", value: exactEmail.email, label: exactEmail.name || exactEmail.email };
          break;
        }
        const exactShort = people.filter((p) => {
          const local = p.email.split("@")[0] ?? "";
          const nameLower = p.name.toLowerCase();
          const nameTokens = nameLower.split(/\s+/).filter(Boolean);
          return local === query || nameLower === query || nameTokens.includes(query);
        });
        if (exactShort.length === 1) {
          target = { kind: "person", value: exactShort[0].email, label: exactShort[0].name || exactShort[0].email };
          break;
        }
        if (exactShort.length > 1) {
          throw new VaultError(`ambiguous person target "${parsed.value}"; matches: ${exactShort.map((p) => p.email).join(", ")}`);
        }
        const prefixMatches = people.filter((p) => {
          const local = p.email.split("@")[0] ?? "";
          return local.startsWith(query) || p.name.toLowerCase().startsWith(query);
        });
        if (prefixMatches.length === 1) {
          target = { kind: "person", value: prefixMatches[0].email, label: prefixMatches[0].name || prefixMatches[0].email };
          break;
        }
        if (prefixMatches.length > 1) {
          throw new VaultError(`ambiguous person target "${parsed.value}"; matches: ${prefixMatches.map((p) => p.email).join(", ")}`);
        }
        throw new VaultError(`unknown person target "${parsed.value}"`);
      }
      case "key": {
        const query = parsed.value.trim();
        if (!query) throw new VaultError("key target cannot be empty");
        keys ??= activeWorkspaceKeys(c, workspace, now);
        const byID = keys.find((k) => k.id === query);
        if (byID) {
          target = { kind: "key", value: byID.id, label: byID.name };
          break;
        }
        const byName = keys.filter((k) => k.name.toLowerCase() === query.toLowerCase());
        if (byName.length === 1) {
          target = { kind: "key", value: byName[0].id, label: byName[0].name };
          break;
        }
        if (byName.length > 1) {
          throw new VaultError(`ambiguous key target "${parsed.value}"; matches: ${byName.map((k) => `${k.name} (${k.id})`).join(", ")}`);
        }
        throw new VaultError(`unknown or inactive key target "${parsed.value}"`);
      }
      case "role": {
        const query = parsed.value.trim();
        if (!query) throw new VaultError("role target cannot be empty");
        roles ??= workspaceRoles(c, workspace);
        const byID = roles.find((r) => r.id === query);
        if (byID) {
          target = { kind: "role", value: byID.id, label: byID.name };
          break;
        }
        const byName = roles.filter((r) => r.id.toLowerCase() === query.toLowerCase() || r.name.toLowerCase() === query.toLowerCase());
        if (byName.length === 1) {
          target = { kind: "role", value: byName[0].id, label: byName[0].name };
          break;
        }
        if (byName.length > 1) {
          throw new VaultError(`ambiguous role target "${parsed.value}"; matches: ${byName.map((r) => r.name).join(", ")}`);
        }
        throw new VaultError(`unknown role target "${parsed.value}"`);
      }
      case "project": {
        const query = parsed.value.trim();
        if (!query) throw new VaultError("project target cannot be empty");
        const proj = c.one<{ id: string; name: string; personal: number }>(
          "select id, name, personal from skill_projects where workspace_owner_id = ? and (id = ? or name_key = ?) order by case when id = ? then 0 else 1 end limit 1",
          workspace, query, query.toLowerCase(), query,
        );
        if (!proj) throw new VaultError(`unknown project target "${parsed.value}"`);
        if (proj.personal) throw new VaultError("the Personal project cannot be used on the message board");
        if (!rc.visibleProjects.has(proj.id)) throw deny("your role does not allow access to this project");
        target = { kind: "project", value: proj.id, label: proj.name };
        break;
      }
      case "repo": {
        const norm = validateRepo(parsed.value, "repo target");
        target = { kind: "repo", value: norm, label: norm };
        break;
      }
      case "channel": {
        const slug = parsed.value.replace(/^#/, "").trim().toLowerCase();
        if (!CHANNEL_RE.test(slug)) {
          throw new VaultError("channel must be 1 to 32 lowercase letters, digits, hyphens, or underscores");
        }
        target = { kind: "channel", value: slug, label: `#${slug}` };
        break;
      }
    }
    const dedupKey = `${target.kind}:${target.value}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    resolved.push(target);
  }

  if (resolved.length > LIMITS.maxBoardTargetsPerThread) {
    throw new VaultError(`a thread may have at most ${LIMITS.maxBoardTargetsPerThread} targets`);
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// Thread hydration, matching, and resolution

function formatActor(
  id: string,
  email: string,
  via: string,
  keyID: string,
  keyName: string,
  agent: string,
): BoardActor {
  return {
    id,
    email,
    via: via === "api_key" ? "api_key" : "session",
    key_id: keyID,
    key_name: keyName,
    agent,
  };
}

function formatMessage(row: MessageRow): BoardMessage {
  return {
    id: str(row.id),
    thread_id: str(row.thread_id),
    reply_to_id: str(row.reply_to_id),
    kind: row.kind === "system" ? "system" : "message",
    body: str(row.body),
    author: formatActor(
      str(row.author_id),
      str(row.author_email),
      str(row.author_via),
      str(row.author_key_id),
      str(row.author_key_name),
      str(row.author_agent),
    ),
    return_repo: str(row.return_repo),
    return_branch: str(row.return_branch),
    return_ref: str(row.return_ref),
    seq: Number(row.seq ?? 0),
    created_at: str(row.created_at),
  };
}

function isMessageFromOther(
  msg: { author_id: string; author_via: string; author_key_id: string },
  rc: ResolvedCaller,
  threadAuthorVia: string,
): boolean {
  if (rc.apiKeyID) {
    return msg.author_id !== rc.actorID || msg.author_key_id !== rc.apiKeyID;
  }
  if (msg.author_id !== rc.actorID) return true;
  return threadAuthorVia === "session" && msg.author_via === "api_key";
}

function evaluateMatch(
  row: ThreadRow,
  targets: BoardTarget[],
  lastReadSeq: number,
  participation: ParticipationInfo | undefined,
  rc: ResolvedCaller,
  ctx: BoardContext,
): { match_tier: 1 | 2 | 3 | null; match_reasons: string[] } {
  const tier1: string[] = [];
  const tier2: string[] = [];
  const tier3: string[] = [];

  if (rc.apiKeyID && targets.some((t) => t.kind === "key" && t.value === rc.apiKeyID)) {
    tier1.push("direct:key");
  }
  if (rc.actorEmail && targets.some((t) => t.kind === "person" && t.value === rc.actorEmail)) {
    tier1.push("direct:person");
  }

  const firstSeq = participation?.firstSeq ?? 0;
  const hasNewerReplyFromOther = (participation?.messages ?? []).some(
    (m) => m.seq > lastReadSeq && m.seq > firstSeq && isMessageFromOther(m, rc, row.author_via),
  );
  const authoredOrKeyReplied =
    row.author_id === rc.actorID || (rc.apiKeyID !== "" && (participation?.callerKeyPosted ?? false));
  if (authoredOrKeyReplied && hasNewerReplyFromOther) {
    tier1.push("reply:to-me");
  }

  if (
    row.status === "claimed" &&
    ((rc.apiKeyID !== "" && row.claimed_by_key_id === rc.apiKeyID) ||
      (rc.actorEmail !== "" && row.claimed_by_email.toLowerCase() === rc.actorEmail) ||
      row.claimed_by_id === rc.actorID)
  ) {
    tier1.push("claimed:me");
  }

  if (ctx.repo && ctx.branch && row.repo === ctx.repo && row.branch === ctx.branch) {
    tier2.push("context:branch");
  }
  if (ctx.repo && (row.repo === ctx.repo || targets.some((t) => t.kind === "repo" && t.value === ctx.repo))) {
    tier2.push("context:repo");
  }
  if ((participation?.callerPosted ?? false) && hasNewerReplyFromOther) {
    tier2.push("participating");
  }

  if (targets.some((t) => t.kind === "role" && t.value === rc.roleID)) {
    tier3.push("context:role");
  }
  if (targets.some((t) => t.kind === "project" && rc.visibleProjects.has(t.value))) {
    tier3.push("context:project");
  }
  if (targets.some((t) => t.kind === "channel" && ctx.channels.has(t.value))) {
    tier3.push("broadcast:channel");
  }

  const match_reasons = [...tier1, ...tier2, ...tier3];
  const match_tier: 1 | 2 | 3 | null = tier1.length ? 1 : tier2.length ? 2 : tier3.length ? 3 : null;
  return { match_tier, match_reasons };
}

function buildThreadSummary(
  row: ThreadRow,
  targets: BoardTarget[],
  lastReadSeq: number,
  participation: ParticipationInfo | undefined,
  rc: ResolvedCaller,
  ctx: BoardContext,
  now: string,
): BoardThreadSummary {
  const seq = Number(row.seq ?? 0);
  const unread = seq > lastReadSeq;
  const { match_tier, match_reasons } = evaluateMatch(row, targets, lastReadSeq, participation, rc, ctx);
  let claimedBy: BoardClaim | null = null;
  if (row.status === "claimed" && row.claimed_by_id) {
    const expiresAt = row.claim_expires_at ? str(row.claim_expires_at) : null;
    claimedBy = {
      ...formatActor(
        str(row.claimed_by_id),
        str(row.claimed_by_email),
        row.claimed_by_key_id ? "api_key" : "session",
        str(row.claimed_by_key_id),
        str(row.claimed_by_key_name),
        str(row.claimed_by_agent),
      ),
      at: str(row.claimed_at),
      expires_at: expiresAt,
      stale: expiresAt !== null && expiresAt <= now,
    };
  }
  return {
    id: str(row.id),
    project_id: str(row.project_id),
    subject: str(row.subject),
    kind: row.kind,
    status: row.status,
    priority: row.priority,
    repo: str(row.repo),
    branch: str(row.branch),
    pr_url: str(row.pr_url),
    skill_name: str(row.skill_name),
    author: formatActor(
      str(row.author_id),
      str(row.author_email),
      str(row.author_via),
      str(row.author_key_id),
      str(row.author_key_name),
      str(row.author_agent),
    ),
    targets,
    claimed_by: claimedBy,
    resolved_by: str(row.resolved_by),
    resolved_at: row.resolved_at ? str(row.resolved_at) : null,
    resolution_note: str(row.resolution_note),
    message_count: Number(row.message_count ?? 1),
    last_message_id: str(row.last_message_id),
    last_message_at: str(row.last_message_at),
    last_message_author: str(row.last_message_author),
    last_message_preview: str(row.last_message_preview),
    seq,
    created_at: str(row.created_at),
    updated_at: str(row.updated_at),
    unread,
    last_read_seq: lastReadSeq,
    match_tier,
    match_reasons,
  };
}

function hydrateThreads(
  c: Ctx,
  rows: ThreadRow[],
  rc: ResolvedCaller,
  ctx: BoardContext,
  now: string,
): BoardThreadSummary[] {
  if (!rows.length) return [];
  const workspace = rc.caller.workspace;

  const targetMap = new Map<string, BoardTarget[]>();
  for (const t of c.all<{ thread_id: string; kind: BoardTargetKind; target_value: string; display_label: string }>(
    "select thread_id, kind, target_value, display_label from board_thread_targets where workspace_owner_id = ? order by added_at, kind, target_value",
    workspace,
  )) {
    const list = targetMap.get(t.thread_id) ?? [];
    list.push({ kind: t.kind, value: str(t.target_value), label: str(t.display_label) || str(t.target_value) });
    targetMap.set(t.thread_id, list);
  }

  const readMap = new Map<string, number>();
  for (const r of c.all<{ thread_id: string; last_read_seq: number }>(
    "select thread_id, last_read_seq from board_reads where workspace_owner_id = ? and reader_key = ?",
    workspace, rc.readerKey,
  )) {
    readMap.set(r.thread_id, Number(r.last_read_seq ?? 0));
  }

  const partMap = new Map<string, ParticipationInfo>();
  for (const m of c.all<{ thread_id: string; author_id: string; author_via: string; author_key_id: string; seq: number }>(
    "select thread_id, author_id, author_via, author_key_id, seq from board_messages where workspace_owner_id = ? and kind = 'message' order by seq asc",
    workspace,
  )) {
    let info = partMap.get(m.thread_id);
    if (!info) {
      info = { firstSeq: Number(m.seq), callerPosted: false, callerKeyPosted: false, messages: [] };
      partMap.set(m.thread_id, info);
    }
    if (m.author_id === rc.actorID) info.callerPosted = true;
    if (rc.apiKeyID && m.author_key_id === rc.apiKeyID) info.callerKeyPosted = true;
    info.messages.push({
      author_id: str(m.author_id),
      author_via: str(m.author_via),
      author_key_id: str(m.author_key_id),
      seq: Number(m.seq),
    });
  }

  return rows.map((row) =>
    buildThreadSummary(
      row,
      targetMap.get(row.id) ?? [],
      readMap.get(row.id) ?? 0,
      partMap.get(row.id),
      rc,
      ctx,
      now,
    ),
  );
}

function hydrateSingleThread(
  c: Ctx,
  row: ThreadRow,
  rc: ResolvedCaller,
  ctx: BoardContext,
  now: string,
): BoardThreadSummary {
  const workspace = rc.caller.workspace;
  const targets = c.all<{ kind: BoardTargetKind; target_value: string; display_label: string }>(
    "select kind, target_value, display_label from board_thread_targets where workspace_owner_id = ? and thread_id = ? order by added_at, kind, target_value",
    workspace, row.id,
  ).map((t) => ({ kind: t.kind, value: str(t.target_value), label: str(t.display_label) || str(t.target_value) }));
  const readRow = c.one<{ last_read_seq: number }>(
    "select last_read_seq from board_reads where workspace_owner_id = ? and reader_key = ? and thread_id = ?",
    workspace, rc.readerKey, row.id,
  );
  const msgRows = c.all<{ author_id: string; author_via: string; author_key_id: string; seq: number }>(
    "select author_id, author_via, author_key_id, seq from board_messages where workspace_owner_id = ? and thread_id = ? and kind = 'message' order by seq asc",
    workspace, row.id,
  );
  const participation: ParticipationInfo | undefined = msgRows.length
    ? {
      firstSeq: Number(msgRows[0].seq),
      callerPosted: msgRows.some((m) => m.author_id === rc.actorID),
      callerKeyPosted: rc.apiKeyID !== "" && msgRows.some((m) => m.author_key_id === rc.apiKeyID),
      messages: msgRows.map((m) => ({
        author_id: str(m.author_id),
        author_via: str(m.author_via),
        author_key_id: str(m.author_key_id),
        seq: Number(m.seq),
      })),
    }
    : undefined;
  return buildThreadSummary(row, targets, Number(readRow?.last_read_seq ?? 0), participation, rc, ctx, now);
}

function isForMeThread(t: BoardThreadSummary): boolean {
  if (t.status === "open" || t.status === "claimed") {
    return t.match_tier === 1 || t.match_tier === 2 || (t.match_tier === 3 && t.unread);
  }
  if (t.status === "resolved") {
    return t.unread && (t.match_reasons.includes("reply:to-me") || t.match_reasons.includes("participating"));
  }
  return false;
}

function sortForMe(threads: BoardThreadSummary[]): BoardThreadSummary[] {
  return threads.sort((a, b) => {
    const tierA = a.match_tier ?? 99;
    const tierB = b.match_tier ?? 99;
    if (tierA !== tierB) return tierA - tierB;
    const priA = a.priority === "high" ? 0 : 1;
    const priB = b.priority === "high" ? 0 : 1;
    if (priA !== priB) return priA - priB;
    if (a.unread !== b.unread) return a.unread ? -1 : 1;
    if (a.last_message_at !== b.last_message_at) return b.last_message_at.localeCompare(a.last_message_at);
    return b.seq - a.seq;
  });
}

function loadForMeThreads(c: Ctx, rc: ResolvedCaller, ctx: BoardContext, now: string): BoardThreadSummary[] {
  const rows = c.all<ThreadRow>(
    "select * from board_threads where workspace_owner_id = ? and status in ('open', 'claimed', 'resolved') order by seq desc",
    rc.caller.workspace,
  ).filter((row) => canViewThread(str(row.project_id), rc.visibleProjects, rc.caller.projects.personalID));
  return sortForMe(hydrateThreads(c, rows, rc, ctx, now).filter(isForMeThread));
}

function escapeLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function resolveThread(c: Ctx, rc: ResolvedCaller, rawID: unknown): ThreadRow {
  const input = str(rawID).trim().toLowerCase();
  if (!input) throw new VaultError("thread id is required");
  if (input.length > 64 || hasControl(input)) throw new VaultError("invalid thread id");
  const workspace = rc.caller.workspace;
  const personalID = rc.caller.projects.personalID;

  const exact = c.one<ThreadRow>(
    "select * from board_threads where workspace_owner_id = ? and id = ?",
    workspace, input,
  );
  if (exact) {
    if (!canViewThread(str(exact.project_id), rc.visibleProjects, personalID)) {
      throw new VaultError("thread not found", 404);
    }
    return exact;
  }

  if (input.length < 8) throw new VaultError("thread not found", 404);
  const pattern = input.startsWith("thr_") ? `${escapeLike(input)}%` : `thr_${escapeLike(input)}%`;
  const matches = c.all<ThreadRow>(
    "select * from board_threads where workspace_owner_id = ? and id like ? escape '\\' limit 10",
    workspace, pattern,
  ).filter((row) => canViewThread(str(row.project_id), rc.visibleProjects, personalID));

  if (matches.length === 0) throw new VaultError("thread not found", 404);
  if (matches.length > 1) throw new VaultError("ambiguous thread id prefix; provide more characters", 400);
  return matches[0];
}

function upsertReadWatermark(c: Ctx, workspace: string, readerKey: string, threadID: string, seq: number, now: string): boolean {
  const existing = c.one<{ last_read_seq: number }>(
    "select last_read_seq from board_reads where workspace_owner_id = ? and reader_key = ? and thread_id = ?",
    workspace, readerKey, threadID,
  );
  if (existing && Number(existing.last_read_seq) >= seq) return false;
  c.run(
    `insert into board_reads (workspace_owner_id, reader_key, thread_id, last_read_seq, read_at)
     values (?, ?, ?, ?, ?)
     on conflict (workspace_owner_id, reader_key, thread_id)
     do update set last_read_seq = max(board_reads.last_read_seq, excluded.last_read_seq), read_at = excluded.read_at`,
    workspace, readerKey, threadID, seq, now,
  );
  return true;
}

function checkWriteRateLimits(c: Ctx, rc: ResolvedCaller, now: string, threadID = "", subject = ""): void {
  const workspace = rc.caller.workspace;
  const hourlyCount = Number(
    c.one<{ n: number }>(
      "select count(*) as n from board_messages where workspace_owner_id = ? and author_id = ? and kind = 'message' and created_at > ?",
      workspace, rc.actorID, addMs(now, -60 * 60 * 1000),
    )?.n ?? 0,
  );
  if (hourlyCount >= LIMITS.boardWritesPerHour) {
    c.audit({
      action: "board.rateLimited",
      outcome: "denied",
      targetType: "board_thread",
      targetID: threadID,
      targetName: subject.slice(0, 120),
      detail: "hourly write limit",
    });
    throw new VaultError(`board write limit reached (${LIMITS.boardWritesPerHour} per hour); try again later`, 429);
  }
  if (threadID && rc.apiKeyID) {
    const burstCount = Number(
      c.one<{ n: number }>(
        "select count(*) as n from board_messages where workspace_owner_id = ? and author_key_id = ? and thread_id = ? and kind = 'message' and created_at > ?",
        workspace, rc.apiKeyID, threadID, addMs(now, -60 * 1000),
      )?.n ?? 0,
    );
    if (burstCount >= LIMITS.boardKeyThreadBurstPerMin) {
      c.audit({
        action: "board.rateLimited",
        outcome: "denied",
        targetType: "board_thread",
        targetID: threadID,
        targetName: subject.slice(0, 120),
        detail: "key-thread burst limit",
      });
      throw new VaultError(
        `too many replies to this thread from one API key (${LIMITS.boardKeyThreadBurstPerMin} per minute); pause to avoid a loop`,
        429,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Retention pruning (called from Vault.alarm)

export function pruneBoardThreads(sql: SqlStorage, now: string): void {
  const archiveCutoff = addMs(now, -30 * DAY_MS);
  const purgeCutoff = addMs(now, -180 * DAY_MS);

  const bumpSeq = (workspace: string): number => {
    const setting = Number(
      (sql.exec(
        "select value from skill_workspace_settings where workspace_owner_id = ? and key = 'board_seq'",
        workspace,
      ).toArray()[0] as Row | undefined)?.value ?? 0,
    );
    const maxThread = Number(
      (sql.exec(
        "select max(seq) as s from board_threads where workspace_owner_id = ?",
        workspace,
      ).toArray()[0] as Row | undefined)?.s ?? 0,
    );
    const next = Math.max(Number.isFinite(setting) ? Math.trunc(setting) : 0, Number.isFinite(maxThread) ? Math.trunc(maxThread) : 0) + 1;
    sql.exec(
      `insert into skill_workspace_settings (workspace_owner_id, key, value, updated_at) values (?, 'board_seq', ?, ?)
       on conflict (workspace_owner_id, key) do update set value = excluded.value, updated_at = excluded.updated_at`,
      workspace, String(next), now,
    );
    return next;
  };

  const toArchive = sql.exec(
    "select id, workspace_owner_id from board_threads where status = 'resolved' and updated_at < ?",
    archiveCutoff,
  ).toArray() as Array<{ id: string; workspace_owner_id: string }>;
  for (const row of toArchive) {
    const seq = bumpSeq(String(row.workspace_owner_id));
    sql.exec(
      "update board_threads set status = 'archived', seq = ?, updated_at = ? where id = ?",
      seq, now, String(row.id),
    );
  }

  const toPurge = sql.exec(
    "select id, workspace_owner_id from board_threads where status = 'archived' and updated_at < ?",
    purgeCutoff,
  ).toArray() as Array<{ id: string; workspace_owner_id: string }>;
  const purgedWorkspaces = new Set<string>();
  for (const row of toPurge) {
    const id = String(row.id);
    sql.exec("delete from board_messages where thread_id = ?", id);
    sql.exec("delete from board_thread_targets where thread_id = ?", id);
    sql.exec("delete from board_reads where thread_id = ?", id);
    sql.exec("delete from board_threads where id = ?", id);
    purgedWorkspaces.add(String(row.workspace_owner_id));
  }
  for (const workspace of purgedWorkspaces) {
    bumpSeq(workspace);
  }
}

// ---------------------------------------------------------------------------
// Exported RPC functions

export const BOARD_FUNCTIONS: Record<string, BoardFunctionDef> = {
  "board.whoami": {
    kind: "query",
    handler: async (c, args): Promise<BoardWhoami> => {
      const caller = await callerAny(c, args);
      const rc = resolveCaller(c, caller);
      const workspaceOwner = c.one<{ email: string }>(
        "select email from skill_users where owner_id = ?",
        caller.workspace,
      );
      return {
        actor_id: rc.actorID,
        email: rc.actorEmail,
        name: rc.actorName,
        via: rc.via,
        api_key_id: rc.apiKeyID,
        api_key_name: rc.apiKeyName,
        is_owner: caller.access.owner,
        role_id: rc.roleID,
        role_name: rc.roleName,
        scopes: [...caller.role.scopes],
        workspace_id: caller.workspace,
        workspace_email: (workspaceOwner?.email ?? "").trim().toLowerCase(),
      };
    },
  },

  "board.directory": {
    kind: "query",
    handler: async (c, args): Promise<BoardDirectory> => {
      const rc = await requireBoardCaller(c, args, SCOPES.boardRead);
      const workspace = rc.caller.workspace;
      const now = nowISO();
      const people = activeWorkspacePeople(c, workspace);
      const keys = activeWorkspaceKeys(c, workspace, now);
      const roles = workspaceRoles(c, workspace);
      const projects = c.all<{ id: string; name: string }>(
        "select id, name from skill_projects where workspace_owner_id = ? and personal = 0 order by name_key",
        workspace,
      ).filter((p) => rc.visibleProjects.has(p.id)).map((p) => ({ id: str(p.id), name: str(p.name) }));

      const visibleThreadRows = c.all<{ id: string; project_id: string; repo: string }>(
        "select id, project_id, repo from board_threads where workspace_owner_id = ? and status <> 'archived'",
        workspace,
      ).filter((row) => canViewThread(str(row.project_id), rc.visibleProjects, rc.caller.projects.personalID));
      const visibleThreadIDs = new Set(visibleThreadRows.map((row) => str(row.id)));

      const channelSet = new Set<string>(["all"]);
      const repoSet = new Set<string>();
      for (const row of visibleThreadRows) {
        if (row.repo) repoSet.add(str(row.repo));
      }
      if (visibleThreadIDs.size > 0) {
        for (const t of c.all<{ thread_id: string; kind: string; target_value: string }>(
          "select thread_id, kind, target_value from board_thread_targets where workspace_owner_id = ? and kind in ('channel', 'repo')",
          workspace,
        )) {
          if (!visibleThreadIDs.has(str(t.thread_id))) continue;
          if (t.kind === "channel" && t.target_value) channelSet.add(str(t.target_value));
          if (t.kind === "repo" && t.target_value) repoSet.add(str(t.target_value));
        }
      }
      const channels = ["all", ...[...channelSet].filter((ch) => ch !== "all").sort()];
      const repos = [...repoSet].sort();
      return { people, keys, roles, projects, channels, repos };
    },
  },

  "board.poll": {
    kind: "query",
    handler: async (c, args): Promise<BoardPollResult> => {
      const rc = await requireBoardCaller(c, args, SCOPES.boardRead);
      const ctx = parseContext(args.context);
      const limit = Math.min(Math.max(int(args.limit) || 50, 1), 100);
      const now = nowISO();
      const seq = currentBoardSeq(c, rc.caller.workspace);
      const hasSince = args.since_seq !== undefined && args.since_seq !== null;
      const sinceSeq = hasSince ? Math.max(0, int(args.since_seq)) : -1;
      const changed = hasSince ? seq > sinceSeq : true;

      const forMe = loadForMeThreads(c, rc, ctx, now);
      const unreadForMe = forMe.filter((t) => t.unread).length;
      const openHandoffsForMe = forMe.filter((t) => t.status === "open" && t.kind === "handoff").length;
      return {
        seq,
        changed,
        unread_for_me: unreadForMe,
        open_handoffs_for_me: openHandoffsForMe,
        threads: changed ? forMe.slice(0, limit) : [],
      };
    },
  },

  "board.list": {
    kind: "query",
    handler: async (c, args): Promise<BoardListResult> => {
      const rc = await requireBoardCaller(c, args, SCOPES.boardRead);
      const workspace = rc.caller.workspace;
      const now = nowISO();
      const ctx = parseContext(args.context);
      const seq = currentBoardSeq(c, workspace);

      const viewRaw = str(args.view).trim().toLowerCase() || "all";
      if (!(LIST_VIEWS as readonly string[]).includes(viewRaw)) {
        throw new VaultError(`view must be one of ${LIST_VIEWS.join(", ")}`);
      }
      const view = viewRaw as ListView;

      const statusRaw = str(args.status).trim().toLowerCase();
      if (statusRaw && !(LIST_STATUSES as readonly string[]).includes(statusRaw)) {
        throw new VaultError(`status must be one of ${LIST_STATUSES.join(", ")}`);
      }
      const kindRaw = str(args.kind).trim().toLowerCase();
      if (kindRaw && !(BOARD_KINDS as readonly string[]).includes(kindRaw)) {
        throw new VaultError(`kind must be one of ${BOARD_KINDS.join(", ")}`);
      }
      const priorityRaw = str(args.priority).trim().toLowerCase();
      if (priorityRaw && !(BOARD_PRIORITIES as readonly string[]).includes(priorityRaw)) {
        throw new VaultError(`priority must be one of ${BOARD_PRIORITIES.join(", ")}`);
      }

      const limit = Math.min(Math.max(int(args.limit) || 50, 1), 200);
      const beforeSeq = args.before_seq !== undefined && args.before_seq !== null ? int(args.before_seq) : 0;

      // Optional project filter (Personal rejected; invisible project yields empty result).
      const projectRaw = str(args.project_id).trim() || str(args.project).trim();
      let filterProjectID = "";
      if (projectRaw) {
        const proj = c.one<{ id: string; personal: number }>(
          "select id, personal from skill_projects where workspace_owner_id = ? and (id = ? or name_key = ?) order by case when id = ? then 0 else 1 end limit 1",
          workspace, projectRaw, projectRaw.toLowerCase(), projectRaw,
        );
        if (!proj) return { seq, threads: [], has_more: false };
        if (proj.personal) throw new VaultError("the Personal project cannot be used on the message board");
        if (!rc.visibleProjects.has(proj.id)) return { seq, threads: [], has_more: false };
        filterProjectID = proj.id;
      }

      const where: string[] = ["t.workspace_owner_id = ?"];
      const bindings: unknown[] = [workspace];

      if (statusRaw) {
        if (statusRaw === "active") {
          where.push("t.status in ('open', 'claimed')");
        } else if (statusRaw !== "all") {
          where.push("t.status = ?");
          bindings.push(statusRaw);
        }
      } else {
        if (view === "archived") {
          where.push("t.status = 'archived'");
        } else if (view === "unclaimed") {
          where.push("t.status in ('open', 'claimed')");
        } else {
          where.push("t.status <> 'archived'");
        }
      }

      if (kindRaw) {
        where.push("t.kind = ?");
        bindings.push(kindRaw);
      }
      if (priorityRaw) {
        where.push("t.priority = ?");
        bindings.push(priorityRaw);
      }
      if (filterProjectID) {
        where.push("t.project_id = ?");
        bindings.push(filterProjectID);
      }
      if (beforeSeq > 0) {
        where.push("t.seq < ?");
        bindings.push(beforeSeq);
      }

      const q = str(args.q).trim().toLowerCase();
      if (q) {
        where.push(
          `(instr(lower(t.subject), ?) > 0
            or instr(lower(t.repo), ?) > 0
            or instr(lower(t.branch), ?) > 0
            or instr(lower(t.author_email), ?) > 0
            or exists (select 1 from board_messages m where m.workspace_owner_id = t.workspace_owner_id and m.thread_id = t.id and instr(lower(m.body), ?) > 0))`,
        );
        bindings.push(q, q, q, q, q);
      }

      const rawRows = c.all<ThreadRow>(
        `select t.* from board_threads t where ${where.join(" and ")} order by t.seq desc`,
        ...bindings,
      ).filter((row) => canViewThread(str(row.project_id), rc.visibleProjects, rc.caller.projects.personalID));

      let summaries = hydrateThreads(c, rawRows, rc, ctx, now);

      if (view === "for_me") {
        summaries = summaries.filter((t) => {
          if (statusRaw) {
            return t.match_tier === 1 || t.match_tier === 2 || (t.match_tier === 3 && t.unread);
          }
          return isForMeThread(t);
        });
      } else if (view === "mine") {
        summaries = summaries.filter((t) => t.author.id === rc.actorID || t.claimed_by?.id === rc.actorID);
      } else if (view === "unclaimed") {
        summaries = summaries.filter((t) => t.status === "open" || (t.status === "claimed" && t.claimed_by?.stale === true));
      }

      const personFilter = str(args.person).trim().replace(/^@/, "").toLowerCase();
      if (personFilter) {
        summaries = summaries.filter((t) =>
          t.author.email.toLowerCase() === personFilter ||
          (t.claimed_by?.email.toLowerCase() === personFilter) ||
          t.targets.some((x) => x.kind === "person" && (x.value === personFilter || x.value.startsWith(`${personFilter}@`))),
        );
      }

      const keyFilterRaw = str(args.key_id).trim();
      if (keyFilterRaw) {
        const keyFilterLower = keyFilterRaw.toLowerCase();
        summaries = summaries.filter((t) =>
          t.author.key_id === keyFilterRaw ||
          t.author.key_name.toLowerCase() === keyFilterLower ||
          t.claimed_by?.key_id === keyFilterRaw ||
          t.claimed_by?.key_name.toLowerCase() === keyFilterLower ||
          t.targets.some((x) => x.kind === "key" && (x.value === keyFilterRaw || x.label.toLowerCase() === keyFilterLower)),
        );
      }

      const repoFilterRaw = str(args.repo).trim();
      if (repoFilterRaw) {
        const repoNorm = normalizeBoardRepo(repoFilterRaw);
        summaries = summaries.filter((t) =>
          t.repo === repoNorm || t.targets.some((x) => x.kind === "repo" && x.value === repoNorm),
        );
      }

      const branchFilter = str(args.branch).trim();
      if (branchFilter) {
        summaries = summaries.filter((t) => t.branch === branchFilter);
      }

      const channelFilter = str(args.channel).trim().replace(/^#/, "").toLowerCase();
      if (channelFilter) {
        summaries = summaries.filter((t) => t.targets.some((x) => x.kind === "channel" && x.value === channelFilter));
      }

      if (args.unread_only === true) {
        summaries = summaries.filter((t) => t.unread);
      }

      if (view === "for_me") {
        sortForMe(summaries);
      } else {
        summaries.sort((a, b) => b.seq - a.seq);
      }

      const hasMore = summaries.length > limit;
      return { seq, threads: summaries.slice(0, limit), has_more: hasMore };
    },
  },

  "board.get": {
    kind: "query",
    handler: async (c, args) => {
      const rc = await requireBoardCaller(c, args, SCOPES.boardRead);
      const ctx = parseContext(args.context);
      const row = resolveThread(c, rc, args.id ?? args.thread_id);
      const now = nowISO();
      const thread = hydrateSingleThread(c, row, rc, ctx, now);
      const messages = c.all<MessageRow>(
        "select * from board_messages where workspace_owner_id = ? and thread_id = ? order by seq asc",
        rc.caller.workspace, row.id,
      ).map(formatMessage);
      return { thread, messages };
    },
  },

  "board.create": {
    kind: "mutation",
    handler: async (c, args) => {
      const rc = await requireBoardCaller(c, args, SCOPES.boardWrite);
      const workspace = rc.caller.workspace;

      const subject = validateSubject(args.subject);
      const body = validateBody(args.body);

      const kindRaw = str(args.kind).trim().toLowerCase() || "handoff";
      if (!(BOARD_KINDS as readonly string[]).includes(kindRaw)) {
        throw new VaultError(`kind must be one of ${BOARD_KINDS.join(", ")}`);
      }
      const kind = kindRaw as BoardKind;

      const priorityRaw = str(args.priority).trim().toLowerCase() || "normal";
      if (!(BOARD_PRIORITIES as readonly string[]).includes(priorityRaw)) {
        throw new VaultError(`priority must be one of ${BOARD_PRIORITIES.join(", ")}`);
      }
      const priority = priorityRaw as BoardPriority;

      let projectID = "";
      const projectRaw = str(args.project_id).trim() || str(args.project).trim();
      if (projectRaw) {
        const proj = c.one<{ id: string; personal: number }>(
          "select id, personal from skill_projects where workspace_owner_id = ? and (id = ? or name_key = ?) order by case when id = ? then 0 else 1 end limit 1",
          workspace, projectRaw, projectRaw.toLowerCase(), projectRaw,
        );
        if (!proj) throw new VaultError("project not found", 404);
        if (proj.personal) throw new VaultError("the Personal project cannot be used on the message board");
        if (!rc.visibleProjects.has(proj.id)) throw deny("your role does not allow access to this project");
        projectID = proj.id;
      }

      const repo = validateRepo(args.repo);
      const branch = validateSingleLine(args.branch, "branch", 160);
      const prURL = validatePRURL(args.pr_url);
      const agent = validateSingleLine(args.agent, "agent", 80);
      const returnRepo = validateRepo(args.return_repo, "return_repo");
      const returnBranch = validateSingleLine(args.return_branch, "return_branch", 160);
      const returnRef = validateSingleLine(args.return_ref, "return_ref", 160);

      let skillName = "";
      const skillRaw = str(args.skill).trim() || str(args.skill_name).trim();
      if (skillRaw) {
        const skillRows = c.all<{ id: string; name: string; project_id: string }>(
          "select id, name, project_id from skills where owner_id = ? and (id = ? or name_key = ? or substr(id, 14) = ?) order by updated_at desc",
          workspace, skillRaw, skillRaw.toLowerCase(), skillRaw,
        );
        const matched = skillRows[0];
        if (matched && matched.project_id === rc.caller.projects.personalID) {
          if (rc.caller.access.owner) {
            throw new VaultError("skills in the Personal project cannot be referenced on the message board");
          }
          throw new VaultError("referenced skill not found or not readable");
        }
        const readable = skillRows.find((r) => r.project_id !== rc.caller.projects.personalID && allows(rc.caller.access, SCOPES.skillsRead, r));
        if (!readable) throw new VaultError("referenced skill not found or not readable");
        skillName = readable.name;
      }

      const targets = resolveTargets(c, rc, args.to, true);

      checkSecretGuard(c, [subject, body], "", subject);

      const now = nowISO();
      const activeCount = Number(
        c.one<{ n: number }>(
          "select count(*) as n from board_threads where workspace_owner_id = ? and status <> 'archived'",
          workspace,
        )?.n ?? 0,
      );
      if (activeCount >= LIMITS.maxBoardActiveThreads) {
        throw new VaultError(`active board thread limit reached (${LIMITS.maxBoardActiveThreads}); archive resolved threads first`);
      }

      checkWriteRateLimits(c, rc, now, "", subject);

      const threadID = randomHexID("thr_");
      const msgID = randomHexID("msg_");
      const preview = makePreview(body);

      c.tx(() => {
        const seq = nextBoardSeq(c, workspace, now);
        c.run(
          `insert into board_threads (
             id, workspace_owner_id, project_id, subject, kind, status, priority,
             repo, branch, pr_url, skill_name,
             author_id, author_email, author_via, author_key_id, author_key_name, author_agent,
             message_count, last_message_id, last_message_at, last_message_author, last_message_preview,
             seq, created_at, updated_at
           ) values (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
          threadID, workspace, projectID, subject, kind, priority,
          repo, branch, prURL, skillName,
          rc.actorID, rc.actorEmail, rc.via, rc.apiKeyID, rc.apiKeyName, agent,
          msgID, now, rc.actorLabel, preview,
          seq, now, now,
        );
        c.run(
          `insert into board_messages (
             id, workspace_owner_id, thread_id, reply_to_id, kind, body,
             author_id, author_email, author_via, author_key_id, author_key_name, author_agent,
             return_repo, return_branch, return_ref, seq, created_at
           ) values (?, ?, ?, '', 'message', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          msgID, workspace, threadID, body,
          rc.actorID, rc.actorEmail, rc.via, rc.apiKeyID, rc.apiKeyName, agent,
          returnRepo, returnBranch, returnRef, seq, now,
        );
        for (const t of targets) {
          c.run(
            `insert into board_thread_targets (workspace_owner_id, thread_id, kind, target_value, display_label, added_by_id, added_at)
             values (?, ?, ?, ?, ?, ?, ?)`,
            workspace, threadID, t.kind, t.value, t.label, rc.actorID, now,
          );
        }
        upsertReadWatermark(c, workspace, rc.readerKey, threadID, seq, now);
      });

      c.audit({
        action: "board.create",
        targetType: "board_thread",
        targetID: threadID,
        targetName: subject.slice(0, 120),
        detail: `${kind} ${priority}`,
      });

      const row = c.one<ThreadRow>("select * from board_threads where id = ?", threadID)!;
      const msgRow = c.one<MessageRow>("select * from board_messages where id = ?", msgID)!;
      return {
        thread: hydrateSingleThread(c, row, rc, parseContext(args.context), now),
        message: formatMessage(msgRow),
      };
    },
  },

  "board.reply": {
    kind: "mutation",
    handler: async (c, args) => {
      const rc = await requireBoardCaller(c, args, SCOPES.boardWrite);
      const workspace = rc.caller.workspace;
      const existing = resolveThread(c, rc, args.thread_id ?? args.id);
      if (existing.status === "archived") {
        throw new VaultError("reopen this archived thread before replying");
      }

      const body = validateBody(args.body);
      const agent = validateSingleLine(args.agent, "agent", 80);
      const returnRepo = validateRepo(args.return_repo, "return_repo");
      const returnBranch = validateSingleLine(args.return_branch, "return_branch", 160);
      const returnRef = validateSingleLine(args.return_ref, "return_ref", 160);
      const resolve = args.resolve === true;
      const resolutionNote = validateNote(args.resolution_note ?? args.note);

      const replyToID = str(args.reply_to_id).trim();
      if (replyToID) {
        const parent = c.one(
          "select 1 as ok from board_messages where workspace_owner_id = ? and thread_id = ? and id = ?",
          workspace, existing.id, replyToID,
        );
        if (!parent) throw new VaultError("reply_to_id not found in this thread");
      }

      checkSecretGuard(c, [body, resolutionNote], existing.id, existing.subject);

      const addedTargets = resolveTargets(c, rc, args.add_targets, false);
      const existingTargetKeys = new Set(
        c.all<{ kind: string; target_value: string }>(
          "select kind, target_value from board_thread_targets where workspace_owner_id = ? and thread_id = ?",
          workspace, existing.id,
        ).map((t) => `${t.kind}:${t.target_value}`),
      );
      const newTargets = addedTargets.filter((t) => !existingTargetKeys.has(`${t.kind}:${t.value}`));
      if (existingTargetKeys.size + newTargets.length > LIMITS.maxBoardTargetsPerThread) {
        throw new VaultError(`a thread may have at most ${LIMITS.maxBoardTargetsPerThread} targets`);
      }

      const currentMsgCount = Number(
        c.one<{ n: number }>(
          "select count(*) as n from board_messages where workspace_owner_id = ? and thread_id = ?",
          workspace, existing.id,
        )?.n ?? 0,
      );
      if (currentMsgCount >= LIMITS.maxBoardMessagesPerThread) {
        throw new VaultError(`thread message limit reached (${LIMITS.maxBoardMessagesPerThread})`);
      }

      const now = nowISO();
      checkWriteRateLimits(c, rc, now, existing.id, existing.subject);

      const msgID = randomHexID("msg_");
      const preview = makePreview(body);

      c.tx(() => {
        const seq = nextBoardSeq(c, workspace, now);
        c.run(
          `insert into board_messages (
             id, workspace_owner_id, thread_id, reply_to_id, kind, body,
             author_id, author_email, author_via, author_key_id, author_key_name, author_agent,
             return_repo, return_branch, return_ref, seq, created_at
           ) values (?, ?, ?, ?, 'message', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          msgID, workspace, existing.id, replyToID, body,
          rc.actorID, rc.actorEmail, rc.via, rc.apiKeyID, rc.apiKeyName, agent,
          returnRepo, returnBranch, returnRef, seq, now,
        );

        let latestSeq = seq;
        if (newTargets.length > 0) {
          for (const t of newTargets) {
            c.run(
              `insert or ignore into board_thread_targets (workspace_owner_id, thread_id, kind, target_value, display_label, added_by_id, added_at)
               values (?, ?, ?, ?, ?, ?, ?)`,
              workspace, existing.id, t.kind, t.value, t.label, rc.actorID, now,
            );
          }
          latestSeq = nextBoardSeq(c, workspace, now);
          const sysID = randomHexID("msg_");
          const labels = newTargets.map((t) => (t.kind === "channel" ? t.label : `${t.kind}:${t.label}`)).join(", ");
          c.run(
            `insert into board_messages (
               id, workspace_owner_id, thread_id, reply_to_id, kind, body,
               author_id, author_email, author_via, author_key_id, author_key_name, author_agent,
               return_repo, return_branch, return_ref, seq, created_at
             ) values (?, ?, ?, '', 'system', ?, ?, ?, ?, ?, ?, ?, '', '', '', ?, ?)`,
            sysID, workspace, existing.id, `Added ${labels} (${rc.actorLabel})`,
            rc.actorID, rc.actorEmail, rc.via, rc.apiKeyID, rc.apiKeyName, agent,
            latestSeq, now,
          );
        }

        const totalMessages = Number(
          c.one<{ n: number }>(
            "select count(*) as n from board_messages where workspace_owner_id = ? and thread_id = ?",
            workspace, existing.id,
          )?.n ?? currentMsgCount + 1,
        );

        if (resolve) {
          c.run(
            `update board_threads
             set status = 'resolved', resolved_by = ?, resolved_at = ?, resolution_note = ?,
                 message_count = ?, last_message_id = ?, last_message_at = ?, last_message_author = ?,
                 last_message_preview = ?, seq = ?, updated_at = ?
             where workspace_owner_id = ? and id = ?`,
            rc.actorLabel, now, resolutionNote,
            totalMessages, msgID, now, rc.actorLabel, preview, latestSeq, now,
            workspace, existing.id,
          );
        } else {
          c.run(
            `update board_threads
             set message_count = ?, last_message_id = ?, last_message_at = ?, last_message_author = ?,
                 last_message_preview = ?, seq = ?, updated_at = ?
             where workspace_owner_id = ? and id = ?`,
            totalMessages, msgID, now, rc.actorLabel, preview, latestSeq, now,
            workspace, existing.id,
          );
        }

        upsertReadWatermark(c, workspace, rc.readerKey, existing.id, latestSeq, now);
      });

      c.audit({
        action: "board.reply",
        targetType: "board_thread",
        targetID: existing.id,
        targetName: existing.subject.slice(0, 120),
        detail: resolve ? "resolved" : "",
      });
      if (resolve) {
        c.audit({
          action: "board.resolve",
          targetType: "board_thread",
          targetID: existing.id,
          targetName: existing.subject.slice(0, 120),
          detail: "via reply",
        });
      }

      const row = c.one<ThreadRow>("select * from board_threads where id = ?", existing.id)!;
      const msgRow = c.one<MessageRow>("select * from board_messages where id = ?", msgID)!;
      return {
        thread: hydrateSingleThread(c, row, rc, parseContext(args.context), now),
        message: formatMessage(msgRow),
      };
    },
  },

  "board.updateStatus": {
    kind: "mutation",
    handler: async (c, args) => {
      const rc = await requireBoardCaller(c, args, SCOPES.boardWrite);
      const workspace = rc.caller.workspace;
      const targetThread = resolveThread(c, rc, args.thread_id ?? args.id);

      const actionRaw = str(args.action).trim().toLowerCase();
      if (!(STATUS_ACTIONS as readonly string[]).includes(actionRaw)) {
        throw new VaultError(`action must be one of ${STATUS_ACTIONS.join(", ")}`);
      }
      const action = actionRaw as StatusAction;

      const note = validateNote(args.note);
      const agent = validateSingleLine(args.agent, "agent", 80);
      const force = args.force === true;

      checkSecretGuard(c, [note], targetThread.id, targetThread.subject);

      let ttlMinutes: number = BOARD_LIMITS.defaultClaimTTLMinutes;
      if (action === "claim" && args.claim_ttl_minutes !== undefined && args.claim_ttl_minutes !== null) {
        ttlMinutes = int(args.claim_ttl_minutes);
        if (ttlMinutes !== 0 && (ttlMinutes < 15 || ttlMinutes > BOARD_LIMITS.maxClaimTTLMinutes)) {
          throw new VaultError(`claim_ttl_minutes must be 0 or between 15 and ${BOARD_LIMITS.maxClaimTTLMinutes}`);
        }
      }

      const now = nowISO();
      const sysID = randomHexID("msg_");

      c.tx(() => {
        const current = c.one<ThreadRow>(
          "select * from board_threads where workspace_owner_id = ? and id = ?",
          workspace, targetThread.id,
        );
        if (!current) throw new VaultError("thread not found", 404);

        let sysBody = "";
        switch (action) {
          case "claim": {
            if (current.status !== "open" && current.status !== "claimed") {
              throw new VaultError("only open or claimed threads can be claimed");
            }
            const sameClaimer = rc.apiKeyID
              ? current.claimed_by_key_id === rc.apiKeyID
              : current.claimed_by_id === rc.actorID && current.claimed_by_key_id === "";
            const isStale = current.claim_expires_at !== null && current.claim_expires_at !== "" && current.claim_expires_at <= now;
            if (current.status === "claimed" && !sameClaimer && !isStale && !force) {
              const holder = current.claimed_by_key_name
                ? `${current.claimed_by_email} (key ${current.claimed_by_key_name})`
                : current.claimed_by_email || current.claimed_by_id;
              throw new VaultError(`claimed by ${holder}`, 409);
            }
            const expiresAt = ttlMinutes > 0 ? addMs(now, ttlMinutes * 60_000) : null;
            const seq = nextBoardSeq(c, workspace, now);
            sysBody = current.status === "claimed" && !sameClaimer && force
              ? `Took over claim (${rc.actorLabel})`
              : `Claimed by ${rc.actorLabel}`;
            if (note) sysBody += ` — ${note}`;
            c.run(
              `insert into board_messages (
                 id, workspace_owner_id, thread_id, reply_to_id, kind, body,
                 author_id, author_email, author_via, author_key_id, author_key_name, author_agent,
                 return_repo, return_branch, return_ref, seq, created_at
               ) values (?, ?, ?, '', 'system', ?, ?, ?, ?, ?, ?, ?, '', '', '', ?, ?)`,
              sysID, workspace, current.id, sysBody,
              rc.actorID, rc.actorEmail, rc.via, rc.apiKeyID, rc.apiKeyName, agent,
              seq, now,
            );
            c.run(
              `update board_threads
               set status = 'claimed', claimed_by_id = ?, claimed_by_email = ?,
                   claimed_by_key_id = ?, claimed_by_key_name = ?, claimed_by_agent = ?,
                   claimed_at = ?, claim_expires_at = ?,
                   message_count = message_count + 1, seq = ?, updated_at = ?
               where workspace_owner_id = ? and id = ?`,
              rc.actorID, rc.actorEmail, rc.apiKeyID, rc.apiKeyName, agent, now, expiresAt,
              seq, now, workspace, current.id,
            );
            upsertReadWatermark(c, workspace, rc.readerKey, current.id, seq, now);
            break;
          }
          case "release": {
            if (current.status !== "claimed") throw new VaultError("thread is not claimed");
            const allowed =
              current.claimed_by_id === rc.actorID ||
              current.author_id === rc.actorID ||
              rc.caller.access.owner;
            if (!allowed) throw deny("only the claimer, thread author, or workspace owner can release a claim");
            const seq = nextBoardSeq(c, workspace, now);
            sysBody = `Released claim (${rc.actorLabel})`;
            if (note) sysBody += ` — ${note}`;
            c.run(
              `insert into board_messages (
                 id, workspace_owner_id, thread_id, reply_to_id, kind, body,
                 author_id, author_email, author_via, author_key_id, author_key_name, author_agent,
                 return_repo, return_branch, return_ref, seq, created_at
               ) values (?, ?, ?, '', 'system', ?, ?, ?, ?, ?, ?, ?, '', '', '', ?, ?)`,
              sysID, workspace, current.id, sysBody,
              rc.actorID, rc.actorEmail, rc.via, rc.apiKeyID, rc.apiKeyName, agent,
              seq, now,
            );
            c.run(
              `update board_threads
               set status = 'open', claimed_by_id = '', claimed_by_email = '',
                   claimed_by_key_id = '', claimed_by_key_name = '', claimed_by_agent = '',
                   claimed_at = null, claim_expires_at = null,
                   message_count = message_count + 1, seq = ?, updated_at = ?
               where workspace_owner_id = ? and id = ?`,
              seq, now, workspace, current.id,
            );
            upsertReadWatermark(c, workspace, rc.readerKey, current.id, seq, now);
            break;
          }
          case "resolve": {
            if (current.status === "archived") throw new VaultError("reopen this archived thread before resolving");
            const seq = nextBoardSeq(c, workspace, now);
            sysBody = `Resolved by ${rc.actorLabel}`;
            if (note) sysBody += ` — ${note}`;
            c.run(
              `insert into board_messages (
                 id, workspace_owner_id, thread_id, reply_to_id, kind, body,
                 author_id, author_email, author_via, author_key_id, author_key_name, author_agent,
                 return_repo, return_branch, return_ref, seq, created_at
               ) values (?, ?, ?, '', 'system', ?, ?, ?, ?, ?, ?, ?, '', '', '', ?, ?)`,
              sysID, workspace, current.id, sysBody,
              rc.actorID, rc.actorEmail, rc.via, rc.apiKeyID, rc.apiKeyName, agent,
              seq, now,
            );
            c.run(
              `update board_threads
               set status = 'resolved', resolved_by = ?, resolved_at = ?, resolution_note = ?,
                   message_count = message_count + 1, seq = ?, updated_at = ?
               where workspace_owner_id = ? and id = ?`,
              rc.actorLabel, now, note, seq, now, workspace, current.id,
            );
            upsertReadWatermark(c, workspace, rc.readerKey, current.id, seq, now);
            break;
          }
          case "reopen": {
            if (current.status === "open") throw new VaultError("thread is already open");
            const seq = nextBoardSeq(c, workspace, now);
            sysBody = `Reopened by ${rc.actorLabel}`;
            if (note) sysBody += ` — ${note}`;
            c.run(
              `insert into board_messages (
                 id, workspace_owner_id, thread_id, reply_to_id, kind, body,
                 author_id, author_email, author_via, author_key_id, author_key_name, author_agent,
                 return_repo, return_branch, return_ref, seq, created_at
               ) values (?, ?, ?, '', 'system', ?, ?, ?, ?, ?, ?, ?, '', '', '', ?, ?)`,
              sysID, workspace, current.id, sysBody,
              rc.actorID, rc.actorEmail, rc.via, rc.apiKeyID, rc.apiKeyName, agent,
              seq, now,
            );
            c.run(
              `update board_threads
               set status = 'open', claimed_by_id = '', claimed_by_email = '',
                   claimed_by_key_id = '', claimed_by_key_name = '', claimed_by_agent = '',
                   claimed_at = null, claim_expires_at = null,
                   resolved_by = '', resolved_at = null, resolution_note = '',
                   message_count = message_count + 1, seq = ?, updated_at = ?
               where workspace_owner_id = ? and id = ?`,
              seq, now, workspace, current.id,
            );
            upsertReadWatermark(c, workspace, rc.readerKey, current.id, seq, now);
            break;
          }
          case "archive": {
            const allowed = current.author_id === rc.actorID || rc.caller.access.owner;
            if (!allowed) throw deny("only the thread author or workspace owner can archive a thread");
            if (current.status === "archived") throw new VaultError("thread is already archived");
            const seq = nextBoardSeq(c, workspace, now);
            sysBody = `Archived by ${rc.actorLabel}`;
            if (note) sysBody += ` — ${note}`;
            c.run(
              `insert into board_messages (
                 id, workspace_owner_id, thread_id, reply_to_id, kind, body,
                 author_id, author_email, author_via, author_key_id, author_key_name, author_agent,
                 return_repo, return_branch, return_ref, seq, created_at
               ) values (?, ?, ?, '', 'system', ?, ?, ?, ?, ?, ?, ?, '', '', '', ?, ?)`,
              sysID, workspace, current.id, sysBody,
              rc.actorID, rc.actorEmail, rc.via, rc.apiKeyID, rc.apiKeyName, agent,
              seq, now,
            );
            c.run(
              `update board_threads
               set status = 'archived', message_count = message_count + 1, seq = ?, updated_at = ?
               where workspace_owner_id = ? and id = ?`,
              seq, now, workspace, current.id,
            );
            upsertReadWatermark(c, workspace, rc.readerKey, current.id, seq, now);
            break;
          }
        }
      });

      c.audit({
        action: `board.${action}`,
        targetType: "board_thread",
        targetID: targetThread.id,
        targetName: targetThread.subject.slice(0, 120),
        detail: force ? "force" : "",
      });

      const updatedRow = c.one<ThreadRow>("select * from board_threads where id = ?", targetThread.id)!;
      const sysRow = c.one<MessageRow>("select * from board_messages where id = ?", sysID)!;
      return {
        thread: hydrateSingleThread(c, updatedRow, rc, parseContext(args.context), now),
        system_message: formatMessage(sysRow),
      };
    },
  },

  "board.markRead": {
    kind: "mutation",
    handler: async (c, args) => {
      const rc = await requireBoardCaller(c, args, SCOPES.boardRead);
      const workspace = rc.caller.workspace;
      const ctx = parseContext(args.context);
      const now = nowISO();

      let updated = 0;
      if (args.all_for_me === true) {
        const forMe = loadForMeThreads(c, rc, ctx, now).filter((t) => t.unread);
        c.tx(() => {
          for (const t of forMe) {
            if (upsertReadWatermark(c, workspace, rc.readerKey, t.id, t.seq, now)) updated++;
          }
        });
      } else {
        const ids: string[] = [];
        if (args.thread_id !== undefined && args.thread_id !== null && str(args.thread_id).trim()) {
          ids.push(str(args.thread_id).trim());
        }
        if (Array.isArray(args.thread_ids)) {
          for (const raw of args.thread_ids) {
            const v = str(raw).trim();
            if (v) ids.push(v);
          }
        }
        if (!ids.length) throw new VaultError("thread_id, thread_ids, or all_for_me is required");
        if (ids.length > 200) throw new VaultError("cannot mark more than 200 threads read at once");

        const hasUpTo = args.up_to_seq !== undefined && args.up_to_seq !== null;
        const upTo = hasUpTo ? Math.max(0, int(args.up_to_seq)) : 0;

        const resolved = ids.map((id) => resolveThread(c, rc, id));
        const seen = new Set<string>();
        c.tx(() => {
          for (const thread of resolved) {
            if (seen.has(thread.id)) continue;
            seen.add(thread.id);
            const targetSeq = hasUpTo ? Math.min(upTo, Number(thread.seq)) : Number(thread.seq);
            if (upsertReadWatermark(c, workspace, rc.readerKey, thread.id, targetSeq, now)) updated++;
          }
        });
      }

      const unreadForMe = loadForMeThreads(c, rc, ctx, now).filter((t) => t.unread).length;
      return { updated, unread_for_me: unreadForMe };
    },
  },

  "board.delete": {
    kind: "mutation",
    handler: async (c, args) => {
      const caller = await callerAny(c, args);
      if (!caller.access.owner) throw deny("only the workspace owner can delete board messages");
      checkBoardScope(caller, SCOPES.boardWrite);
      const rc = resolveCaller(c, caller);
      const workspace = caller.workspace;

      const rawThreadID = str(args.thread_id ?? args.id).trim();
      if (!rawThreadID) throw new VaultError("thread_id is required");

      let thread: ThreadRow;
      try {
        thread = resolveThread(c, rc, rawThreadID);
      } catch (error) {
        if (error instanceof VaultError && error.status === 404) return { deleted: false };
        throw error;
      }

      const messageID = str(args.message_id).trim();
      const now = nowISO();

      if (messageID) {
        const msg = c.one<MessageRow>(
          "select * from board_messages where workspace_owner_id = ? and thread_id = ? and id = ?",
          workspace, thread.id, messageID,
        );
        if (!msg) return { deleted: false };
        const opening = c.one<{ id: string }>(
          "select id from board_messages where workspace_owner_id = ? and thread_id = ? order by seq asc limit 1",
          workspace, thread.id,
        );
        if (opening && opening.id === messageID) {
          throw new VaultError("cannot delete the opening message; delete the thread instead");
        }
        c.tx(() => {
          c.run(
            "delete from board_messages where workspace_owner_id = ? and thread_id = ? and id = ?",
            workspace, thread.id, messageID,
          );
          const remainingCount = Number(
            c.one<{ n: number }>(
              "select count(*) as n from board_messages where workspace_owner_id = ? and thread_id = ?",
              workspace, thread.id,
            )?.n ?? 0,
          );
          const lastMsg = c.one<MessageRow>(
            "select * from board_messages where workspace_owner_id = ? and thread_id = ? and kind = 'message' order by seq desc limit 1",
            workspace, thread.id,
          );
          const lastAuthor = lastMsg
            ? (lastMsg.author_key_id
              ? `${lastMsg.author_email || lastMsg.author_id} (key ${lastMsg.author_key_name || lastMsg.author_key_id})`
              : (lastMsg.author_email || lastMsg.author_id))
            : "";
          const seq = nextBoardSeq(c, workspace, now);
          c.run(
            `update board_threads
             set message_count = ?, last_message_id = ?, last_message_at = ?, last_message_author = ?,
                 last_message_preview = ?, seq = ?, updated_at = ?
             where workspace_owner_id = ? and id = ?`,
            remainingCount,
            lastMsg ? lastMsg.id : "",
            lastMsg ? lastMsg.created_at : thread.created_at,
            lastAuthor,
            lastMsg ? makePreview(lastMsg.body) : "",
            seq,
            now,
            workspace,
            thread.id,
          );
        });
        c.audit({
          action: "board.delete",
          targetType: "board_thread",
          targetID: thread.id,
          targetName: thread.subject.slice(0, 120),
          detail: `message ${messageID}`,
        });
        return { deleted: true };
      }

      c.tx(() => {
        c.run("delete from board_messages where workspace_owner_id = ? and thread_id = ?", workspace, thread.id);
        c.run("delete from board_thread_targets where workspace_owner_id = ? and thread_id = ?", workspace, thread.id);
        c.run("delete from board_reads where workspace_owner_id = ? and thread_id = ?", workspace, thread.id);
        c.run("delete from board_threads where workspace_owner_id = ? and id = ?", workspace, thread.id);
        nextBoardSeq(c, workspace, now);
      });
      c.audit({
        action: "board.delete",
        targetType: "board_thread",
        targetID: thread.id,
        targetName: thread.subject.slice(0, 120),
        detail: "thread",
      });
      return { deleted: true };
    },
  },
};
