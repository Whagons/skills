// Every vault function, ported from gonvex/skills.go, gonvex/access.go and
// gonvex/syncs.go with the same paths, arguments, result shapes and error
// strings. See docs/cloudflare/DESIGN.md §2.2 and §4.4.

import {
  ALL_SCOPES, AUDIT_READ, Ctx, DEFAULT_GOOGLE_CLIENT_ID, LIMITS, PENDING_ERROR, SCOPES, type Access, type AccessRole, type Caller, type Identity, type Item, type Row,
  allows, allowsCreate, callerAny, callerRole, ensureProjects, fullAccess, identityAllowed, identityRole, isOwner, normalizeScopes, parseRole,
  randomProjectID, readRole, requireAccess, roleAllows, roleGrants, scopedID, verifyAPIKey, verifySession, verifySessionIdentity,
} from "./context";
import { validateSkillFiles } from "./skill-files";
import { BOARD_FUNCTIONS } from "./board";
import { decryptSecret, encryptSecret } from "./crypto";
import {
  DAY_MS, VaultError, addMs, byteLength, deny, hasControl, hasSpace, hashToken, nowISO, randomID, randomToken,
  sha256Hex, splitCSV, unauthorized,
} from "./util";
import {
  FEEDBACK_KINDS, FEEDBACK_STATUSES, GATE, countWords, findBannedTerm, frontmatterDescription, gatedText,
  type CredentialMeta, type CredentialSyncRow, type CredentialVisibility, type Feedback, type Project, type SavedSkill, type SkillMeta, type SkillSyncRow,
} from "../../shared/vault-api.ts";

export { GATE, countWords, findBannedTerm };

type Args = Record<string, unknown>;
type Handler = (c: Ctx, args: Args, prepared?: unknown) => Promise<unknown>;
export type FunctionKind = "query" | "mutation" | "action" | "sync";
export type FunctionDef = {
  kind: FunctionKind;
  handler: Handler;
  // Network work done before the call is serialized (Google token checks).
  prepare?: (c: Ctx, args: Args) => Promise<unknown>;
};

const s = (value: unknown) => (typeof value === "string" ? value : value == null ? "" : String(value));
const deleted = (value: boolean) => ({ deleted: value });

// ---------------------------------------------------------------------------
// Row shapes

// SkillMeta, CredentialMeta, Project, Feedback and SavedSkill are defined in
// shared/vault-api.ts, which the UI imports too.

function skillMeta(row: Row): SkillMeta {
  return {
    id: s(row.id), name: s(row.name), summary: s(row.summary), created_at: s(row.created_at), updated_at: s(row.updated_at),
    approved: row.approved_at !== null && row.approved_at !== undefined,
    project_id: s(row.project_id), word_count: Number(row.word_count ?? 0), open_feedback: Number(row.open_feedback ?? 0),
  };
}

function credentialMeta(row: Row): CredentialMeta {
  return {
    id: s(row.id), name: s(row.name), summary: s(row.summary), created_at: s(row.created_at), updated_at: s(row.updated_at),
    project_id: s(row.project_id), visibility: row.visibility === "personal" ? "personal" : "shared",
  };
}

// Open feedback is counted when read, never stored on the skill.
const OPEN_FEEDBACK = `(select count(*) from skill_feedback f where f.workspace_owner_id = skills.owner_id and f.skill_id = skills.id and f.status = 'open') as open_feedback`;

function apiKeyRecord(row: Row, canRevoke = false) {
  const record: Record<string, unknown> = {
    can_revoke: canRevoke, id: s(row.id), name: s(row.name), prefix: s(row.prefix), created_at: s(row.created_at),
  };
  if (row.revoked_at) record.revoked_at = s(row.revoked_at);
  record.expires_at = row.expires_at ? s(row.expires_at) : null;
  record.scopes = splitCSV(s(row.scopes));
  if (row.created_by) record.created_by = s(row.created_by);
  return record;
}

// ---------------------------------------------------------------------------
// Skills

function skillIdentityKey(id: string, name: string): string {
  let value = id.trim();
  const index = value.indexOf("_");
  if (index === 12 && value.length > 13) value = value.slice(index + 1);
  value = value.replace(/^local-/, "").replace(/^cloud-/, "");
  return value ? value.toLowerCase() : name.trim().toLowerCase();
}

function sortByNameThenNewest<T extends { name: string; updated_at: string }>(items: T[]): T[] {
  return items.sort((a, b) => {
    const left = a.name.toLowerCase();
    const right = b.name.toLowerCase();
    if (left === right) return b.updated_at.localeCompare(a.updated_at);
    return left < right ? -1 : 1;
  });
}

function listSkills(c: Ctx, workspace: string, approvedOnly: boolean): SkillMeta[] {
  const rows = c.all(
    `select id, name, summary, created_at, updated_at, approved_at, project_id, word_count, ${OPEN_FEEDBACK} from skills
     where owner_id = ? and (? = 0 or approved_at is not null) order by name_key, updated_at desc`,
    workspace, approvedOnly ? 1 : 0,
  );
  const byKey = new Map<string, SkillMeta>();
  for (const row of rows) {
    const skill = skillMeta(row);
    const key = skillIdentityKey(skill.id, skill.name);
    const current = byKey.get(key);
    if (!current || skill.updated_at > current.updated_at) byKey.set(key, skill);
  }
  return sortByNameThenNewest([...byKey.values()]);
}

async function existingSkillID(c: Ctx, workspace: string, rawID: string, name: string): Promise<string> {
  const id = rawID.trim();
  const scoped = await scopedID(workspace, id);
  const key = name.trim().toLowerCase();
  const row = c.one<{ id: string }>(
    `select id from skills where owner_id = ? and (id = ? or id = ? or name_key = ?)
     order by case when id = ? then 0 when name_key = ? then 1 when id = ? then 2 else 3 end, updated_at desc limit 1`,
    workspace, scoped, id, key, scoped, key, id,
  );
  return row?.id?.trim() ? row.id : scoped;
}

async function getSkill(c: Ctx, workspace: string, rawID: unknown, rawName: unknown, approvedOnly: boolean) {
  const id = s(rawID).trim();
  const name = s(rawName).trim();
  const row = c.one(
    `select *, ${OPEN_FEEDBACK} from skills where owner_id = ? and ((? <> '' and id = ?) or (? <> '' and name_key = ?))
     and (? = 0 or approved_at is not null) order by updated_at desc limit 1`,
    workspace, id, id, name, name.toLowerCase(), approvedOnly ? 1 : 0,
  );
  if (!row) throw new VaultError("skill not found", 404);
  return { ...skillMeta(row), content: await c.skillContent(row) };
}

// ---------------------------------------------------------------------------
// Publish gate (server side, for every caller). Size limits apply to every
// project; banned personal terms to every project except Personal.

function bannedTerms(c: Ctx, workspace: string): string[] {
  const row = c.one<{ value: string }>("select value from skill_workspace_settings where workspace_owner_id = ? and key = 'banned_terms'", workspace);
  if (!row) return [];
  try {
    const value = JSON.parse(row.value);
    return Array.isArray(value) ? value.map(String) : [];
  } catch {
    return [];
  }
}

function checkBannedTerms(c: Ctx, workspace: string, text: string) {
  const term = findBannedTerm(bannedTerms(c, workspace), text);
  if (term) {
    throw new VaultError(
      `skill contains the banned term "${term}"; replace personal references with neutral wording such as "the Whagons developer" or "the operator"`,
    );
  }
}

// Returns warnings; throws on a hard failure.
function publishGate(c: Ctx, workspace: string, skill: { name: string; summary: string; content: string; projectID: string }, personalID: string): string[] {
  const warnings: string[] = [];
  for (const description of [skill.summary.trim(), frontmatterDescription(skill.content)]) {
    const chars = [...description].length;
    if (chars > GATE.maxDescriptionChars) {
      throw new VaultError(`skill description is ${chars} characters; the limit is ${GATE.maxDescriptionChars}`);
    }
  }
  try {
    validateSkillFiles(skill.content);
  } catch (error) {
    throw new VaultError((error as Error).message);
  }
  const words = countWords(skill.content);
  if (words > GATE.maxWords) {
    throw new VaultError(`skill body is ${words} words; the limit is ${GATE.maxWords}. Split it or move reference material out`);
  }
  if (words > GATE.warnWords) warnings.push(`skill body is ${words} words; keep skills under ${GATE.warnWords} words`);
  if (skill.projectID !== personalID) checkBannedTerms(c, workspace, gatedText(skill));
  return warnings;
}

// ---------------------------------------------------------------------------
// Projects

type ProjectRow = { id: string; name: string; personal: number };

function findProject(c: Ctx, workspace: string, raw: unknown): ProjectRow {
  const value = s(raw).trim();
  const row = value ? c.one<ProjectRow>(
    "select id, name, personal from skill_projects where workspace_owner_id = ? and (id = ? or name_key = ?) order by case when id = ? then 0 else 1 end limit 1",
    workspace, value, value.toLowerCase(), value,
  ) : null;
  if (!row) throw new VaultError("project not found", 404);
  return row;
}

function projectArg(args: Args): string {
  return s(args.project_id).trim() || s(args.project).trim();
}

const MOVE_OWNER_ONLY = "only the workspace owner can move items between projects";
const PERSONAL_DENIED = "your role does not allow access to this item";

type SaveSkillInput = {
  id: string; name: string; summary: string; content: string; approved: boolean; approvedBy: string;
  project: string; resolves: string[]; caller: Caller;
};

