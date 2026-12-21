import type { KeyConfig } from "./crypto";
import { VaultError, deny, hashToken, nowISO, splitCSV, unauthorized } from "./util";
import type { AccessRole } from "../../shared/vault-api.ts";

export interface Env {
  VAULT: DurableObjectNamespace<import("./vault").Vault>;
  ASSETS?: Fetcher;
  BLOBS?: R2Bucket;
  SKILLS_SECRET_KEY?: string;
  SKILLS_SECRET_KEY_PREVIOUS?: string;
  SKILLS_GOOGLE_CLIENT_ID?: string;
  SKILLS_ALLOWED_EMAILS?: string;
  SKILLS_ALLOWED_DOMAINS?: string;
  SKILLS_PROJECT_ID?: string;
  ADMIN_TOKEN?: string;
  VAULT_LOCATION_HINT?: string;
  API_LIMIT?: RateLimit;
  LOGIN_LIMIT?: RateLimit;
}

export const DEFAULT_PROJECT_ID = "01f1974b-dcda-6fc3-b16d-9acf5f3b4192";
export const DEFAULT_GOOGLE_CLIENT_ID = "578623964983-iall0oeq2r2mke7trpqqv3pjingqljh0.apps.googleusercontent.com";
export const DEFAULT_ALLOWED_EMAIL = "malek.gabriel33@gmail.com";

export const SCOPES = {
  skillsRead: "skills:read",
  skillsWrite: "skills:write",
  credentialsRead: "credentials:read",
  credentialsWrite: "credentials:write",
  credentialsManageShared: "credentials:manage-shared",
  keysRead: "keys:read",
  keysRevoke: "keys:revoke",
  boardRead: "board:read",
  boardWrite: "board:write",
} as const;
// Audit access belongs only to explicitly opted-in owner keys. It is not
// a role scope and must not change the meaning of existing full-access keys.
export const AUDIT_READ = "audit:read";
export const ALL_SCOPES: string[] = Object.values(SCOPES);

export const LIMITS = {
  sessionTTLms: 30 * 24 * 60 * 60 * 1000,
  defaultKeyTTLms: 30 * 24 * 60 * 60 * 1000,
  maxKeyDays: 365,
  maxSkillContentBytes: 2 << 20,
  maxCredentialValueBytes: 256 << 10,
  maxNameLength: 120,
  maxSummaryLength: 1000,
  maxWorkspaceSkills: 500,
  maxWorkspaceKeys: 50,
  maxWorkspaceCredentials: 100,
  maxWorkspaceMembers: 50,
  maxRoles: 50,
  maxProjects: 50,
  maxFeedbackBody: 4000,
  maxFeedbackNote: 1000,
  feedbackPerHour: 30,
  inlineContentBytes: 1 << 20,
  maxBoardSubjectChars: 200,
  maxBoardBodyChars: 16_000,
  maxBoardNoteChars: 1_000,
  maxBoardTargetsPerThread: 16,
  maxBoardMessagesPerThread: 200,
  maxBoardActiveThreads: 1_000,
  boardWritesPerHour: 60,
  boardKeyThreadBurstPerMin: 10,
};

export type Meta = { ip: string; userAgent: string; ray: string };
export type Actor = { id: string; workspace: string; via: "session" | "api_key" | "admin"; keyID?: string };
export type Row = Record<string, SqlStorageValue>;

export type AuditEvent = {
  action: string;
  outcome?: "ok" | "denied" | "error";
  targetType?: string;
  targetID?: string;
  targetName?: string;
  detail?: string;
  client?: string;
};

// Per-call context: SQL access, configuration and the authenticated actor.
export class Ctx {
  actor: Actor | null = null;
  private contentCache: Map<string, string>;

  constructor(
    readonly storage: DurableObjectStorage,
    readonly env: Env,
    readonly meta: Meta,
    contentCache: Map<string, string>,
  ) {
    this.contentCache = contentCache;
  }

  get sql(): SqlStorage {
    return this.storage.sql;
  }

  all<T = Row>(query: string, ...bindings: unknown[]): T[] {
    return this.sql.exec(query, ...(bindings as SqlStorageValue[])).toArray() as T[];
  }

  one<T = Row>(query: string, ...bindings: unknown[]): T | null {
    return this.all<T>(query, ...bindings)[0] ?? null;
  }

