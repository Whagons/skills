// Numbered schema migrations for the vault's SQLite storage. Table and column
// names match the Gonvex Postgres tables so migration is a direct copy; the
// additions (name_key, content_r2_key, audit_events, vault_meta) are new.

// Every workspace that owns anything: owners, and owners of items, roles and
// members (rows imported from Gonvex may predate skill_users.can_own).
const WORKSPACES = `select owner_id as w from skill_users where can_own = 1
  union select owner_id from skills union select owner_id from skill_credentials
  union select workspace_owner_id from skill_access_roles union select workspace_owner_id from skill_workspace_members`;
const NOW = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;

// Idempotent: creates missing default and personal projects, assigns items
// without a project to the workspace's default project, and copies legacy
// JSON role grants (skill_ids / credential_ids) into skill_access_role_grants.
// Runs in migration v2 and after every admin import.
export function backfillStatements(): string[] {
  return [
    `insert into skill_projects (id, workspace_owner_id, name, name_key, personal, created_at, updated_at)
     select 'proj_' || lower(hex(randomblob(16))), w.w, 'Whagons', 'whagons', 0, ${NOW}, ${NOW} from (${WORKSPACES}) w
     where w.w <> '' and not exists (select 1 from skill_projects p where p.workspace_owner_id = w.w and p.personal = 0)
       and not exists (select 1 from skill_projects p where p.workspace_owner_id = w.w and p.name_key = 'whagons')`,
    `insert into skill_projects (id, workspace_owner_id, name, name_key, personal, created_at, updated_at)
     select 'proj_' || lower(hex(randomblob(16))), w.w, 'Personal', 'personal', 1, ${NOW}, ${NOW} from (${WORKSPACES}) w
     where w.w <> '' and not exists (select 1 from skill_projects p where p.workspace_owner_id = w.w and p.personal = 1)
       and not exists (select 1 from skill_projects p where p.workspace_owner_id = w.w and p.name_key = 'personal')`,
    `update skills set project_id = (select p.id from skill_projects p where p.workspace_owner_id = skills.owner_id and p.personal = 0
       order by p.created_at, p.id limit 1)
     where project_id = '' or project_id not in (select id from skill_projects p where p.workspace_owner_id = skills.owner_id)`,
    `update skill_credentials set project_id = (select p.id from skill_projects p where p.workspace_owner_id = skill_credentials.owner_id and p.personal = 0
       order by p.created_at, p.id limit 1)
     where project_id = '' or project_id not in (select id from skill_projects p where p.workspace_owner_id = skill_credentials.owner_id)`,
    `insert or ignore into skill_access_role_grants (role_id, workspace_owner_id, kind, target_id)
     select r.id, r.workspace_owner_id, 'skill', j.value from skill_access_roles r, json_each(r.policy, '$.skill_ids') j
     where json_valid(r.policy) and json_type(r.policy, '$.skill_ids') = 'array'`,
    `insert or ignore into skill_access_role_grants (role_id, workspace_owner_id, kind, target_id)
     select r.id, r.workspace_owner_id, 'credential', j.value from skill_access_roles r, json_each(r.policy, '$.credential_ids') j
     where json_valid(r.policy) and json_type(r.policy, '$.credential_ids') = 'array'`,
  ];
}

export function migrate(sql: SqlStorage): number {
  sql.exec(`create table if not exists vault_meta (key text primary key, value text not null)`);
  const current = Number(sql.exec(`select value from vault_meta where key = 'schema_version'`).toArray()[0]?.value ?? 0);
  for (let version = current; version < MIGRATIONS.length; version++) {
    for (const statement of MIGRATIONS[version]) {
      if (statement.startsWith("create table if not exists vault_meta")) continue;
      sql.exec(statement);
    }
    sql.exec(`insert into vault_meta (key, value) values ('schema_version', ?) on conflict (key) do update set value = excluded.value`, String(version + 1));
  }
  return MIGRATIONS.length;
}