async function saveSkill(c: Ctx, workspace: string, input: SaveSkillInput): Promise<SavedSkill> {
  const name = input.name.trim();
  const content = input.content.trim();
  const summary = input.summary;
  const { caller, approved, approvedBy } = input;
  if (!name) throw new VaultError("skill name is required");
  if (!content) throw new VaultError("skill content is required");
  if (byteLength(name) > LIMITS.maxNameLength || byteLength(summary) > LIMITS.maxSummaryLength) {
    throw new VaultError("skill name or summary exceeds the allowed length");
  }
  if (hasControl(name) || hasControl(summary)) throw new VaultError("skill name or summary contains control characters");
  const contentBytes = byteLength(content);
  if (contentBytes > LIMITS.maxSkillContentBytes) throw new VaultError(`skill content exceeds the ${LIMITS.maxSkillContentBytes}-byte limit`);
  let id = input.id.trim() || randomID();
  if (id.length > 240) throw new VaultError("skill id is too long");
  id = await existingSkillID(c, workspace, id, name);
  const existing = c.one<{ project_id: string }>("select project_id from skills where owner_id = ? and id = ?", workspace, id);
  if (!existing) {
    const count = Number(c.one<{ n: number }>("select count(*) as n from skills where owner_id = ?", workspace)?.n ?? 0);
    if (count >= LIMITS.maxWorkspaceSkills) throw new VaultError(`workspace skill limit reached (${LIMITS.maxWorkspaceSkills})`);
  }
  let projectID = existing?.project_id || caller.projects.defaultID;
  if (input.project) {
    const target = findProject(c, workspace, input.project);
    if (existing && target.id !== existing.project_id && !caller.access.owner) throw deny(MOVE_OWNER_ONLY);
    if (target.personal && !caller.access.owner) throw deny(PERSONAL_DENIED);
    projectID = target.id;
  }
  const warnings = publishGate(c, workspace, { name, summary, content, projectID }, caller.projects.personalID);
  const resolves = [...new Set(input.resolves.map((value) => value.trim()).filter(Boolean))];
  if (resolves.length > 50) throw new VaultError("a publish can resolve at most 50 feedback reports");
  for (const feedbackID of resolves) {
    if (!c.one("select 1 as ok from skill_feedback where workspace_owner_id = ? and id = ? and skill_id = ?", workspace, feedbackID, id)) {
      throw new VaultError(`feedback ${feedbackID} is not a report on this skill`);
    }
  }
  if (resolves.length && !approved) warnings.push("feedback stays open until the workspace owner publishes this proposal");
  const hash = await sha256Hex(content);
  let inline = content;
  let r2Key: string | null = null;
  if (contentBytes > LIMITS.inlineContentBytes) {
    if (!c.env.BLOBS) throw new VaultError("skill content storage is not configured", 500);
    r2Key = `skills/${id}/${hash}`;
    await c.env.BLOBS.put(r2Key, content, { httpMetadata: { contentType: "text/markdown; charset=utf-8" } });
    inline = "";
  }
  const summaryTrimmed = summary.trim();
  const now = nowISO();
  const approvedAt = approved ? now : null;
  const words = countWords(content);
  const resolver = approved && resolves.length ? actorLabel(c, caller) : "";
  const row = c.tx(() => {
    const saved = c.one<{ created_at: string }>(
      `insert into skills (id, owner_id, name, name_key, summary, content, content_r2_key, content_hash, approved_at, approved_by, created_at, updated_at, project_id, word_count)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict (id) do update set name = excluded.name, name_key = excluded.name_key, summary = excluded.summary,
         content = excluded.content, content_r2_key = excluded.content_r2_key, content_hash = excluded.content_hash,
         approved_at = excluded.approved_at, approved_by = excluded.approved_by, updated_at = excluded.updated_at,
         project_id = excluded.project_id, word_count = excluded.word_count
       where skills.owner_id = excluded.owner_id
       returning created_at`,
      id, workspace, name, name.toLowerCase(), summaryTrimmed, inline, r2Key, hash, approvedAt, approvedBy, now, now, projectID, words,
    );
    if (saved && resolver) {
      for (const feedbackID of resolves) {
        c.run(
          "update skill_feedback set status = 'fixed', resolved_at = ?, resolved_by = ?, note = ? where workspace_owner_id = ? and id = ? and skill_id = ?",
          now, resolver, "fixed by publish", workspace, feedbackID, id,
        );
      }
    }
    return saved;
  });
  if (!row) throw new VaultError("skill id is unavailable");
  if (resolver) {
    for (const feedbackID of resolves) {
      c.audit({ action: "feedback.resolve", targetType: "skill", targetID: id, targetName: name, detail: `${feedbackID} fixed by publish` });
    }
  }
  const openFeedback = Number(c.one<{ n: number }>(
    "select count(*) as n from skill_feedback where workspace_owner_id = ? and skill_id = ? and status = 'open'", workspace, id,
  )?.n ?? 0);
  return {
    id, name, summary: summaryTrimmed, created_at: s(row.created_at), updated_at: now, approved, content,
    project_id: projectID, word_count: words, open_feedback: openFeedback, warnings,
  };
}

const OWNER_ONLY_SKILL_CHANGE = "only the workspace owner can change or delete a published skill; propose a new skill instead";

function resolvesArg(args: Args): string[] {
  if (args.resolves === undefined || args.resolves === null) return [];
  if (!Array.isArray(args.resolves)) throw new VaultError("resolves must be a list of feedback ids");
  return args.resolves.map((value) => s(value));
}

async function writeWorkspaceSkill(c: Ctx, caller: Caller, actor: string, owner: boolean, publish: boolean, args: Args) {
  const workspace = caller.workspace;
  const id = s(args.id);
  const name = s(args.name);
  const input = { id, name, summary: s(args.summary), content: s(args.content), project: projectArg(args), resolves: resolvesArg(args), caller };
  if (!owner) {
    const existing = await existingSkillID(c, workspace, id, name);
    if (c.one("select 1 as ok from skills where owner_id = ? and id = ? and approved_at is not null", workspace, existing)) {
      throw deny(OWNER_ONLY_SKILL_CHANGE);
    }
    return saveSkill(c, workspace, { ...input, approved: false, approvedBy: "" });
  }
  return saveSkill(c, workspace, { ...input, approved: publish, approvedBy: publish ? actor : "" });
}

// Deleting an item also removes its grants and (for skills) its feedback.
function deleteSkill(c: Ctx, workspace: string, rawID: unknown) {
  const id = s(rawID).trim();
  if (!id) throw new VaultError("skill id is required");
  return deleted(c.tx(() => {
    const count = c.run("delete from skills where owner_id = ? and id = ?", workspace, id);
    if (count) {
      c.run("delete from skill_access_role_grants where workspace_owner_id = ? and kind = 'skill' and target_id = ?", workspace, id);
      c.run("delete from skill_feedback where workspace_owner_id = ? and skill_id = ?", workspace, id);
    }
    return count;
  }) > 0);
}

function filterAccess<T extends Item>(rows: T[], access: Access, scope: string): T[] {
  return rows.filter((row) => allows(access, scope, row));
}

// "email" for sessions, "email (key NAME)" for API keys.
function actorLabel(c: Ctx, caller: Caller): string {
  const email = lookupUser(c, caller.identity.ownerID)?.email ?? caller.identity.ownerID;
  if (!caller.key) return email;
  const key = c.one<{ name: string }>("select name from skill_api_keys where id = ?", caller.key.keyID);
  return `${email} (key ${key?.name ?? caller.key.keyID})`;
}

// ---------------------------------------------------------------------------
// Credentials

type CredentialItem = Item & { created_by: string; name: string; visibility: CredentialVisibility };
const CREDENTIAL_META = "id, owner_id, created_by, name, summary, created_at, updated_at, project_id, visibility";
const SHARED_CREDENTIAL_DENIED = "managing shared credentials requires an explicit shared credential grant";

function canSeePersonalCredential(caller: Caller, item: CredentialItem): boolean {
  return caller.access.owner || item.created_by === caller.identity.ownerID;
}

function canManageCredential(caller: Caller, item: CredentialItem): boolean {
  if (item.visibility === "personal") return canSeePersonalCredential(caller, item);
  return caller.access.owner || allows(caller.access, SCOPES.credentialsManageShared, item);
}

function canCreateSharedCredential(caller: Caller, projectID: string): boolean {
  return caller.access.owner || allowsCreate(caller.access, SCOPES.credentialsManageShared, projectID);
}

function canReadCredential(caller: Caller, item: CredentialItem): boolean {
  if (caller.key && !splitCSV(caller.key.scopes).includes(SCOPES.credentialsRead)) return false;
  if (item.visibility === "personal") return canSeePersonalCredential(caller, item);
  return allows(caller.access, SCOPES.credentialsRead, item);
}

function credentialVisibility(raw: unknown): CredentialVisibility | undefined {
  if (raw === undefined) return undefined;
  if (raw === "personal" || raw === "shared") return raw;
  throw new VaultError("credential visibility must be personal or shared");
}

function listCredentials(c: Ctx, caller: Caller, args: Args): CredentialMeta[] {
  const visibility = credentialVisibility(args.visibility);
  return c.all<Row & CredentialItem>(
    `select ${CREDENTIAL_META} from skill_credentials where owner_id = ? order by name_key, visibility, id`, caller.workspace,
  ).filter((row) => (!visibility || visibility === row.visibility) && canReadCredential(caller, row)).map(credentialMeta);
}

function credentialCaller(c: Ctx, args: Args, agent: boolean, scope: string): Promise<Caller> {
  return callerRole(c, agent ? args.apiKey : args.sessionToken, agent, scope);
}

async function getCredential(c: Ctx, caller: Caller, args: Args) {
  const { workspace } = caller;
  const id = s(args.id).trim();
  const name = s(args.name).trim().toLowerCase();
  const visibility = credentialVisibility(args.visibility);
  const rows = c.all<Row & CredentialItem>(
    `select ${CREDENTIAL_META}, name_key, secret_value from skill_credentials
     where owner_id = ? and ((? <> '' and id = ?) or (? = '' and name_key = ?)) order by visibility desc`,
    workspace, id, id, id, name,
  ).filter((row) => (!visibility || row.visibility === visibility) && (
    row.visibility === "shared" || (id ? canSeePersonalCredential(caller, row) : row.created_by === caller.identity.ownerID)
  ));
  const row = rows.find((item) => (!name || item.name_key === name) && canReadCredential(caller, item));
  if (!row && rows.length) {
    throw deny(caller.role.scopes.includes(SCOPES.credentialsRead)
      ? "your role does not allow access to this item" : "your role does not allow this action");
  }
  if (!row) throw new VaultError("credential not found", 404);
  const meta = credentialMeta(row);
  const decrypted = await decryptSecret(c.keys(), workspace, meta.id, s(row.secret_value));
  if (decrypted.migrate) {
    const stored = await encryptSecret(c.keys(), workspace, meta.id, decrypted.value);
    c.run("update skill_credentials set secret_value = ? where owner_id = ? and id = ?", stored, workspace, meta.id);
  }
  return { ...meta, value: decrypted.value };
}