  run(query: string, ...bindings: unknown[]): number {
    return this.sql.exec(query, ...(bindings as SqlStorageValue[])).rowsWritten;
  }

  tx<T>(fn: () => T): T {
    return this.storage.transactionSync(fn);
  }

  keys(): KeyConfig {
    return { current: this.env.SKILLS_SECRET_KEY, previous: this.env.SKILLS_SECRET_KEY_PREVIOUS };
  }

  async skillContent(row: { content?: unknown; content_r2_key?: unknown }): Promise<string> {
    const key = row.content_r2_key ? String(row.content_r2_key) : "";
    if (!key) return String(row.content ?? "");
    const cached = this.contentCache.get(key);
    if (cached !== undefined) return cached;
    if (!this.env.BLOBS) throw new VaultError("skill content storage is not configured", 500);
    const object = await this.env.BLOBS.get(key);
    if (!object) throw new VaultError("skill content is missing", 500);
    const text = await object.text();
    if (this.contentCache.size > 64) this.contentCache.clear();
    this.contentCache.set(key, text);
    return text;
  }

  audit(event: AuditEvent): void {
    const actor = this.actor;
    const email = actor && actor.via !== "admin" ? this.one<{ email: string }>("select email from skill_users where owner_id = ?", actor.id)?.email ?? "" : "";
    this.run(
      `insert into audit_events (at, workspace_id, actor_id, actor_email, via, api_key_id, action, target_type, target_id, target_name, outcome, detail, ip, user_agent, cf_ray, client)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      nowISO(), actor?.workspace ?? "", actor?.id ?? "", email, actor?.via ?? "", actor?.keyID ?? "",
      event.action, event.targetType ?? "", event.targetID ?? "", event.targetName ?? "", event.outcome ?? "ok",
      (event.detail ?? "").slice(0, 300), this.meta.ip.slice(0, 64), this.meta.userAgent.slice(0, 200), this.meta.ray.slice(0, 64), event.client ?? "",
    );
  }
}

// ---------------------------------------------------------------------------
// Identity, sessions and API keys (gonvex/skills.go verify* functions).

export type Identity = { ownerID: string; workspaceID: string; pendingOnly: boolean };
export const isOwner = (identity: Identity) => identity.ownerID === identity.workspaceID && !identity.pendingOnly;
export const PENDING_ERROR = "accept or reject the pending workspace invitation first";

function isActiveMember(c: Ctx, ownerID: string, workspaceID: string): boolean {
  return !!c.one(
    `select 1 as ok from skill_workspace_members m join skill_users u on u.owner_id = ?
     where m.workspace_owner_id = ? and lower(m.email) = lower(u.email) limit 1`,
    ownerID, workspaceID,
  );
}

export async function verifySessionIdentity(c: Ctx, rawToken: unknown): Promise<Identity> {
  const token = String(rawToken ?? "").trim();
  if (!token) throw unauthorized("session token is required");
  if (token.length > 256) throw unauthorized("invalid session");
  const row = c.one<{ owner_id: string; workspace_id: string; pending_only: number }>(
    `select owner_id, workspace_id, pending_only from skill_sessions
     where token_hash = ? and revoked_at is null and expires_at > ? limit 1`,
    await hashToken(token), nowISO(),
  );
  if (!row) throw unauthorized("invalid session");
  const ownerID = String(row.owner_id ?? "");
  if (!ownerID.trim()) throw unauthorized("invalid session owner");
  const workspaceID = String(row.workspace_id ?? "").trim() || ownerID;
  const pendingOnly = !!row.pending_only;
  if (workspaceID !== ownerID && !pendingOnly && !isActiveMember(c, ownerID, workspaceID)) {
    throw unauthorized("workspace membership is no longer active");
  }
  c.actor = { id: ownerID, workspace: workspaceID, via: "session" };
  return { ownerID, workspaceID, pendingOnly };
}

export async function verifySession(c: Ctx, token: unknown): Promise<string> {
  const identity = await verifySessionIdentity(c, token);
  if (identity.pendingOnly) throw deny(PENDING_ERROR);
  return identity.workspaceID;
}

export type KeyIdentity = { workspace: string; createdBy: string; scopes: string; keyID: string };

export async function verifyAPIKey(c: Ctx, rawKey: unknown, requiredScope: string): Promise<KeyIdentity> {
  const apiKey = String(rawKey ?? "").trim();
  if (!apiKey) throw unauthorized("api key is required");
  if (apiKey.length > 256) throw unauthorized("invalid api key");
  const now = nowISO();
  const row = c.one<{ id: string; owner_id: string; created_by: string; scopes: string }>(
    `select id, owner_id, created_by, scopes from skill_api_keys
     where key_hash = ? and revoked_at is null and (expires_at is null or expires_at > ?) limit 1`,
    await hashToken(apiKey), now,
  );
  if (!row) throw unauthorized("invalid api key");
  const workspace = String(row.owner_id ?? "");
  if (!workspace.trim()) throw unauthorized("invalid api key owner");
  const createdBy = String(row.created_by ?? "");
  c.actor = { id: createdBy || workspace, workspace, via: "api_key", keyID: String(row.id) };
  if (requiredScope && !splitCSV(row.scopes).includes(requiredScope)) {
    throw deny(`api key is missing required scope ${requiredScope}`);
  }
  if (createdBy && createdBy !== workspace && !isActiveMember(c, createdBy, workspace)) {
    throw unauthorized("api key creator is no longer a workspace member");
  }
  return { workspace, createdBy, scopes: String(row.scopes ?? ""), keyID: String(row.id) };
}

// ---------------------------------------------------------------------------
// Projects. Every skill and credential belongs to one project. Each workspace
// has an owner-only "Personal" project and at least one shared project.

export type Projects = { defaultID: string; personalID: string };

// Creates the workspace's default and personal projects when missing. Cheap
// when they exist (two indexed lookups); workspaces created after migration
// v2 get theirs on first use.
export function ensureProjects(c: Ctx, workspace: string): Projects {
  const read = () => c.one<{ default_id: string | null; personal_id: string | null }>(
    `select (select id from skill_projects where workspace_owner_id = ? and personal = 0 order by created_at, id limit 1) as default_id,
            (select id from skill_projects where workspace_owner_id = ? and personal = 1) as personal_id`,
    workspace, workspace,
  );
  let row = read();
  if (!row?.default_id || !row?.personal_id) {
    const now = nowISO();
    const create = (name: string, personal: number) => {
      let label = name;
      for (let n = 2; c.one("select 1 as ok from skill_projects where workspace_owner_id = ? and name_key = ?", workspace, label.toLowerCase()); n++) label = `${name} ${n}`;
      c.run(
        "insert into skill_projects (id, workspace_owner_id, name, name_key, personal, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?)",
        randomProjectID(), workspace, label, label.toLowerCase(), personal, now, now,
      );
    };
    if (!row?.default_id) create("Whagons", 0);
    if (!row?.personal_id) create("Personal", 1);
    row = read();
  }
  return { defaultID: String(row?.default_id ?? ""), personalID: String(row?.personal_id ?? "") };
}

export function randomProjectID(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return "proj_" + [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------------------
// Roles (gonvex/access.go). Scopes and all_* flags live in the role's JSON
// policy; per-item and per-project grants live in skill_access_role_grants.

// Defined in shared/vault-api.ts so the UI's role editor uses the same shape.
export type { AccessRole };

export type GrantKind = "project" | "skill" | "credential";

export function fullAccess(): AccessRole {
  return {
    id: "full",
    name: "Full access",
    description: "All skills, credentials and API keys. Only the owner manages people and roles.",
    scopes: [
      SCOPES.skillsRead, SCOPES.skillsWrite,
      SCOPES.credentialsRead, SCOPES.credentialsWrite,
      SCOPES.keysRead, SCOPES.keysRevoke,
      SCOPES.boardRead, SCOPES.boardWrite,
    ],
    all_skills: true,
    skill_ids: [],
    all_credentials: true,
    credential_ids: [],
    project_ids: [],
  };
}

// Scope-only check (API keys, non-item scopes). Item access uses allows().
export function roleAllows(role: AccessRole, scope: string, id: string): boolean {
  if (!(role.scopes ?? []).includes(scope)) return false;
  if (scope.startsWith("skills:")) return role.all_skills || (id !== "" && (role.skill_ids ?? []).includes(id));
  if (scope.startsWith("credentials:")) return role.all_credentials || (id !== "" && (role.credential_ids ?? []).includes(id));
  return true;
}

// What a caller may touch: its role plus the two facts the role alone cannot
// express. Personal items are visible to the workspace owner only; all_*
// and grants never reach them.
export type Access = { role: AccessRole; owner: boolean; personal: string };
export type Item = { id: string; project_id: string };

export function allows(access: Access, scope: string, item: Item): boolean {
  const { role } = access;
  if (!(role.scopes ?? []).includes(scope)) return false;
  if (item.project_id && item.project_id === access.personal) return access.owner;
  if (access.owner) return true;
  if (item.project_id && (role.project_ids ?? []).includes(item.project_id)) return true;
  return roleAllows(role, scope, item.id);
}

// May the caller create a new item in this project?
export function allowsCreate(access: Access, scope: string, projectID: string): boolean {
  const { role } = access;
  if (!(role.scopes ?? []).includes(scope)) return false;
  if (projectID === access.personal) return access.owner;
  if (access.owner) return true;
  if ((role.project_ids ?? []).includes(projectID)) return true;
  return scope.startsWith("skills:") ? role.all_skills : role.all_credentials;
}

export function parseRole(raw: string, grants: Array<{ kind: string; target_id: string }> = []): AccessRole {
  const value = JSON.parse(raw) as Partial<AccessRole>;
  const ids = (kind: GrantKind) => grants.filter((grant) => grant.kind === kind).map((grant) => String(grant.target_id)).sort();
  return {
    id: String(value.id ?? ""),
    name: String(value.name ?? ""),
    description: String(value.description ?? ""),
    scopes: Array.isArray(value.scopes) ? value.scopes.map(String) : [],
    all_skills: !!value.all_skills,
    skill_ids: ids("skill"),
    all_credentials: !!value.all_credentials,
    credential_ids: ids("credential"),
    project_ids: ids("project"),
  };
}

export function roleGrants(c: Ctx, workspace: string, roleID: string) {
  return c.all<{ kind: string; target_id: string }>(
    "select kind, target_id from skill_access_role_grants where workspace_owner_id = ? and role_id = ?", workspace, roleID,
  );
}

export function readRole(c: Ctx, workspace: string, id: string): AccessRole {
  if (!id || id === "full") return fullAccess();
  const row = c.one<{ policy: string }>("select policy from skill_access_roles where workspace_owner_id = ? and id = ?", workspace, id);
  if (!row) throw new VaultError("role is unavailable");
  return parseRole(row.policy, roleGrants(c, workspace, id));
}

export function identityRole(c: Ctx, identity: Identity): AccessRole {
  if (identity.pendingOnly) throw deny(PENDING_ERROR);
  if (isOwner(identity)) return fullAccess();
  const row = c.one<{ role_id: string }>(
    `select m.role_id from skill_workspace_members m join skill_users u on lower(u.email) = lower(m.email)
     where m.workspace_owner_id = ? and u.owner_id = ?`,
    identity.workspaceID, identity.ownerID,
  );
  if (!row) throw unauthorized("workspace membership is no longer active");
  return readRole(c, identity.workspaceID, String(row.role_id ?? ""));
}

export type Caller = { workspace: string; role: AccessRole; identity: Identity; key?: KeyIdentity; access: Access; projects: Projects };

function withAccess(c: Ctx, base: Omit<Caller, "access" | "projects">): Caller {
  const projects = ensureProjects(c, base.workspace);
  return { ...base, projects, access: { role: base.role, owner: isOwner(base.identity), personal: projects.personalID } };
}

export async function callerRole(c: Ctx, token: unknown, agent: boolean, requiredKeyScope = ""): Promise<Caller> {
  if (!agent) {
    const identity = await verifySessionIdentity(c, token);
    return withAccess(c, { workspace: identity.workspaceID, role: identityRole(c, identity), identity });
  }
  const key = await verifyAPIKey(c, token, requiredKeyScope);
  const creator = key.createdBy || key.workspace;
  const identity = { ownerID: creator, workspaceID: key.workspace, pendingOnly: false };
  const role = identityRole(c, identity);
  const keyScopes = splitCSV(key.scopes);
  role.scopes = role.scopes.filter((scope) => keyScopes.includes(scope));
  return withAccess(c, { workspace: key.workspace, role, identity, key });
}

// Functions callable with either a session token or an API key (projects.list,
// feedback.*). The Worker passes every non-agent.* bearer as sessionToken.
export async function callerAny(c: Ctx, args: Record<string, unknown>): Promise<Caller> {
  const token = args.sessionToken ?? args.apiKey;
  try {
    return await callerRole(c, token, false);
  } catch (error) {
    if (error instanceof VaultError && error.status === 401 && error.message === "invalid session") return callerRole(c, token, true);
    throw error;
  }
}

export async function scopedID(workspace: string, rawID: string): Promise<string> {
  const id = rawID.trim();
  if (!id) return id;
  const prefix = (await hashToken(workspace)).slice(0, 12) + "_";
  return id.startsWith(prefix) ? id : prefix + id;
}

// Resolve every supplied selector so an allowed ID cannot mask a forbidden
// name. Creating a new item needs all-resource access or a grant on the
// target project (default: the workspace's default project).
export async function requireAccess(
  c: Ctx, token: unknown, agent: boolean, scope: string, rawID: unknown, rawName: unknown, targetProject = "",
): Promise<Caller> {
  const caller = await callerRole(c, token, agent);
  const { workspace, role, access } = caller;
  if (!role.scopes.includes(scope)) throw deny("your role does not allow this action");
  const table = scope.startsWith("skills:") ? "skills" : scope.startsWith("credentials:") ? "skill_credentials" : "";
  if (!table) return caller;
  const id = String(rawID ?? "").trim();
  const name = String(rawName ?? "").trim();
  const scoped = id ? await scopedID(workspace, id) : "";
  const rows = c.all<Item>(
    `select id, project_id from ${table} where owner_id = ? and ((? <> '' and (id = ? or id = ?)) or (? <> '' and name_key = ?))`,
    workspace, id, id, scoped, name, name.toLowerCase(),
  );
  for (const row of rows) {
    if (!allows(access, scope, row)) throw deny("your role does not allow access to this item");
  }
  if (rows.length) return caller;
  if (!id && !name) {
    if (role.all_skills && scope.startsWith("skills:")) return caller;
    if (role.all_credentials && scope.startsWith("credentials:")) return caller;
    throw deny("your role does not allow access to this item");
  }
  let target = caller.projects.defaultID;
  const wanted = targetProject.trim();
  if (wanted) {
    const project = c.one<{ id: string }>(
      "select id from skill_projects where workspace_owner_id = ? and (id = ? or name_key = ?)", workspace, wanted, wanted.toLowerCase(),
    );
    if (!project) throw new VaultError("project not found", 404);
    target = project.id;
  }
  if (allowsCreate(access, scope, target)) return caller;
  throw deny(name ? "your role does not allow creating items" : "your role does not allow access to this item");
}

export function normalizeScopes(requested: unknown, ownerKey = false): string[] {
  const list = Array.isArray(requested) ? requested : [];
  const unique = new Set<string>();
  for (const raw of list) {
    const scope = String(raw ?? "").trim().toLowerCase();
    if (!scope) continue;
    if (!(ownerKey && scope === AUDIT_READ) && !ALL_SCOPES.includes(scope)) throw new VaultError(`unsupported api key scope ${JSON.stringify(scope)}`);
    unique.add(scope);
  }
  return [...unique].sort();
}

export function identityAllowed(env: Env, email: string, hostedDomain: string): boolean {
  const normalized = email.trim().toLowerCase();
  const at = normalized.lastIndexOf("@");
  const domain = at >= 0 && at + 1 < normalized.length ? normalized.slice(at + 1) : "";
  let emails = splitCSV(env.SKILLS_ALLOWED_EMAILS);
  const domains = splitCSV(env.SKILLS_ALLOWED_DOMAINS);
  if (!emails.length && !domains.length) emails = [DEFAULT_ALLOWED_EMAIL];
  if (emails.some((allowed) => normalized === allowed.toLowerCase())) return true;
  return domains.some((raw) => {
    const allowed = raw.replace(/^@/, "").toLowerCase();
    return domain === allowed || hostedDomain.trim().toLowerCase() === allowed;
  });
}