export const MIGRATIONS: string[][] = [
  [
    `create table if not exists vault_meta (key text primary key, value text not null)`,
    `create table skill_users (
      owner_id text primary key, email text not null, name text not null default '',
      can_own integer not null default 0, created_at text not null, updated_at text not null)`,
    `create index skill_users_by_email on skill_users(email)`,
    `create table skill_sessions (
      id text primary key, owner_id text not null, workspace_id text not null default '',
      token_hash text not null unique, pending_only integer not null default 0,
      created_at text not null, expires_at text not null, revoked_at text)`,
    `create index skill_sessions_by_owner on skill_sessions(owner_id)`,
    `create table skills (
      id text primary key, owner_id text not null, name text not null, name_key text not null,
      summary text not null default '', content text not null default '', content_r2_key text,
      content_hash text not null default '', approved_at text, approved_by text not null default '',
      created_at text not null, updated_at text not null)`,
    `create index skills_by_owner_name on skills(owner_id, name_key)`,
    `create index skills_by_owner_updated_at on skills(owner_id, updated_at)`,
    `create table skill_api_keys (
      id text primary key, owner_id text not null, created_by text not null default '', name text not null,
      key_hash text not null unique, prefix text not null, scopes text not null,
      created_at text not null, expires_at text, revoked_at text)`,
    `create index skill_api_keys_by_owner_created_at on skill_api_keys(owner_id, created_at)`,
    `create table skill_credentials (
      id text primary key, owner_id text not null, name text not null, name_key text not null,
      summary text not null default '', secret_value text not null, created_at text not null, updated_at text not null)`,
    `create unique index skill_credentials_unique_owner_name on skill_credentials(owner_id, name_key)`,
    `create table skill_workspace_members (
      id text primary key, workspace_owner_id text not null, email text not null,
      invited_by text not null default '', role_id text not null default '', created_at text not null)`,
    `create unique index skill_workspace_members_unique on skill_workspace_members(workspace_owner_id, email)`,
    `create index skill_workspace_members_by_email on skill_workspace_members(email)`,
    `create table skill_workspace_invitations (
      id text primary key, workspace_owner_id text not null, email text not null,
      invited_by text not null default '', role_id text not null default '', created_at text not null,
      accepted_at text, rejected_at text)`,
    `create unique index skill_workspace_invitations_pending_unique on skill_workspace_invitations(workspace_owner_id, email)
      where accepted_at is null and rejected_at is null`,
    `create index skill_workspace_invitations_by_email on skill_workspace_invitations(email)`,
    `create table skill_access_roles (id text primary key, workspace_owner_id text not null, name text not null, policy text not null)`,
    `create index skill_access_roles_by_workspace on skill_access_roles(workspace_owner_id)`,
    `create table audit_events (
      id integer primary key autoincrement, at text not null, workspace_id text not null default '',
      actor_id text not null default '', actor_email text not null default '', via text not null default '',
      api_key_id text not null default '', action text not null, target_type text not null default '',
      target_id text not null default '', target_name text not null default '', outcome text not null default 'ok',
      detail text not null default '', ip text not null default '', user_agent text not null default '', cf_ray text not null default '')`,
    `create index audit_events_by_workspace_at on audit_events(workspace_id, at)`,
    `create index audit_events_by_at on audit_events(at)`,
  ],
  // v2: projects, relational role grants, skill feedback and workspace
  // settings. Existing items move to a "Whagons" project; every workspace
  // also gets its owner-only "Personal" project.
  [
    `create table skill_projects (
      id text primary key, workspace_owner_id text not null, name text not null, name_key text not null,
      personal integer not null default 0, created_at text not null, updated_at text not null)`,
    `create unique index skill_projects_unique_name on skill_projects(workspace_owner_id, name_key)`,
    `create unique index skill_projects_one_personal on skill_projects(workspace_owner_id) where personal = 1`,
    `alter table skills add column project_id text not null default ''`,
    `alter table skills add column word_count integer`,
    `alter table skill_credentials add column project_id text not null default ''`,
    `create index skills_by_project on skills(owner_id, project_id)`,
    `create index skill_credentials_by_project on skill_credentials(owner_id, project_id)`,
    `create table skill_access_role_grants (
      role_id text not null, workspace_owner_id text not null, kind text not null, target_id text not null,
      primary key (role_id, kind, target_id))`,
    `create index skill_access_role_grants_by_target on skill_access_role_grants(workspace_owner_id, kind, target_id)`,
    `create table skill_feedback (
      id text primary key, workspace_owner_id text not null, skill_id text not null, kind text not null,
      body text not null, status text not null default 'open', author text not null default '',
      author_id text not null default '', api_key_id text not null default '', skill_revision text not null default '',
      created_at text not null, resolved_at text, resolved_by text, note text not null default '')`,
    `create index skill_feedback_by_skill on skill_feedback(workspace_owner_id, skill_id, status)`,
    `create index skill_feedback_by_author on skill_feedback(workspace_owner_id, author_id, created_at)`,
    `create table skill_workspace_settings (
      workspace_owner_id text not null, key text not null, value text not null, updated_at text not null,
      primary key (workspace_owner_id, key))`,
    ...backfillStatements(),
  ],
  // v3: agent message board tables and idempotent backfill of board scopes
  // onto existing active API keys and custom access roles.
  [
    `create table board_threads (
      id text primary key,
      workspace_owner_id text not null,
      project_id text not null default '',
      subject text not null,
      kind text not null default 'handoff',
      status text not null default 'open',
      priority text not null default 'normal',
      repo text not null default '',
      branch text not null default '',
      pr_url text not null default '',
      skill_name text not null default '',
      author_id text not null,
      author_email text not null,
      author_via text not null,
      author_key_id text not null default '',
      author_key_name text not null default '',
      author_agent text not null default '',
      claimed_by_id text not null default '',
      claimed_by_email text not null default '',
      claimed_by_key_id text not null default '',
      claimed_by_key_name text not null default '',
      claimed_by_agent text not null default '',
      claimed_at text,
      claim_expires_at text,
      resolved_by text not null default '',
      resolved_at text,
      resolution_note text not null default '',
      message_count integer not null default 1,
      last_message_id text not null default '',
      last_message_at text not null,
      last_message_author text not null default '',
      last_message_preview text not null default '',
      seq integer not null default 0,
      created_at text not null,
      updated_at text not null)`,
    `create index board_threads_by_workspace_seq on board_threads(workspace_owner_id, seq)`,
    `create index board_threads_by_workspace_status_last on board_threads(workspace_owner_id, status, last_message_at desc)`,
    `create index board_threads_by_workspace_project on board_threads(workspace_owner_id, project_id, status)`,
    `create index board_threads_by_workspace_repo on board_threads(workspace_owner_id, repo, status)`,
    `create table board_messages (
      id text primary key,
      workspace_owner_id text not null,
      thread_id text not null,
      reply_to_id text not null default '',
      kind text not null default 'message',
      body text not null,
      author_id text not null,
      author_email text not null,
      author_via text not null,
      author_key_id text not null default '',
      author_key_name text not null default '',
      author_agent text not null default '',
      return_repo text not null default '',
      return_branch text not null default '',
      return_ref text not null default '',
      seq integer not null,
      created_at text not null)`,
    `create index board_messages_by_thread on board_messages(workspace_owner_id, thread_id, seq)`,
    `create index board_messages_by_author_at on board_messages(workspace_owner_id, author_id, created_at)`,
    `create index board_messages_by_key_thread_at on board_messages(workspace_owner_id, author_key_id, thread_id, created_at)`,
    `create table board_thread_targets (
      workspace_owner_id text not null,
      thread_id text not null,
      kind text not null,
      target_value text not null,
      display_label text not null default '',
      added_by_id text not null default '',
      added_at text not null,
      primary key (thread_id, kind, target_value))`,
    `create index board_thread_targets_lookup on board_thread_targets(workspace_owner_id, kind, target_value, thread_id)`,
    `create table board_reads (
      workspace_owner_id text not null,
      reader_key text not null,
      thread_id text not null,
      last_read_seq integer not null,
      read_at text not null,
      primary key (workspace_owner_id, reader_key, thread_id))`,
    `create index board_reads_by_thread on board_reads(workspace_owner_id, thread_id)`,
    `update skill_api_keys
      set scopes = case when trim(scopes) = '' then 'board:read' else scopes || ',board:read' end
      where revoked_at is null and (expires_at is null or expires_at > ${NOW})
        and ((',' || replace(scopes, ' ', '') || ',') like '%,skills:read,%'
          or (',' || replace(scopes, ' ', '') || ',') like '%,skills:write,%')
        and (',' || replace(scopes, ' ', '') || ',') not like '%,board:read,%'`,
    `update skill_api_keys
      set scopes = case when trim(scopes) = '' then 'board:write' else scopes || ',board:write' end
      where revoked_at is null and (expires_at is null or expires_at > ${NOW})
        and (',' || replace(scopes, ' ', '') || ',') like '%,skills:write,%'
        and (',' || replace(scopes, ' ', '') || ',') not like '%,board:write,%'`,
    `update skill_access_roles
      set policy = json_insert(policy, '$.scopes[#]', 'board:read')
      where json_valid(policy) and json_type(policy, '$.scopes') = 'array'
        and exists (select 1 from json_each(policy, '$.scopes') where value in ('skills:read', 'skills:write'))
        and not exists (select 1 from json_each(policy, '$.scopes') where value = 'board:read')`,
    `update skill_access_roles
      set policy = json_insert(policy, '$.scopes[#]', 'board:write')
      where json_valid(policy) and json_type(policy, '$.scopes') = 'array'
        and exists (select 1 from json_each(policy, '$.scopes') where value = 'skills:write')
        and not exists (select 1 from json_each(policy, '$.scopes') where value = 'board:write')`,
  ],
  // v4: rows created before this migration have no verified creator.
  [
    `alter table skill_credentials add column created_by text not null default ''`,
  ],
  // v5: pre-existing rows stay shared. Personal names belong to the creator.
  [
    `alter table skill_credentials add column visibility text not null default 'shared'
       check (visibility = 'shared' or (visibility = 'personal' and created_by <> ''))`,
    `drop index skill_credentials_unique_owner_name`,
    `create unique index skill_credentials_shared_name on skill_credentials(owner_id, name_key) where visibility = 'shared'`,
    `create unique index skill_credentials_personal_name on skill_credentials(owner_id, created_by, name_key) where visibility = 'personal'`,
  ],
  // v6: optional client hint on credential reads. Existing rows stay unlabeled.
  [
    `alter table audit_events add column client text not null default ''`,
    `alter table audit_events add column output_masked integer not null default 0`,
    `create index audit_events_by_workspace_id on audit_events(workspace_id, id)`,
  ],
];

// Tables carried in import/export bundles, plus the derived columns the vault
// adds on import.
export const DATA_TABLES = [
  "skill_users", "skill_sessions", "skills", "skill_api_keys", "skill_credentials",
  "skill_workspace_members", "skill_workspace_invitations", "skill_access_roles",
] as const;

// Tables added after the Gonvex bundle format. Exports carry them under
// bundle.vault so backups keep projects, grants, feedback and settings;
// imports without them are backfilled (backfillStatements).
export const VAULT_TABLES = [
  "skill_projects", "skill_access_role_grants", "skill_feedback", "skill_workspace_settings",
  "board_threads", "board_messages", "board_thread_targets", "board_reads",
] as const;