async function saveCredential(c: Ctx, caller: Caller, args: Args) {
  const { workspace, identity } = caller;
  const name = s(args.name).trim();
  const value = s(args.value);
  const summary = s(args.summary).trim();
  if (!name) throw new VaultError("credential name is required");
  if (!value) throw new VaultError("credential value is required");
  if (byteLength(name) > LIMITS.maxNameLength || byteLength(s(args.summary)) > LIMITS.maxSummaryLength) {
    throw new VaultError("credential name or summary exceeds the allowed length");
  }
  if (hasControl(name) || hasControl(s(args.summary))) throw new VaultError("credential name or summary contains control characters");
  if (byteLength(value) > LIMITS.maxCredentialValueBytes) {
    throw new VaultError(`credential value exceeds the ${LIMITS.maxCredentialValueBytes}-byte limit`);
  }
  const rawID = s(args.id).trim();
  if (rawID.length > 240) throw new VaultError("credential id is too long");
  const requested = credentialVisibility(args.visibility);
  const defaultVisibility = caller.access.owner ? "shared" : "personal";
  const personalNamespace = `${workspace}\0${identity.ownerID}`;
  const scoped = await scopedID((requested ?? defaultVisibility) === "personal" ? personalNamespace : workspace, rawID);
  let existing = rawID ? c.one<CredentialItem>(
    `select id, name, project_id, created_by, visibility from skill_credentials
     where owner_id = ? and id in (?, ?) order by id = ? desc limit 1`,
    workspace, rawID, scoped, rawID,
  ) : null;
  // Treat another member's personal ID like any absent canonical ID.
  if ((existing?.visibility === "personal" && !canSeePersonalCredential(caller, existing)) ||
      (!existing && /^[a-f0-9]{12}_/.test(rawID))) throw new VaultError("credential not found", 404);
  if (existing && !canManageCredential(caller, existing)) throw deny(SHARED_CREDENTIAL_DENIED);

  const visibility = requested ?? existing?.visibility ?? defaultVisibility;
  if (existing?.visibility === "shared" && visibility === "personal") {
    throw new VaultError("shared credentials cannot be converted to personal credentials");
  }
  const creator = existing ? existing.created_by : caller.key ? caller.key.createdBy : identity.ownerID;
  if (visibility === "personal" && !creator) throw deny("personal credentials require a verified creator");

  const nameKey = name.toLowerCase();
  const sameName = c.one<CredentialItem>(
    `select id, name, project_id, created_by, visibility from skill_credentials
     where owner_id = ? and visibility = ? and name_key = ? and (visibility = 'shared' or created_by = ?)`,
    workspace, visibility, nameKey, creator,
  );
  if (sameName && !canManageCredential(caller, sameName)) throw deny(SHARED_CREDENTIAL_DENIED);
  if (sameName && (args.create_only === true || (existing && sameName.id !== existing.id))) {
    throw new VaultError("a credential with this name already exists", 409);
  }
  if (existing && args.create_only === true) throw new VaultError("a credential with this id already exists", 409);
  existing ??= sameName;

  let projectID = existing?.project_id || caller.projects.defaultID;
  const project = projectArg(args);
  if (project) {
    const target = findProject(c, workspace, project);
    if (visibility === "personal" && target.id !== caller.projects.defaultID) {
      throw new VaultError("personal credentials belong to the default project");
    }
    if (existing?.visibility === "shared" && target.id !== existing.project_id && !caller.access.owner) throw deny(MOVE_OWNER_ONLY);
    if (target.personal && !caller.access.owner) throw deny(PERSONAL_DENIED);
    projectID = target.id;
  }
  const promoting = existing?.visibility === "personal" && visibility === "shared";
  if (visibility === "shared" && (!existing || promoting) && !canCreateSharedCredential(caller, projectID)) {
    throw deny(SHARED_CREDENTIAL_DENIED);
  }
  if (!existing || promoting) {
    const count = Number(c.one<{ n: number }>(
      `select count(*) as n from skill_credentials where owner_id = ? and visibility = ?
       and (visibility = 'shared' or created_by = ?)`, workspace, visibility, creator,
    )?.n ?? 0);
    if (count >= LIMITS.maxWorkspaceCredentials) throw new VaultError(`${visibility} credential limit reached (${LIMITS.maxWorkspaceCredentials})`);
  }
  const id = existing?.id ?? (scoped || await scopedID(visibility === "personal" ? personalNamespace : workspace, randomID()));
  const stored = await encryptSecret(c.keys(), workspace, id, value);
  const now = nowISO();
  // The Durable Object serializes selector checks, encryption, and the write.
  return c.tx(() => {
    if (!existing && c.one("select 1 from skill_credentials where id = ?", id)) {
      throw new VaultError("credential id is unavailable", 409);
    }
    const row = existing ? c.one<{ created_at: string }>(
      `update skill_credentials set name = ?, name_key = ?, summary = ?, secret_value = ?, updated_at = ?, project_id = ?, visibility = ?
       where owner_id = ? and id = ? returning created_at`,
      name, nameKey, summary, stored, now, projectID, visibility, workspace, id,
    ) : c.one<{ created_at: string }>(
      `insert into skill_credentials (id, owner_id, name, name_key, summary, secret_value, created_at, updated_at, project_id, created_by, visibility)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) returning created_at`,
      id, workspace, name, nameKey, summary, stored, now, now, projectID, creator, visibility,
    );
    if (!row) throw new VaultError("credential id is unavailable", 409);
    if (promoting) c.run("delete from skill_access_role_grants where workspace_owner_id = ? and kind = 'credential' and target_id = ?", workspace, id);
    c.audit({ action: promoting ? "credential.promote" : "credential.save", targetType: "credential", targetID: id, targetName: name });
    return { id, name, summary, created_at: row.created_at, updated_at: now, project_id: projectID, visibility };
  });
}

function deleteCredential(c: Ctx, caller: Caller, rawID: unknown) {
  const { workspace } = caller;
  const id = s(rawID).trim();
  if (!id) throw new VaultError("credential id is required");
  return c.tx(() => {
    const row = c.one<CredentialItem>(
      "select id, name, project_id, created_by, visibility from skill_credentials where owner_id = ? and id = ?", workspace, id,
    );
    if (!row || (row.visibility === "personal" && !canSeePersonalCredential(caller, row))) return deleted(false);
    if (!canManageCredential(caller, row)) throw deny(SHARED_CREDENTIAL_DENIED);
    c.run("delete from skill_credentials where owner_id = ? and id = ?", workspace, id);
    c.run("delete from skill_access_role_grants where workspace_owner_id = ? and kind = 'credential' and target_id = ?", workspace, id);
    c.audit({ action: "credential.delete", targetType: "credential", targetID: id, targetName: row.name });
    return deleted(true);
  });
}

// Credential reads are audited whether they succeed or fail.
async function auditedRead<T extends { id: string; name: string }>(c: Ctx, args: Args, read: () => Promise<T>): Promise<T> {
  // A client hint is untrusted metadata. Never persist argv or free-form labels.
  const client = args.apiKey && ["cli:exec", "cli:exec:codex", "cli:exec:claude"].includes(s(args.client))
    ? s(args.client) : "";
  try {
    const credential = await read();
    c.audit({ action: "credential.read", client, targetType: "credential", targetID: credential.id, targetName: credential.name });
    if (client) {
      // The Durable Object serializes handlers. No await between insert and id.
      const audit_id = c.one<{ id: number }>("select last_insert_rowid() as id")?.id;
      return { ...credential, audit_id };
    }
    return credential;
  } catch (error) {
    const status = error instanceof VaultError ? error.status : 500;
    // Resolve a by-name request to the credential's ID (and canonical name)
    // in the caller's workspace so the access log can be filtered by secret.
    const id = s(args.id).trim();
    const name = s(args.name).trim().toLowerCase();
    // Only canonical metadata belongs in the log. A mistyped selector could
    // itself be a secret. Never attribute a failure to another user's private item.
    const row = c.actor?.workspace && (id || name) ? c.one<{ id: string; name: string }>(
      `select id, name from skill_credentials where owner_id = ?
         and ((? <> '' and id = ?) or (? = '' and name_key = ?))
         and (visibility = 'shared' or created_by = ?)
         and (? = '' or visibility = ?) order by visibility desc limit 1`,
      c.actor.workspace, id, id, id, name, c.actor.id, s(args.visibility), s(args.visibility),
    ) : null;
    c.audit({
      action: "credential.read", client, outcome: status === 401 || status === 403 ? "denied" : "error", targetType: "credential",
      targetID: row?.id, targetName: row?.name,
      detail: status === 404 ? "credential not found" : status === 403 || status === 401 ? "access denied" : "credential read failed",
    });
    throw error;
  }
}

// ---------------------------------------------------------------------------
// API keys

function listAPIKeys(c: Ctx, workspace: string): Row[] {
  return c.all(
    "select id, name, prefix, created_at, revoked_at, expires_at, scopes, created_by from skill_api_keys where owner_id = ? order by created_at desc",
    workspace,
  );
}

async function visibleAPIKeys(c: Ctx, token: unknown) {
  const identity = await verifySessionIdentity(c, token);
  const role = identityRole(c, identity);
  return listAPIKeys(c, identity.workspaceID)
    .filter((key) => key.created_by === identity.ownerID || roleAllows(role, SCOPES.keysRead, ""))
    .map((key) => apiKeyRecord(key, key.created_by === identity.ownerID || roleAllows(role, SCOPES.keysRevoke, "")));
}

async function createAPIKey(c: Ctx, workspace: string, createdBy: string, args: Args) {
  const name = s(args.name).trim() || "Agent key";
  if (byteLength(name) > LIMITS.maxNameLength) throw new VaultError(`api key name must be at most ${LIMITS.maxNameLength} characters`);
  if (hasControl(name)) throw new VaultError("api key name contains control characters");
  const now = nowISO();
  const active = Number(c.one<{ n: number }>(
    "select count(*) as n from skill_api_keys where owner_id = ? and revoked_at is null and (expires_at is null or expires_at > ?)",
    workspace, now,
  )?.n ?? 0);
  if (active >= LIMITS.maxWorkspaceKeys) throw new VaultError(`active api key limit reached (${LIMITS.maxWorkspaceKeys})`);
  let scopes = normalizeScopes(args.scopes, createdBy === workspace);
  if (!scopes.length) scopes = [SCOPES.skillsRead];
  let expiresAt: string | null = null;
  if (args.never_expires !== true) {
    const days = Math.trunc(Number(args.expires_in_days ?? 0) || 0);
    if (days < 0 || days > LIMITS.maxKeyDays) throw new VaultError(`api keys may expire at most ${LIMITS.maxKeyDays} days from creation`);
    expiresAt = addMs(now, days > 0 ? days * DAY_MS : LIMITS.defaultKeyTTLms);
  }
  const id = randomID();
  const apiKey = randomToken("skv_");
  const prefix = apiKey.slice(0, 14);
  c.run(
    "insert into skill_api_keys (id, owner_id, created_by, name, key_hash, prefix, scopes, created_at, expires_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    id, workspace, createdBy, name, await hashToken(apiKey), prefix, scopes.join(","), now, expiresAt,
  );
  c.audit({ action: "api_key.create", targetType: "api_key", targetID: id, targetName: name, detail: scopes.join(",") });
  const record = apiKeyRecord({ id, name, prefix, created_at: now, expires_at: expiresAt, scopes: scopes.join(","), created_by: createdBy, revoked_at: null });
  return { record, apiKey };
}

function revokeAPIKey(c: Ctx, workspace: string, rawID: unknown) {
  const id = s(rawID).trim();
  if (!id) throw new VaultError("api key id is required");
  if (id.length > 240) throw new VaultError("api key id is too long");
  const result = deleted(c.run("update skill_api_keys set revoked_at = ? where owner_id = ? and id = ? and revoked_at is null", nowISO(), workspace, id) > 0);
  if (result.deleted) c.audit({ action: "api_key.revoke", targetType: "api_key", targetID: id });
  return result;
}

// ---------------------------------------------------------------------------
// Auth

type GoogleInfo = { sub: string; email: string; email_verified: string; name?: string; aud: string; hd?: string };

async function verifyGoogleIDToken(c: Ctx, args: Args): Promise<GoogleInfo> {
  const idToken = s(args.idToken);
  if (idToken.length > 16 << 10) throw new VaultError("google id token is too large");
  if (!idToken.trim()) throw new VaultError("google id token is required");
  const clientID = (c.env.SKILLS_GOOGLE_CLIENT_ID ?? "").trim() || DEFAULT_GOOGLE_CLIENT_ID;
  let response: Response;
  try {
    response = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken.trim())}`, {
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    throw new VaultError(`verify google token: ${error instanceof Error ? error.message : "request failed"}`, 502);
  }
  if (!response.ok) throw unauthorized("google token verification failed");
  const text = await response.text();
  if (text.length > 64 << 10) throw unauthorized("google token verification failed");
  const info = JSON.parse(text) as Partial<GoogleInfo>;
  if (info.aud !== clientID) throw unauthorized("google token audience mismatch");
  if (!s(info.sub).trim() || !s(info.email).trim()) throw unauthorized("google token missing identity");
  if (s(info.email_verified).toLowerCase() !== "true") throw unauthorized("google email is not verified");
  return info as GoogleInfo;
}

async function login(c: Ctx, _args: Args, prepared: unknown) {
  const info = prepared as GoogleInfo;
  const email = info.email.trim().toLowerCase();
  const name = s(info.name).trim() || email;
  const ownerID = `google:${info.sub.trim()}`;
  const allowed = identityAllowed(c.env, email, s(info.hd));
  let workspaceID = "";
  let pendingOnly = false;
  if (allowed) {
    workspaceID = ownerID;
  } else {
    const member = c.one<{ workspace_owner_id: string }>(
      "select workspace_owner_id from skill_workspace_members where email = ? order by created_at desc limit 1", email,
    );
    if (member?.workspace_owner_id?.trim() && member.workspace_owner_id !== ownerID) {
      workspaceID = member.workspace_owner_id;
    } else {
      const invitation = c.one<{ workspace_owner_id: string }>(
        `select workspace_owner_id from skill_workspace_invitations
         where lower(email) = ? and accepted_at is null and rejected_at is null order by created_at desc limit 1`, email,
      );
      if (invitation?.workspace_owner_id?.trim()) {
        workspaceID = invitation.workspace_owner_id;
        pendingOnly = true;
      }
    }
  }
  if (!workspaceID) {
    c.actor = null;
    c.audit({ action: "auth.login", outcome: "denied", targetType: "user", targetName: email, detail: "google account is not allowed" });
    throw deny("google account is not allowed for this vault");
  }
  const now = nowISO();
  const token = randomToken("skv_sess_");
  const expires = addMs(now, LIMITS.sessionTTLms);
  const tokenHash = await hashToken(token);
  c.tx(() => {
    c.run(
      `insert into skill_users (owner_id, email, name, can_own, created_at, updated_at) values (?, ?, ?, ?, ?, ?)
       on conflict (owner_id) do update set email = excluded.email, name = excluded.name, can_own = excluded.can_own, updated_at = excluded.updated_at`,
      ownerID, email, name, allowed ? 1 : 0, now, now,
    );
    c.run("delete from skill_sessions where expires_at < ?", addMs(now, -7 * DAY_MS));
    c.run(
      "insert into skill_sessions (id, owner_id, workspace_id, token_hash, pending_only, created_at, expires_at) values (?, ?, ?, ?, ?, ?, ?)",
      randomID(), ownerID, workspaceID, tokenHash, pendingOnly ? 1 : 0, now, expires,
    );
  });
  c.actor = { id: ownerID, workspace: workspaceID, via: "session" };
  c.audit({ action: "auth.login", targetType: "user", targetID: ownerID, targetName: email, detail: pendingOnly ? "pending invitation" : "" });
  return { sessionToken: token, expires_at: expires, email, name, is_owner: ownerID === workspaceID && !pendingOnly, pending_only: pendingOnly };
}

function lookupUser(c: Ctx, ownerID: string): { email: string; name: string } | null {
  return c.one<{ email: string; name: string }>("select email, name from skill_users where owner_id = ?", ownerID);
}

function workspacesFor(c: Ctx, identity: Identity, email: string) {
  const rows = c.all<{ workspace_id: string; workspace_email: string; is_owner: number }>(
    `select workspace_id, workspace_email, max(is_owner) as is_owner from (
       select u.owner_id as workspace_id, u.email as workspace_email, 1 as is_owner from skill_users u where u.owner_id = ? and u.can_own = 1
       union all
       select m.workspace_owner_id, coalesce(o.email, ''), 0 from skill_workspace_members m
       left join skill_users o on o.owner_id = m.workspace_owner_id where lower(m.email) = lower(?)
     ) group by workspace_id, workspace_email order by is_owner desc, lower(workspace_email)`,
    identity.ownerID, email,
  );
  return rows.map((row) => ({ id: row.workspace_id, email: row.workspace_email, is_owner: !!row.is_owner, active: row.workspace_id === identity.workspaceID }));
}

function requireOwner(identity: Identity, message: string) {
  if (!isOwner(identity)) throw deny(message);
}

// Owner-only role and team mutations accept either an owner browser session or
// a full-access owner API key (all scopes, never a narrow CI/read-only key).
async function requireOwnerAccess(c: Ctx, args: Args, message: string): Promise<Caller> {
  const caller = await callerAny(c, args);
  requireOwner(caller.identity, message);
  if (caller.key && !ALL_SCOPES.every((scope) => scope === SCOPES.credentialsManageShared || caller.role.scopes.includes(scope))) {
    throw deny("managing roles and team via API key requires a full-access owner key");
  }
  return caller;
}

// ---------------------------------------------------------------------------
// Access roles

function accessState(c: Ctx, identity: Identity, effectiveRole?: AccessRole, includeAdmin = isOwner(identity)) {
  const role = effectiveRole ?? identityRole(c, identity);
  const state = { role, roles: [] as AccessRole[], assignments: {} as Record<string, string> };
  if (!includeAdmin) return state;
  state.roles.push(fullAccess());
  const grants = new Map<string, Array<{ kind: string; target_id: string }>>();
  for (const grant of c.all<{ role_id: string; kind: string; target_id: string }>(
    "select role_id, kind, target_id from skill_access_role_grants where workspace_owner_id = ?", identity.workspaceID,
  )) {
    if (!grants.has(grant.role_id)) grants.set(grant.role_id, []);
    grants.get(grant.role_id)!.push(grant);
  }
  for (const row of c.all<{ id: string; policy: string }>("select id, policy from skill_access_roles where workspace_owner_id = ? order by name", identity.workspaceID)) {
    state.roles.push(parseRole(row.policy, grants.get(row.id) ?? []));
  }
  const assignments = c.all<{ id: string; role_id: string }>(
    `select id, role_id from skill_workspace_members where workspace_owner_id = ?
     union all select id, role_id from skill_workspace_invitations where workspace_owner_id = ? and accepted_at is null and rejected_at is null`,
    identity.workspaceID, identity.workspaceID,
  );
  for (const row of assignments) state.assignments[row.id] = row.role_id || "full";
  return state;
}

// The member snapshot: only items the caller's role reaches, never Personal.
async function accessVault(c: Ctx, args: Args) {
  const caller = await callerRole(c, args.sessionToken, false);
  const { workspace, access } = caller;
  const skills: SkillSyncRow[] = [];
  for (const row of c.all(`select *, ${OPEN_FEEDBACK} from skills where owner_id = ?`, workspace)) {
    if (!allows(access, SCOPES.skillsRead, { id: s(row.id), project_id: s(row.project_id) })) continue;
    skills.push(skillSyncRow({ ...row, content: await c.skillContent(row) }));
  }
  const credentials = c.all<Row & CredentialItem>(`select ${CREDENTIAL_META} from skill_credentials where owner_id = ?`, workspace)
    .filter((row) => canReadCredential(caller, row))
    .map((row) => ({ ...credentialSyncRow(row), can_manage: canManageCredential(caller, row) }));
  return { skills, credentials, keys: await visibleAPIKeys(c, args.sessionToken) };
}

function skillSyncRow(row: Row): SkillSyncRow {
  return {
    id: s(row.id), owner_id: s(row.owner_id), name: s(row.name), summary: s(row.summary), content: s(row.content),
    created_at: s(row.created_at), updated_at: s(row.updated_at), approved_at: row.approved_at == null ? null : s(row.approved_at), approved_by: s(row.approved_by),
    project_id: s(row.project_id), word_count: Number(row.word_count ?? 0), open_feedback: Number(row.open_feedback ?? 0),
  };
}

function credentialSyncRow(row: Row): CredentialSyncRow {
  return { ...credentialMeta(row), owner_id: s(row.owner_id) };
}

// ---------------------------------------------------------------------------
// Owner collections. Same row shapes as the Gonvex sync collections; the UI
// polls them.

async function verifyWorkspaceSync(c: Ctx, args: Args): Promise<Identity> {
  const identity = await verifySessionIdentity(c, args.sessionToken);
  if (identity.pendingOnly) throw deny(PENDING_ERROR);
  if (!isOwner(identity)) throw deny("members must use permission-filtered queries");
  if (s(args.ownerId).trim() !== identity.workspaceID) throw deny("ownerId does not match the active workspace");
  return identity;
}

// ---------------------------------------------------------------------------
// Projects, moves and feedback

// Counts are computed from the item tables on every call and only include
// items the caller may read.
function listProjects(c: Ctx, caller: Caller): Project[] {
  const { workspace, access } = caller;
  const projects = c.all<{ id: string; name: string; personal: number }>(
    "select id, name, personal from skill_projects where workspace_owner_id = ? order by personal, name_key", workspace,
  );
  const counts = new Map<string, { skills: number; credentials: number }>(projects.map((project) => [project.id, { skills: 0, credentials: 0 }]));
  const visible = new Set<string>();
  const tally = (item: Item, field: "skills" | "credentials") => {
    visible.add(item.project_id);
    const count = counts.get(item.project_id);
    if (count) count[field]++;
  };
  for (const item of c.all<Item>("select id, project_id from skills where owner_id = ?", workspace)) {
    if (allows(access, SCOPES.skillsRead, item)) tally(item, "skills");
  }
  for (const item of c.all<CredentialItem>("select id, project_id, created_by, visibility from skill_credentials where owner_id = ? and visibility = 'shared'", workspace)) {
    if (canReadCredential(caller, item)) tally(item, "credentials");
  }
  const { role } = access;
  const wholeWorkspace = (role.all_skills && role.scopes.includes(SCOPES.skillsRead)) || (role.all_credentials && role.scopes.includes(SCOPES.credentialsRead));
  return projects
    .filter((project) => (project.personal
      ? access.owner
      : access.owner || wholeWorkspace || visible.has(project.id) || (role.project_ids ?? []).includes(project.id)))
    .map((project) => ({
      id: project.id, name: project.name, personal: !!project.personal,
      skill_count: counts.get(project.id)?.skills ?? 0, credential_count: counts.get(project.id)?.credentials ?? 0,
    }));
}

async function moveItem(c: Ctx, args: Args, kind: "skill" | "credential") {
  const caller = await callerAny(c, args);
  const scope = kind === "skill" ? SCOPES.skillsWrite : SCOPES.credentialsWrite;
  if (!caller.access.owner || !caller.role.scopes.includes(scope)) throw deny(MOVE_OWNER_ONLY);
  const workspace = caller.workspace;
  const table = kind === "skill" ? "skills" : "skill_credentials";
  const selector = s(args.id).trim();
  if (!selector) throw new VaultError(`${kind} id is required`);
  const scoped = await scopedID(workspace, selector);
  const item = c.one(
    `select * from ${table} where owner_id = ? and (id = ? or id = ? or (name_key = ?${kind === "credential" ? " and visibility = 'shared'" : ""}))
      order by case when id = ? then 0 when id = ? then 1 else 2 end, updated_at desc limit 1`,
    workspace, selector, scoped, selector.toLowerCase(), selector, scoped,
  );
  if (!item) throw new VaultError(`${kind} not found`, 404);
  if (kind === "credential" && item.visibility === "personal") throw new VaultError("promote a personal credential to move it into a shared project");
  const target = findProject(c, workspace, args.project_id ?? args.project);
  if (kind === "skill" && !target.personal) {
    checkBannedTerms(c, workspace, gatedText({ name: s(item.name), summary: s(item.summary), content: await c.skillContent(item) }));
  }
  c.tx(() => {
    c.run(`update ${table} set project_id = ? where owner_id = ? and id = ?`, target.id, workspace, s(item.id));
    // Personal items are never grantable, so grants on a moved item lapse.
    if (target.personal) {
      c.run("delete from skill_access_role_grants where workspace_owner_id = ? and kind = ? and target_id = ?", workspace, kind, s(item.id));
    }
  });
  c.audit({ action: `${kind}.move`, targetType: kind, targetID: s(item.id), targetName: s(item.name), detail: `to ${target.name}` });
  if (kind === "skill") {
    const row = c.one(`select id, name, summary, created_at, updated_at, approved_at, project_id, word_count, ${OPEN_FEEDBACK} from skills where owner_id = ? and id = ?`, workspace, s(item.id));
    return skillMeta(row!);
  }
  return credentialMeta(c.one(`select ${CREDENTIAL_META} from skill_credentials where owner_id = ? and id = ?`, workspace, s(item.id))!);
}

// Newlines and tabs are fine in a report; other control characters are not.
const FEEDBACK_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

type FeedbackRecord = Feedback & { project_id: string };

function feedbackRows(c: Ctx, workspace: string, where: string, bindings: unknown[]): FeedbackRecord[] {
  return c.all<FeedbackRecord>(
    `select f.id, f.skill_id, coalesce(sk.name, '') as skill_name, f.kind, f.body, f.status, f.author, f.skill_revision,
            f.created_at, f.resolved_at, f.resolved_by, f.note, coalesce(sk.project_id, '') as project_id
     from skill_feedback f join skills sk on sk.owner_id = f.workspace_owner_id and sk.id = f.skill_id
     where f.workspace_owner_id = ? and ${where} order by f.created_at desc, f.id limit 500`,
    workspace, ...bindings,
  );
}

// Resolve a skill by id, workspace-scoped id or name for a caller holding
// scope on it. Hidden and missing skills look the same.
function findSkillFor(c: Ctx, caller: Caller, scope: string, raw: unknown): { id: string; name: string; updated_at: string } {
  const selector = s(raw).trim();
  if (!selector) throw new VaultError("skill name or id is required");
  const rows = c.all<{ id: string; name: string; updated_at: string; project_id: string }>(
    "select id, name, updated_at, project_id from skills where owner_id = ? and (id = ? or name_key = ? or substr(id, 14) = ?) order by updated_at desc",
    caller.workspace, selector, selector.toLowerCase(), selector,
  );
  const visible = rows.filter((row) => allows(caller.access, SCOPES.skillsRead, row));
  if (!visible.length) throw new VaultError("skill not found", 404);
  const skill = visible[0];
  if (!allows(caller.access, scope, skill)) throw deny("your role does not allow access to this item");
  return skill;
}

// ---------------------------------------------------------------------------
// Registry

export const FUNCTIONS: Record<string, FunctionDef> = {
  "auth.login": { kind: "mutation", prepare: (c, args) => verifyGoogleIDToken(c, args).catch((error) => {
    c.audit({ action: "auth.login", outcome: "denied", detail: error instanceof Error ? error.message : "" });
    throw error;
  }), handler: login },

  "auth.logout": { kind: "mutation", handler: async (c, args) => {
    const token = s(args.sessionToken);
    const result = deleted(c.run("update skill_sessions set revoked_at = ? where token_hash = ? and revoked_at is null", nowISO(), await hashToken(token)) > 0);
    if (result.deleted) {
      const owner = c.one<{ owner_id: string; workspace_id: string }>("select owner_id, workspace_id from skill_sessions where token_hash = ?", await hashToken(token));
      if (owner) c.actor = { id: owner.owner_id, workspace: owner.workspace_id || owner.owner_id, via: "session" };
      c.audit({ action: "auth.logout" });
    }
    return result;
  } },

  "auth.me": { kind: "query", handler: async (c, args) => {
    const identity = await verifySessionIdentity(c, args.sessionToken);
    const owner = isOwner(identity);
    const user = lookupUser(c, identity.ownerID);
    return {
      email: user?.email ?? "", name: user?.name ?? "", is_owner: owner, workspace_id: identity.workspaceID,
      workspace_email: owner ? "" : lookupUser(c, identity.workspaceID)?.email ?? "", pending_only: identity.pendingOnly,
    };
  } },

  "auth.workspaces": { kind: "query", handler: async (c, args) => {
    const identity = await verifySessionIdentity(c, args.sessionToken);
    const user = lookupUser(c, identity.ownerID);
    if (!user) throw new VaultError("user not found", 404);
    return workspacesFor(c, identity, user.email);
  } },

  "auth.switchWorkspace": { kind: "mutation", handler: async (c, args) => {
    const identity = await verifySessionIdentity(c, args.sessionToken);
    const target = s(args.workspace_id).trim();
    if (!target || target.length > 240) throw new VaultError("valid workspace id is required");
    const user = lookupUser(c, identity.ownerID);
    if (!user) throw new VaultError("user not found", 404);
    const workspace = workspacesFor(c, identity, user.email).find((item) => item.id === target);
    if (!workspace) throw deny("workspace access is not active");
    c.run("update skill_sessions set workspace_id = ?, pending_only = 0 where token_hash = ? and owner_id = ? and revoked_at is null",
      target, await hashToken(s(args.sessionToken).trim()), identity.ownerID);
    c.audit({ action: "auth.switchWorkspace", targetType: "workspace", targetID: target });
    return { ...workspace, active: true };
  } },

  "team.list": { kind: "query", handler: async (c, args) => {
    const caller = await callerAny(c, args);
    const identity = caller.identity;
    if (identity.pendingOnly) throw deny(PENDING_ERROR);
    if (caller.key && !caller.role.scopes.includes(SCOPES.keysRead)) throw deny("your role does not allow this action");
    return c.all(
      `select id, email, created_at, status from (
         select id, email, created_at, 'active' as status from skill_workspace_members where workspace_owner_id = ?
         union all
         select id, email, created_at, 'pending' as status from skill_workspace_invitations
         where workspace_owner_id = ? and accepted_at is null and rejected_at is null and ? = 1
       ) order by created_at desc`,
      identity.workspaceID, identity.workspaceID, isOwner(identity) ? 1 : 0,
    );
  } },

  "team.invite": { kind: "mutation", handler: async (c, args) => {
    const { identity } = await requireOwnerAccess(c, args, "only the workspace owner can invite members");
    const roleID = s(args.role_id);
    if (!roleID) throw new VaultError("choose a role for this invitation");
    readRole(c, identity.workspaceID, roleID);
    const email = s(args.email).trim().toLowerCase();
    if (email.length > 320 || !email.includes("@") || hasSpace(email) || hasControl(email) || email.includes(",")) {
      throw new VaultError("a valid google email is required");
    }
    const owner = lookupUser(c, identity.ownerID);
    if (!owner) throw new VaultError("user not found", 404);
    if (owner.email.toLowerCase() === email) throw new VaultError("the workspace owner cannot invite their own account");
    const count = Number(c.one<{ n: number }>(
      `select (select count(*) from skill_workspace_members where workspace_owner_id = ?)
            + (select count(*) from skill_workspace_invitations where workspace_owner_id = ? and accepted_at is null and rejected_at is null) as n`,
      identity.workspaceID, identity.workspaceID,
    )?.n ?? 0);
    if (count >= LIMITS.maxWorkspaceMembers) throw new VaultError(`workspace member limit reached (${LIMITS.maxWorkspaceMembers})`);
    const now = nowISO();
    const row = c.one<{ id: string }>(
      `insert into skill_workspace_invitations (id, workspace_owner_id, email, invited_by, created_at, role_id) values (?, ?, ?, ?, ?, ?)
       on conflict (workspace_owner_id, email) where accepted_at is null and rejected_at is null
       do update set invited_by = excluded.invited_by, created_at = excluded.created_at, role_id = excluded.role_id
       returning id`,
      randomID(), identity.workspaceID, email, identity.ownerID, now, roleID,
    );
    c.audit({ action: "team.invite", targetType: "invitation", targetID: row?.id ?? "", targetName: email, detail: `role ${roleID}` });
    return { id: row?.id ?? "", email, created_at: now, status: "pending" };
  } },

  "team.remove": { kind: "mutation", handler: async (c, args) => {
    const { identity } = await requireOwnerAccess(c, args, "only the workspace owner can remove members");
    const id = s(args.id).trim();
    if (!id) throw new VaultError("member id is required");
    const person = c.one<{ email: string; status: string }>(
      `select email, status from (
         select email, 'active' as status from skill_workspace_members where workspace_owner_id = ? and id = ?
         union all
         select email, 'pending' as status from skill_workspace_invitations where workspace_owner_id = ? and id = ? and accepted_at is null and rejected_at is null
       ) limit 1`,
      identity.workspaceID, id, identity.workspaceID, id,
    );
    if (!person) return deleted(false);
    const now = nowISO();
    const email = person.email.toLowerCase();
    c.tx(() => {
      if (person.status === "pending") {
        c.run("delete from skill_workspace_invitations where workspace_owner_id = ? and id = ? and accepted_at is null and rejected_at is null", identity.workspaceID, id);
        c.run(
          `update skill_sessions set revoked_at = ? where revoked_at is null and pending_only = 1 and workspace_id = ?
           and owner_id in (select owner_id from skill_users where lower(email) = ?)`,
          now, identity.workspaceID, email,
        );
        return;
      }
      c.run("delete from skill_workspace_members where workspace_owner_id = ? and id = ?", identity.workspaceID, id);
      // Removal takes effect immediately: sessions in this workspace and every
      // API key the member created are revoked in the same transaction.
      c.run(
        `update skill_sessions set revoked_at = ? where revoked_at is null and workspace_id = ?
         and owner_id in (select owner_id from skill_users where lower(email) = ?) and owner_id <> ?`,
        now, identity.workspaceID, email, identity.workspaceID,
      );
      c.run(
        `update skill_api_keys set revoked_at = ? where owner_id = ? and revoked_at is null
         and created_by in (select owner_id from skill_users where lower(email) = ?)`,
        now, identity.workspaceID, email,
      );
    });
    c.audit({ action: person.status === "pending" ? "team.cancelInvite" : "team.remove", targetType: "member", targetID: id, targetName: email });
    return deleted(true);
  } },

  "team.invitations.list": { kind: "query", handler: async (c, args) => {
    const identity = await verifySessionIdentity(c, args.sessionToken);
    const user = lookupUser(c, identity.ownerID);
    if (!user) throw new VaultError("user not found", 404);
    return c.all(
      `select i.id, i.workspace_owner_id as workspace_id, coalesce(u.email, '') as workspace_email, i.email, i.created_at
       from skill_workspace_invitations i left join skill_users u on u.owner_id = i.workspace_owner_id
       where lower(i.email) = lower(?) and i.accepted_at is null and i.rejected_at is null order by i.created_at desc`,
      user.email,
    );
  } },

  "team.invitations.accept": { kind: "mutation", handler: async (c, args) => {
    const identity = await verifySessionIdentity(c, args.sessionToken);
    const user = lookupUser(c, identity.ownerID);
    if (!user) throw new VaultError("user not found", 404);
    const invitation = c.one<{ id: string; workspace_owner_id: string; email: string }>(
      `select id, workspace_owner_id, email from skill_workspace_invitations
       where id = ? and lower(email) = lower(?) and accepted_at is null and rejected_at is null limit 1`,
      s(args.id).trim(), user.email,
    );
    if (!invitation) throw new VaultError("pending invitation not found", 404);
    if (c.one("select 1 as ok from skill_workspace_members where lower(email) = lower(?) and workspace_owner_id <> ? limit 1", user.email, invitation.workspace_owner_id)) {
      throw new VaultError("this account already belongs to another shared workspace; leave it before accepting a different invitation");
    }
    const memberID = randomID();
    const now = nowISO();
    const tokenHash = await hashToken(s(args.sessionToken).trim());
    c.tx(() => {
      c.run(
        `insert into skill_workspace_members (id, workspace_owner_id, email, invited_by, created_at, role_id)
         select ?, workspace_owner_id, email, invited_by, ?, role_id from skill_workspace_invitations where id = ?
         on conflict (workspace_owner_id, email) do nothing`,
        memberID, now, invitation.id,
      );
      c.run("update skill_workspace_invitations set accepted_at = ? where id = ?", now, invitation.id);
      c.run("update skill_sessions set workspace_id = ?, pending_only = 0 where token_hash = ? and owner_id = ? and revoked_at is null",
        invitation.workspace_owner_id, tokenHash, identity.ownerID);
    });
    c.actor = { id: identity.ownerID, workspace: invitation.workspace_owner_id, via: "session" };
    c.audit({ action: "team.acceptInvitation", targetType: "invitation", targetID: invitation.id, targetName: invitation.email });
    return { id: memberID, email: invitation.email, created_at: now, status: "active" };
  } },

  "team.invitations.reject": { kind: "mutation", handler: async (c, args) => {
    const identity = await verifySessionIdentity(c, args.sessionToken);
    const user = lookupUser(c, identity.ownerID);
    if (!user) throw new VaultError("user not found", 404);
    const now = nowISO();
    const count = c.run(
      "update skill_workspace_invitations set rejected_at = ? where id = ? and lower(email) = lower(?) and accepted_at is null and rejected_at is null",
      now, s(args.id).trim(), user.email,
    );
    if (identity.pendingOnly) {
      c.run("update skill_sessions set revoked_at = ? where token_hash = ?", now, await hashToken(s(args.sessionToken).trim()));
    }
    if (count) c.audit({ action: "team.rejectInvitation", targetType: "invitation", targetID: s(args.id).trim() });
    return deleted(count > 0);
  } },

  "skills.list": { kind: "query", handler: async (c, args) => {
    const workspace = await verifySession(c, args.sessionToken);
    const { access } = await callerRole(c, args.sessionToken, false);
    return filterAccess(listSkills(c, workspace, false), access, SCOPES.skillsRead);
  } },

  "skills.get": { kind: "query", handler: async (c, args) => {
    await requireAccess(c, args.sessionToken, false, SCOPES.skillsRead, args.id, args.name);
    return getSkill(c, await verifySession(c, args.sessionToken), args.id, args.name, false);
  } },

  "skills.save": { kind: "mutation", handler: async (c, args) => {
    const caller = await requireAccess(c, args.sessionToken, false, SCOPES.skillsWrite, args.id, args.name, projectArg(args));
    const identity = caller.identity;
    if (identity.pendingOnly) throw deny(PENDING_ERROR);
    const skill = await writeWorkspaceSkill(c, caller, identity.ownerID, isOwner(identity), true, args);
    c.audit({ action: skill.approved ? "skill.publish" : "skill.propose", targetType: "skill", targetID: skill.id, targetName: skill.name });
    return skill;
  } },

  "skills.approve": { kind: "mutation", handler: async (c, args) => {
    const identity = await verifySessionIdentity(c, args.sessionToken);
    requireOwner(identity, "only the workspace owner can approve agent-uploaded skills");
    const id = s(args.id).trim();
    if (!id) throw new VaultError("skill id is required");
    if (id.length > 240) throw new VaultError("skill id is too long");
    const pending = c.one("select * from skills where owner_id = ? and id = ?", identity.workspaceID, id);
    if (!pending) throw new VaultError("skill not found", 404);
    const projects = ensureProjects(c, identity.workspaceID);
    publishGate(c, identity.workspaceID, {
      name: s(pending.name), summary: s(pending.summary), content: await c.skillContent(pending), projectID: s(pending.project_id),
    }, projects.personalID);
    const now = nowISO();
    const count = c.run("update skills set approved_at = ?, approved_by = ?, updated_at = ? where owner_id = ? and id = ?",
      now, identity.ownerID, now, identity.workspaceID, id);
    if (!count) throw new VaultError("skill not found", 404);
    const skill = await getSkill(c, identity.workspaceID, id, "", false);
    c.audit({ action: "skill.approve", targetType: "skill", targetID: id, targetName: skill.name });
    return skill;
  } },

  "skills.delete": { kind: "mutation", handler: async (c, args) => {
    await requireAccess(c, args.sessionToken, false, SCOPES.skillsWrite, args.id, "");
    const identity = await verifySessionIdentity(c, args.sessionToken);
    if (!isOwner(identity)) throw deny(OWNER_ONLY_SKILL_CHANGE);
    const result = deleteSkill(c, identity.workspaceID, args.id);
    if (result.deleted) c.audit({ action: "skill.delete", targetType: "skill", targetID: s(args.id).trim() });
    return result;
  } },

  "apiKeys.list": { kind: "query", handler: (c, args) => visibleAPIKeys(c, args.sessionToken) },

  "apiKeys.create": { kind: "mutation", handler: async (c, args) => {
    const identity = await verifySessionIdentity(c, args.sessionToken);
    if (identity.pendingOnly) throw deny(PENDING_ERROR);
    const role = identityRole(c, identity);
    let scopes = normalizeScopes(args.scopes, isOwner(identity));
    if (!scopes.length) scopes = [SCOPES.skillsRead];
    if (scopes.some((scope) => scope !== AUDIT_READ && scope !== SCOPES.credentialsRead && scope !== SCOPES.credentialsWrite && !role.scopes.includes(scope))) {
      throw deny("requested key permissions exceed your role");
    }
    return createAPIKey(c, identity.workspaceID, identity.ownerID, args);
  } },

  "apiKeys.revoke": { kind: "mutation", handler: async (c, args) => {
    const identity = await verifySessionIdentity(c, args.sessionToken);
    const role = identityRole(c, identity);
    const key = c.one<{ created_by: string }>("select created_by from skill_api_keys where owner_id = ? and id = ?", identity.workspaceID, s(args.id));
    if (!key) throw new VaultError("api key not found", 404);
    if (key.created_by !== identity.ownerID && !roleAllows(role, SCOPES.keysRevoke, "")) throw deny("your role does not allow revoking workspace keys");
    return revokeAPIKey(c, identity.workspaceID, args.id);
  } },

  "credentials.list": { kind: "query", handler: async (c, args) =>
    listCredentials(c, await credentialCaller(c, args, false, SCOPES.credentialsRead), args) },

  "credentials.get": { kind: "mutation", handler: (c, args) => auditedRead(c, args, async () => {
    return getCredential(c, await credentialCaller(c, args, false, SCOPES.credentialsRead), args);
  }) },

  "credentials.save": { kind: "mutation", handler: async (c, args) =>
    saveCredential(c, await credentialCaller(c, args, false, SCOPES.credentialsWrite), args) },

  "credentials.delete": { kind: "mutation", handler: async (c, args) =>
    deleteCredential(c, await credentialCaller(c, args, false, SCOPES.credentialsWrite), args.id) },

  "access.snapshot": { kind: "action", handler: async (c, args) => {
    const identity = await verifySessionIdentity(c, args.sessionToken);
    const state = accessState(c, identity);
    const vault = state.roles.length === 0 ? await accessVault(c, args) : null;
    const caller = await callerRole(c, args.sessionToken, false);
    const credential_shared_projects = c.all<{ id: string }>(
      "select id from skill_projects where workspace_owner_id = ? and personal = 0", caller.workspace,
    ).filter((project) => canCreateSharedCredential(caller, project.id)).map((project) => project.id);
    return { state: { ...state, credential_self_service: true, credential_shared_projects }, vault };
  } },

  "access.state": { kind: "query", handler: async (c, args) => {
    const caller = await callerAny(c, args);
    const canListAdmin = caller.access.owner && (!caller.key || caller.role.scopes.includes(SCOPES.keysRead));
    return accessState(c, caller.identity, caller.role, canListAdmin);
  } },

  "access.vault": { kind: "query", handler: (c, args) => accessVault(c, args) },

  "access.saveRole": { kind: "mutation", handler: async (c, args) => {
    const { identity } = await requireOwnerAccess(c, args, "only the workspace owner can manage roles");
    const workspace = identity.workspaceID;
    const input = (args.role ?? {}) as Partial<AccessRole>;
    const list = (value: unknown) => (Array.isArray(value) ? [...new Set(value.map(String))] : []);
    const role: AccessRole = {
      id: s(input.id), name: s(input.name).trim(), description: s(input.description), scopes: [],
      all_skills: !!input.all_skills, skill_ids: list(input.skill_ids),
      all_credentials: !!input.all_credentials, credential_ids: list(input.credential_ids),
      project_ids: list(input.project_ids),
    };
    if (!role.name || role.name.length > 80 || role.description.length > 500 || role.id === "full" || role.id.length > 240) {
      throw new VaultError("enter a role name of up to 80 characters");
    }
    role.scopes = normalizeScopes(input.scopes);
    if (role.scopes.includes(SCOPES.credentialsManageShared) && !role.scopes.includes(SCOPES.credentialsRead)) {
      throw new VaultError("managing shared credentials requires credential read access");
    }
    for (const kind of ["skills", "credentials", "board"]) {
      if (role.scopes.includes(`${kind}:write`) && !role.scopes.includes(`${kind}:read`)) throw new VaultError("editing requires read access");
    }
    if (role.skill_ids.length > LIMITS.maxWorkspaceSkills || role.credential_ids.length > LIMITS.maxWorkspaceCredentials || role.project_ids.length > LIMITS.maxProjects) {
      throw new VaultError("too many selected resources");
    }
    if (role.id) {
      const existing = readRole(c, workspace, role.id);
      // Clients that predate projects send no project_ids; keep the grants.
      if (!Array.isArray(input.project_ids)) role.project_ids = existing.project_ids;
    }
    const { personalID } = ensureProjects(c, workspace);
    for (const [table, ids] of [["skills", role.skill_ids], ["skill_credentials", role.credential_ids]] as const) {
      for (const id of ids) {
        const row = c.one<{ project_id: string }>(
          `select project_id from ${table} where owner_id = ? and id = ?${table === "skill_credentials" ? " and visibility = 'shared'" : ""}`, workspace, id,
        );
        if (!row) throw new VaultError("a selected item no longer exists in this workspace");
        if (row.project_id === personalID) throw new VaultError("items in the Personal project cannot be granted");
      }
    }
    for (const id of role.project_ids) {
      const row = c.one<{ personal: number }>("select personal from skill_projects where workspace_owner_id = ? and id = ?", workspace, id);
      if (!row) throw new VaultError("a selected project no longer exists in this workspace");
      if (row.personal) throw new VaultError("the Personal project cannot be granted");
    }
    if (!role.id) {
      role.id = randomID();
      const count = Number(c.one<{ n: number }>("select count(*) as n from skill_access_roles where workspace_owner_id = ?", workspace)?.n ?? 0);
      if (count >= LIMITS.maxRoles) throw new VaultError("workspace role limit reached");
    }
    // Grants live in skill_access_role_grants; the policy keeps scopes and flags.
    const policy = { id: role.id, name: role.name, description: role.description, scopes: role.scopes, all_skills: role.all_skills, all_credentials: role.all_credentials };
    c.tx(() => {
      c.run(
        `insert into skill_access_roles (id, workspace_owner_id, name, policy) values (?, ?, ?, ?)
         on conflict (id) do update set name = excluded.name, policy = excluded.policy where skill_access_roles.workspace_owner_id = excluded.workspace_owner_id`,
        role.id, workspace, role.name, JSON.stringify(policy),
      );
      c.run("delete from skill_access_role_grants where workspace_owner_id = ? and role_id = ?", workspace, role.id);
      for (const [kind, ids] of [["skill", role.skill_ids], ["credential", role.credential_ids], ["project", role.project_ids]] as const) {
        for (const id of ids) {
          c.run("insert into skill_access_role_grants (role_id, workspace_owner_id, kind, target_id) values (?, ?, ?, ?)", role.id, workspace, kind, id);
        }
      }
    });
    c.audit({ action: "role.save", targetType: "role", targetID: role.id, targetName: role.name, detail: role.scopes.join(",") });
    return parseRole(JSON.stringify(policy), roleGrants(c, workspace, role.id));
  } },

  "access.deleteRole": { kind: "mutation", handler: async (c, args) => {
    const { identity } = await requireOwnerAccess(c, args, "only the workspace owner can delete roles");
    const id = s(args.id);
    if (!id || id === "full") throw new VaultError("the built-in role cannot be deleted");
    const used = c.one(
      `select 1 as ok from skill_workspace_members where workspace_owner_id = ? and role_id = ?
       union all select 1 from skill_workspace_invitations where workspace_owner_id = ? and role_id = ? and accepted_at is null and rejected_at is null limit 1`,
      identity.workspaceID, id, identity.workspaceID, id,
    );
    if (used) throw new VaultError("assign members and pending invitations another role first");
    const result = deleted(c.tx(() => {
      const count = c.run("delete from skill_access_roles where workspace_owner_id = ? and id = ?", identity.workspaceID, id);
      c.run("delete from skill_access_role_grants where workspace_owner_id = ? and role_id = ?", identity.workspaceID, id);
      return count;
    }) > 0);
    if (result.deleted) c.audit({ action: "role.delete", targetType: "role", targetID: id });
    return result;
  } },

  "access.assignRole": { kind: "mutation", handler: async (c, args) => {
    const { identity } = await requireOwnerAccess(c, args, "only the workspace owner can assign roles");
    const roleID = s(args.role_id);
    if (!roleID) throw new VaultError("choose a role");
    readRole(c, identity.workspaceID, roleID);
    let count = 0;
    c.tx(() => {
      for (const table of ["skill_workspace_members", "skill_workspace_invitations"]) {
        count += c.run(`update ${table} set role_id = ? where workspace_owner_id = ? and id = ?`, roleID, identity.workspaceID, s(args.id));
      }
    });
    if (!count) throw new VaultError("member or invitation no longer exists", 404);
    c.audit({ action: "role.assign", targetType: "member", targetID: s(args.id), detail: `role ${roleID}` });
    return deleted(true);
  } },

  "skills.sync": { kind: "sync", handler: async (c, args) => {
    const identity = await verifyWorkspaceSync(c, args);
    const rows: SkillSyncRow[] = [];
    for (const row of c.all(`select *, ${OPEN_FEEDBACK} from skills where owner_id = ? order by updated_at desc`, identity.workspaceID)) {
      rows.push(skillSyncRow({ ...row, content: await c.skillContent(row) }));
    }
    return rows;
  } },

  "apiKeys.sync": { kind: "sync", handler: async (c, args) => {
    const identity = await verifyWorkspaceSync(c, args);
    return c.all(
      "select id, owner_id, created_by, name, prefix, scopes, created_at, expires_at, revoked_at from skill_api_keys where owner_id = ? order by created_at desc",
      identity.workspaceID,
    );
  } },

  "credentials.sync": { kind: "sync", handler: async (c, args) => {
    const identity = await verifyWorkspaceSync(c, args);
    return c.all(
      `select ${CREDENTIAL_META},
        (select email from skill_users u where u.owner_id = skill_credentials.created_by) as creator_label
       from skill_credentials where owner_id = ? order by updated_at desc`, identity.workspaceID,
    ).map((row) => ({ ...credentialSyncRow(row), creator_label: s(row.creator_label) }));
  } },

  "team.membersSync": { kind: "sync", handler: async (c, args) => {
    const identity = await verifyWorkspaceSync(c, args);
    return c.all("select id, workspace_owner_id, email, invited_by, created_at from skill_workspace_members where workspace_owner_id = ? order by created_at desc", identity.workspaceID);
  } },

  "team.invitationsSync": { kind: "sync", handler: async (c, args) => {
    const identity = await verifyWorkspaceSync(c, args);
    return c.all(
      "select id, workspace_owner_id, email, invited_by, created_at, accepted_at, rejected_at from skill_workspace_invitations where workspace_owner_id = ? order by created_at desc",
      identity.workspaceID,
    );
  } },

  "audit.list": { kind: "query", handler: async (c, args) => {
    const identity = await verifySessionIdentity(c, args.sessionToken);
    requireOwner(identity, "only the workspace owner can read the audit log");
    const limit = Math.min(Math.max(Math.trunc(Number(args.limit) || 100), 1), 500);
    const before = s(args.before) || "9999";
    return c.all(
      `select id, at, actor_id, actor_email, via, api_key_id, client, output_masked, action, target_type, target_id, target_name, outcome, detail, ip, user_agent
       from audit_events where workspace_id = ? and at < ? order by at desc, id desc limit ?`,
      identity.workspaceID, before, limit,
    );
  } },

  // Owner-only view of credential reads (who, what, when, allowed or denied),
  // filterable by person, API key and secret. Backs the UI's Access log page.
  "audit.credentialReads": { kind: "query", handler: async (c, args) => {
    const identity = await verifySessionIdentity(c, args.sessionToken);
    requireOwner(identity, "only the workspace owner can read the audit log");
    const limit = Math.min(Math.max(Math.trunc(Number(args.limit) || 200), 1), 500);
    const actor = s(args.actor_email).trim().toLowerCase();
    const key = s(args.api_key_id).trim();
    const credential = s(args.credential_id).trim();
    const before = s(args.before) || "9999";
    const maskedOnly = args.masked_only === true;
    return c.all(
      `select e.id, e.at, e.actor_id, e.actor_email, e.via, e.api_key_id, e.client, e.output_masked, coalesce(k.name, '') as api_key_name,
              coalesce(k.prefix, '') as api_key_prefix, e.target_id as credential_id, e.target_name as credential_name,
              case e.outcome when 'ok' then 'allowed' when 'denied' then 'denied' else 'failed' end as result,
              e.detail, e.ip
       from audit_events e left join skill_api_keys k on k.id = e.api_key_id and k.owner_id = e.workspace_id
       where e.workspace_id = ? and e.action = 'credential.read' and e.at < ? and (? = 0 or e.output_masked = 1)
         and (? = '' or lower(e.actor_email) = ?) and (? = '' or e.api_key_id = ?) and (? = '' or e.target_id = ?)
       order by e.at desc, e.id desc limit ?`,
      identity.workspaceID, before, maskedOnly ? 1 : 0, actor, actor, key, key, credential, credential, limit,
    );
  } },

  // Agent (API key) functions.

  "agent.audit.list": { kind: "query", handler: async (c, args) => {
    const key = await verifyAPIKey(c, args.apiKey, AUDIT_READ);
    if (key.createdBy !== key.workspace) throw deny("only the workspace owner can read the audit log");
    const limit = args.limit ?? 25;
    const before = args.before_id ?? Number.MAX_SAFE_INTEGER;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new VaultError("limit must be an integer between 1 and 100");
    }
    if (typeof before !== "number" || !Number.isSafeInteger(before) || before < 1) {
      throw new VaultError("before_id must be a positive safe integer");
    }
    const action = s(args.action).trim();
    const outcome = s(args.outcome).trim();
    const credential = s(args.credential).trim();
    if (outcome && !["ok", "denied", "error"].includes(outcome)) throw new VaultError("invalid audit outcome");
    // This projection intentionally excludes details, key prefixes, IPs, headers
    // and user agents. The cursor is stable across simultaneous events.
    const events = c.all<{ id: number }>(
      `select e.id, e.at, e.actor_email, e.via, e.api_key_id, coalesce(k.name, '') as key_name,
              e.action, e.target_type, e.target_name, e.outcome, e.client, e.output_masked
       from audit_events e left join skill_api_keys k on k.id = e.api_key_id and k.owner_id = e.workspace_id
       where e.workspace_id = ? and e.id < ?
         and (? = '' or e.action = ?) and (? = '' or e.outcome = ?) and (? = 0 or e.output_masked = 1)
         and (? = '' or (e.target_type = 'credential' and e.target_name = ?))
       order by e.id desc limit ?`,
      key.workspace, before, action, action, outcome, outcome, args.masked_only === true ? 1 : 0, credential, credential, limit + 1,
    );
    return { events: events.slice(0, limit), next_cursor: events.length > limit ? events[limit - 1].id : null };
  } },

  "agent.skills.list": { kind: "query", handler: async (c, args) => {
    const key = await verifyAPIKey(c, args.apiKey, SCOPES.skillsRead);
    const { access } = await callerRole(c, args.apiKey, true);
    return filterAccess(listSkills(c, key.workspace, true), access, SCOPES.skillsRead);
  } },

  "agent.skills.get": { kind: "query", handler: async (c, args) => {
    await requireAccess(c, args.apiKey, true, SCOPES.skillsRead, args.id, args.name);
    const key = await verifyAPIKey(c, args.apiKey, SCOPES.skillsRead);
    return getSkill(c, key.workspace, args.id, args.name, true);
  } },

  "agent.skills.upload": { kind: "mutation", handler: async (c, args) => {
    const caller = await requireAccess(c, args.apiKey, true, SCOPES.skillsWrite, args.id, args.name, projectArg(args));
    const key = await verifyAPIKey(c, args.apiKey, SCOPES.skillsWrite);
    const owner = !!key.createdBy && key.createdBy === key.workspace;
    const skill = await writeWorkspaceSkill(c, caller, key.workspace, owner, args.publish === true, args);
    c.audit({ action: skill.approved ? "skill.publish" : "skill.propose", targetType: "skill", targetID: skill.id, targetName: skill.name });
    return skill;
  } },

  "agent.skills.delete": { kind: "mutation", handler: async (c, args) => {
    await requireAccess(c, args.apiKey, true, SCOPES.skillsWrite, args.id, "");
    const key = await verifyAPIKey(c, args.apiKey, SCOPES.skillsWrite);
    if (!(key.createdBy && key.createdBy === key.workspace)) throw deny(OWNER_ONLY_SKILL_CHANGE);
    const result = deleteSkill(c, key.workspace, args.id);
    if (result.deleted) c.audit({ action: "skill.delete", targetType: "skill", targetID: s(args.id).trim() });
    return result;
  } },

  "agent.apiKeys.list": { kind: "query", handler: async (c, args) => {
    await requireAccess(c, args.apiKey, true, SCOPES.keysRead, "", "");
    const key = await verifyAPIKey(c, args.apiKey, SCOPES.keysRead);
    return listAPIKeys(c, key.workspace).map((row) => apiKeyRecord(row));
  } },

  "agent.apiKeys.verify": { kind: "query", handler: async (c, args) => {
    await verifyAPIKey(c, args.apiKey, "");
    return deleted(true);
  } },

  "agent.apiKeys.revoke": { kind: "mutation", handler: async (c, args) => {
    await requireAccess(c, args.apiKey, true, SCOPES.keysRevoke, "", "");
    const key = await verifyAPIKey(c, args.apiKey, SCOPES.keysRevoke);
    return revokeAPIKey(c, key.workspace, args.id);
  } },

  "agent.apiKeys.revokeSelf": { kind: "mutation", handler: async (c, args) => {
    const apiKey = s(args.apiKey).trim();
    if (!apiKey) throw unauthorized("api key is required");
    if (apiKey.length > 256) throw unauthorized("invalid api key");
    const now = nowISO();
    const hash = await hashToken(apiKey);
    const row = c.one<{ id: string; owner_id: string; created_by: string }>(
      "select id, owner_id, created_by from skill_api_keys where key_hash = ? and revoked_at is null and (expires_at is null or expires_at > ?)", hash, now,
    );
    const count = c.run("update skill_api_keys set revoked_at = ? where key_hash = ? and revoked_at is null and (expires_at is null or expires_at > ?)", now, hash, now);
    if (row && count) {
      c.actor = { id: row.created_by || row.owner_id, workspace: row.owner_id, via: "api_key", keyID: row.id };
      c.audit({ action: "api_key.revokeSelf", targetType: "api_key", targetID: row.id });
    }
    return deleted(count > 0);
  } },

  "agent.credentials.list": { kind: "query", handler: async (c, args) =>
    listCredentials(c, await credentialCaller(c, args, true, SCOPES.credentialsRead), args) },

  "agent.credentials.get": { kind: "query", handler: (c, args) => auditedRead(c, args, async () => {
    return getCredential(c, await credentialCaller(c, args, true, SCOPES.credentialsRead), args);
  }) },

  // A cooperative client can only flag its own successful CLI read. Never
  // receive child output, a command, a secret, or a client-supplied target.
  "agent.credentials.reportMask": { kind: "mutation", handler: async (c, args) => {
    const key = await verifyAPIKey(c, args.apiKey, SCOPES.credentialsRead);
    const id = args.audit_id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) throw new VaultError("invalid audit id");
    c.run(
      `update audit_events set output_masked = 1
       where id = ? and workspace_id = ? and api_key_id = ? and via = 'api_key'
         and action = 'credential.read' and outcome = 'ok' and client <> '' and output_masked = 0`,
      id, key.workspace, key.keyID,
    );
    return { ok: true };
  } },

  "agent.credentials.save": { kind: "mutation", handler: async (c, args) =>
    saveCredential(c, await credentialCaller(c, args, true, SCOPES.credentialsWrite), args) },

  "agent.credentials.delete": { kind: "mutation", handler: async (c, args) =>
    deleteCredential(c, await credentialCaller(c, args, true, SCOPES.credentialsWrite), args.id) },

  // Projects. Members see only projects their role reaches; Personal is the
  // owner's alone.

  "projects.list": { kind: "query", handler: async (c, args) => {
    const caller = await callerAny(c, args);
    return listProjects(c, caller);
  } },

  "projects.save": { kind: "mutation", handler: async (c, args) => {
    const identity = await verifySessionIdentity(c, args.sessionToken);
    requireOwner(identity, "only the workspace owner can manage projects");
    const workspace = identity.workspaceID;
    ensureProjects(c, workspace);
    const input = (args.project ?? {}) as { id?: unknown; name?: unknown; personal?: unknown };
    const id = s(input.id).trim();
    const name = s(input.name).trim();
    if (!name || [...name].length > 80 || hasControl(name)) throw new VaultError("enter a project name of up to 80 characters");
    const clash = c.one<{ id: string }>("select id from skill_projects where workspace_owner_id = ? and name_key = ?", workspace, name.toLowerCase());
    if (clash && clash.id !== id) throw new VaultError("a project with this name already exists");
    const now = nowISO();
    let projectID = id;
    if (id) {
      const existing = c.one<{ personal: number }>("select personal from skill_projects where workspace_owner_id = ? and id = ?", workspace, id);
      if (!existing) throw new VaultError("project not found", 404);
      if (input.personal !== undefined && !!input.personal !== !!existing.personal) throw new VaultError("a project's personal flag cannot change");
      c.run("update skill_projects set name = ?, name_key = ?, updated_at = ? where workspace_owner_id = ? and id = ?", name, name.toLowerCase(), now, workspace, id);
    } else {
      if (input.personal) throw new VaultError("a workspace has exactly one Personal project");
      const count = Number(c.one<{ n: number }>("select count(*) as n from skill_projects where workspace_owner_id = ?", workspace)?.n ?? 0);
      if (count >= LIMITS.maxProjects) throw new VaultError(`workspace project limit reached (${LIMITS.maxProjects})`);
      projectID = randomProjectID();
      c.run(
        "insert into skill_projects (id, workspace_owner_id, name, name_key, personal, created_at, updated_at) values (?, ?, ?, ?, 0, ?, ?)",
        projectID, workspace, name, name.toLowerCase(), now, now,
      );
    }
    c.audit({ action: "project.save", targetType: "project", targetID: projectID, targetName: name });
    const caller = await callerRole(c, args.sessionToken, false);
    return listProjects(c, caller).find((project) => project.id === projectID);
  } },

  "projects.delete": { kind: "mutation", handler: async (c, args) => {
    const identity = await verifySessionIdentity(c, args.sessionToken);
    requireOwner(identity, "only the workspace owner can manage projects");
    const workspace = identity.workspaceID;
    const id = s(args.id).trim();
    const project = c.one<{ name: string; personal: number }>("select name, personal from skill_projects where workspace_owner_id = ? and id = ?", workspace, id);
    if (!project) return deleted(false);
    if (project.personal) throw new VaultError("the Personal project cannot be deleted");
    const used = c.one(
      "select 1 as ok from skills where owner_id = ? and project_id = ? union all select 1 from skill_credentials where owner_id = ? and project_id = ? limit 1",
      workspace, id, workspace, id,
    );
    if (used) throw new VaultError("move or delete this project's skills and credentials first");
    const boardUsed = c.one(
      "select 1 as ok from board_threads where workspace_owner_id = ? and project_id = ? and status <> 'archived' limit 1",
      workspace, id,
    );
    if (boardUsed) throw new VaultError("archive or move this project's board threads first");
    if (!c.one("select 1 as ok from skill_projects where workspace_owner_id = ? and personal = 0 and id <> ? limit 1", workspace, id)) {
      throw new VaultError("a workspace needs at least one shared project");
    }
    c.tx(() => {
      c.run("delete from skill_projects where workspace_owner_id = ? and id = ?", workspace, id);
      c.run("delete from skill_access_role_grants where workspace_owner_id = ? and kind = 'project' and target_id = ?", workspace, id);
    });
    c.audit({ action: "project.delete", targetType: "project", targetID: id, targetName: project.name });
    return deleted(true);
  } },

  "skills.move": { kind: "mutation", handler: (c, args) => moveItem(c, args, "skill") },
  "credentials.move": { kind: "mutation", handler: (c, args) => moveItem(c, args, "credential") },

  // Feedback: agents report skills that are wrong; writers resolve reports.

  "feedback.report": { kind: "mutation", handler: async (c, args) => {
    const caller = await callerAny(c, args);
    const skill = findSkillFor(c, caller, SCOPES.skillsRead, args.skill ?? args.skill_id ?? args.name);
    const kind = s(args.kind).trim().toLowerCase() || "wrong";
    if (!(FEEDBACK_KINDS as readonly string[]).includes(kind)) throw new VaultError(`feedback kind must be one of ${FEEDBACK_KINDS.join(", ")}`);
    const body = s(args.body).trim();
    if (!body) throw new VaultError("describe what is wrong and the evidence");
    if ([...body].length > LIMITS.maxFeedbackBody) throw new VaultError(`feedback is limited to ${LIMITS.maxFeedbackBody} characters`);
    if (FEEDBACK_CONTROL.test(body)) throw new VaultError("feedback contains control characters");
    const now = nowISO();
    const recent = Number(c.one<{ n: number }>(
      "select count(*) as n from skill_feedback where workspace_owner_id = ? and author_id = ? and created_at > ?",
      caller.workspace, caller.identity.ownerID, addMs(now, -60 * 60 * 1000),
    )?.n ?? 0);
    if (recent >= LIMITS.feedbackPerHour) {
      c.audit({ action: "feedback.report", outcome: "denied", targetType: "skill", targetID: skill.id, targetName: skill.name, detail: "rate limited" });
      throw new VaultError(`feedback limit reached (${LIMITS.feedbackPerHour} reports per hour); try again later`, 429);
    }
    const id = randomToken("fb_");
    c.run(
      `insert into skill_feedback (id, workspace_owner_id, skill_id, kind, body, status, author, author_id, api_key_id, skill_revision, created_at)
       values (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)`,
      id, caller.workspace, skill.id, kind, body, actorLabel(c, caller), caller.identity.ownerID, caller.key?.keyID ?? "", skill.updated_at, now,
    );
    c.audit({ action: "feedback.report", targetType: "skill", targetID: skill.id, targetName: skill.name, detail: `${id} ${kind}` });
    return feedbackRows(c, caller.workspace, "f.id = ?", [id])[0];
  } },

  "feedback.list": { kind: "query", handler: async (c, args) => {
    const caller = await callerAny(c, args);
    const status = s(args.status).trim().toLowerCase() || "open";
    if (status !== "all" && !(FEEDBACK_STATUSES as readonly string[]).includes(status)) throw new VaultError(`status must be one of ${[...FEEDBACK_STATUSES, "all"].join(", ")}`);
    const selector = s(args.skill ?? args.skill_id).trim();
    const where: string[] = [];
    const bindings: unknown[] = [];
    if (selector) {
      where.push("f.skill_id = ?");
      bindings.push(findSkillFor(c, caller, SCOPES.skillsRead, selector).id);
    }
    if (status !== "all") {
      where.push("f.status = ?");
      bindings.push(status);
    }
    return feedbackRows(c, caller.workspace, where.join(" and ") || "1 = 1", bindings)
      .filter((row) => allows(caller.access, SCOPES.skillsRead, { id: row.skill_id, project_id: row.project_id }))
      .map(({ project_id: _project, ...row }) => row);
  } },

  "feedback.resolve": { kind: "mutation", handler: async (c, args) => {
    const caller = await callerAny(c, args);
    const id = s(args.id).trim();
    const row = id ? feedbackRows(c, caller.workspace, "f.id = ?", [id])[0] : undefined;
    if (!row || !allows(caller.access, SCOPES.skillsRead, { id: row.skill_id, project_id: row.project_id })) {
      throw new VaultError("feedback not found", 404);
    }
    if (!allows(caller.access, SCOPES.skillsWrite, { id: row.skill_id, project_id: row.project_id })) {
      c.audit({ action: "feedback.resolve", outcome: "denied", targetType: "skill", targetID: row.skill_id, targetName: row.skill_name, detail: id });
      throw deny("your role does not allow resolving feedback on this skill");
    }
    const status = s(args.status).trim().toLowerCase();
    if (status !== "fixed" && status !== "dismissed") throw new VaultError("status must be fixed or dismissed");
    const note = s(args.note).trim();
    if ([...note].length > LIMITS.maxFeedbackNote) throw new VaultError(`the note is limited to ${LIMITS.maxFeedbackNote} characters`);
    if (FEEDBACK_CONTROL.test(note)) throw new VaultError("the note contains control characters");
    c.run(
      "update skill_feedback set status = ?, resolved_at = ?, resolved_by = ?, note = ? where workspace_owner_id = ? and id = ?",
      status, nowISO(), actorLabel(c, caller), note, caller.workspace, id,
    );
    c.audit({ action: "feedback.resolve", targetType: "skill", targetID: row.skill_id, targetName: row.skill_name, detail: `${id} ${status}` });
    const { project_id: _project, ...updated } = feedbackRows(c, caller.workspace, "f.id = ?", [id])[0];
    return updated;
  } },

  // Workspace settings (owner only).

  "settings.get": { kind: "query", handler: async (c, args) => {
    const identity = await verifySessionIdentity(c, args.sessionToken);
    requireOwner(identity, "only the workspace owner can read workspace settings");
    return { banned_terms: bannedTerms(c, identity.workspaceID) };
  } },

  "settings.save": { kind: "mutation", handler: async (c, args) => {
    const identity = await verifySessionIdentity(c, args.sessionToken);
    requireOwner(identity, "only the workspace owner can change workspace settings");
    if (args.banned_terms !== undefined) {
      if (!Array.isArray(args.banned_terms)) throw new VaultError("banned_terms must be a list of words or phrases");
      const seen = new Set<string>();
      const terms: string[] = [];
      for (const raw of args.banned_terms) {
        const term = s(raw).trim();
        if (!term || seen.has(term.toLowerCase())) continue;
        if ([...term].length > GATE.maxBannedTermChars || hasControl(term)) throw new VaultError(`each banned term must be at most ${GATE.maxBannedTermChars} characters`);
        seen.add(term.toLowerCase());
        terms.push(term);
      }
      if (terms.length > GATE.maxBannedTerms) throw new VaultError(`at most ${GATE.maxBannedTerms} banned terms`);
      c.run(
        `insert into skill_workspace_settings (workspace_owner_id, key, value, updated_at) values (?, 'banned_terms', ?, ?)
         on conflict (workspace_owner_id, key) do update set value = excluded.value, updated_at = excluded.updated_at`,
        identity.workspaceID, JSON.stringify(terms), nowISO(),
      );
      c.audit({ action: "settings.save", targetType: "settings", targetName: "banned_terms", detail: `${terms.length} terms` });
    }
    return { banned_terms: bannedTerms(c, identity.workspaceID) };
  } },

  // Agent message board (dual-auth: session or API key).
  ...BOARD_FUNCTIONS,
};

