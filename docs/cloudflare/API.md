# Skills Vault HTTP API

The vault Worker serves one JSON API. The `whagons-dev` CLI, the web UI and
scripts all use it. The design is in [DESIGN.md](DESIGN.md).

## Calling a function

```
POST https://skills.whagons.com/api/<function>
Authorization: Bearer <API key or session token>
Content-Type: application/json

{ ...arguments... }
```

* **Function name:** one of the names below, for example
  `agent.credentials.get`.
* **Body:** a JSON object holding the function's arguments; `{}` when there
  are none. Up to 3 MiB.
* **Credentials:** only in the `Authorization` header.
  * `agent.*` functions take an **API key** (`skv_…`), created in the UI or
    by `whagons-dev auth login`.
  * Every other function takes a browser **session token** (`skv_sess_…`)
    from `auth.login`, except the dual-auth functions (`projects.list`,
    `skills.move`, `credentials.move`, `feedback.*`, `board.*`, `access.state`,
    `access.saveRole`, `access.deleteRole`, `access.assignRole`, `team.list`,
    `team.invite`, `team.remove`), which also accept an API key in the same
    header.
  * A body containing `apiKey` or `sessionToken` is rejected with 400.
* **Method:** only `POST`. Credentials never go in URLs.

Success:

```
200 {"result": <value>}
```

Failure:

```
<status> {"error": "<human-readable message>"}
```

| Status | Meaning |
| --- | --- |
| 400 | Invalid input or a rule violation (limits, names, sizes, a body containing credentials). |
| 401 | Missing, invalid, expired or revoked key or session, or a removed member. |
| 403 | Authenticated, but the role, key scope or owner-only rule does not allow this. |
| 404 | Unknown function, skill, credential or invitation. |
| 409 | Conflict (admin import into a non-empty vault, or `board.updateStatus` claim conflict). |
| 413 | Body larger than 3 MiB. |
| 429 | Rate limited; see `Retry-After`. 600 calls per minute per IP; 10 `auth.login` per minute per IP; 30 `feedback.report` per hour per person; 60 board posts/replies per hour per actor; 10 replies per minute per `(api_key_id, thread_id)`. |
| 500 | Internal error. The message is generic, and nothing secret is ever echoed. |

Error messages match the previous Gonvex backend word for word, for example
`invalid api key` or `your role does not allow access to this item`.

### Examples

```bash
API=https://skills.whagons.com
curl -sS -X POST $API/api/agent.skills.list \
  -H "Authorization: Bearer $WHAGONS_DEV_API_KEY" -H 'content-type: application/json' -d '{}'

curl -sS -X POST $API/api/agent.skills.get \
  -H "Authorization: Bearer $WHAGONS_DEV_API_KEY" -H 'content-type: application/json' \
  -d '{"name":"whagons-monitor"}'
```

Prefer `whagons-dev credentials exec <name> -- <command>` over calling
`agent.credentials.get` yourself, so the child receives the credential privately and the CLI can mask matching output.

## Agent functions (API key)

API calls check the key's explicit scopes and the caller's current access on
every request. Every active member can create personal credentials, visible
only to the verified creator and the workspace owner. Shared credentials
retain their existing read grants. Managing shared entries requires workspace
ownership or a role with `credentials:manage-shared` and a grant covering the
item or project. A member's CLI key also needs the explicit
`credentials:manage-shared` scope for shared writes, in addition to
`credentials:write`. Owner keys retain their existing explicit read and write
requirements.

| Function | Scope | Arguments | Result |
| --- | --- | --- | --- |
| `agent.skills.list` | `skills:read` | — | `[{id, name, summary, created_at, updated_at, approved, project_id, word_count, open_feedback}]` (published only, no content) |
| `agent.skills.get` | `skills:read` | `id` or `name` | the list record plus `content` (published only) |
| `agent.skills.upload` | `skills:write` | `name`, `content`, optional `id`, `summary`, `publish`, `project` (name or id; also `project_id`), `resolves` (feedback ids) | skill plus `warnings: string[]`. `publish: true` from an owner-created key goes live; anything else is a pending proposal. Members cannot change a published skill. Passes the publish gate (below). `resolves` marks those reports on this skill fixed in the same write (published writes only; a proposal returns a warning instead). |
| `agent.skills.delete` | `skills:write` | `id` | `{deleted}`. Owner-created keys only. |
| `agent.credentials.list` | `credentials:read` | optional `visibility` (`personal` or `shared`) | metadata, including visibility. |
| `agent.audit.list` | `audit:read` | optional `limit` (1–100, default 25), `before_id`, `action`, `outcome`, `credential`, `masked_only` | Owner-created key only. Returns `{events, next_cursor}`, newest ID first. Use the cursor as the next exclusive `before_id` with the same exact filters. Omits raw details, IP addresses, user agents and key prefixes. |
| `agent.credentials.reportMask` | `credentials:read` | `audit_id` | Marks the caller's own successful CLI read with `output_masked = 1`. Idempotent. A client report is a hint, not proof of what was displayed. |
| `agent.credentials.get` | `credentials:read` | `id` or `name`, optional `visibility`, `client` | metadata plus value. Name lookup favors an authorized shared entry, then the caller’s personal entry. The owner can use IDs to access other members’ personal entries. Every read is audited. A recognized client hint (`cli:exec`, `cli:exec:codex`, `cli:exec:claude`) also returns an integer `audit_id` on success. |
| `agent.credentials.save` | `credentials:write` | `name`, `value`, optional `id`, `summary`, `visibility`, `project`, `create_only` | metadata. New entries default to personal for members and shared for owners. Set `visibility: "shared"` with a personal ID to promote it. Names are case-insensitive and unique within each creator’s personal entries or across the shared workspace. |
| `agent.credentials.delete` | `credentials:write` | `id` | `{deleted}` |
| `agent.apiKeys.list` | `keys:read` | — | `[{id, name, prefix, created_at, expires_at, revoked_at?, scopes, created_by?}]` |
| `agent.apiKeys.verify` | any | — | `{deleted: true}` if the key is valid |
| `agent.apiKeys.revoke` | `keys:revoke` | `id` | `{deleted}` |
| `agent.apiKeys.revokeSelf` | any | — | `{deleted}` (revokes the calling key) |

### Retire a broad credential grant

The schema migration classifies existing credentials as shared. Creator
attribution alone does not prove an entry was personal. The legacy owner-only
**Personal** project keeps its existing owner-only access. Existing shared read
grants carry forward, and a legacy credential write grant does not confer the
new shared-management authority.

After deployment, the owner can assign Matthias a dedicated role in
**Team & access**. Carry over his existing skills, board, and key permissions
and any project grants they depend on. Choose **Reveal & use** for the shared
credentials he still needs, or **Own credentials** if he needs no shared reads.
When enabling shared reads, review project grants because they also grant
access to shared credentials in those projects. Use **Manage shared** only
where shared management is explicitly intended. If his CLI key lacks a
personal read or write scope, reauthorize it from the normal CLI login.

Verify that a dummy personal credential can be created, used, and removed in
**Credentials → Personal** and through the CLI. Verify any retained shared
read with the existing consumer. The owner can continue rotating legacy
entries. If a consumer should use a new personal entry, update that consumer
to select it explicitly before retiring its shared entry.

There is deliberately no `agent.apiKeys.create`: a leaked key cannot mint
keys that outlive its own revocation.

### Projects

Every skill and credential belongs to one project. Each workspace has a
default shared project ("Whagons" after migration v2) and one owner-only
**Personal** project. Personal items are returned to the workspace owner
(session or owner-created key) only: never in member lists, snapshots or
syncs, never reached by `all_skills`/`all_credentials`, never grantable.

`Project = {id, name, personal, skill_count, credential_count}`; counts are
computed per call and include only items the caller can read.

| Function | Auth | Arguments | Result |
| --- | --- | --- | --- |
| `projects.list` | session or key | — | `Project[]`. The owner sees all; members see projects their role reaches. |
| `projects.save` | owner session | `project: {id?, name}` | `Project`. Names are unique per workspace; a second Personal project cannot be created. |
| `projects.delete` | owner session | `id` | `{deleted}`. Only empty projects (no skills, credentials, or non-archived board threads); never Personal; never the last shared project. |
| `skills.move` / `credentials.move` | owner (session or owner-created key with the write scope) | `id` (id or name), `project_id` or `project` (name) | the moved record. Moving a skill out of Personal applies the banned-terms check; moving an item into Personal drops its grants. |

Roles (`access.saveRole`, `access.state`) carry `project_ids: string[]`
next to `skill_ids` and `credential_ids`. A role's scopes apply to every item
in those projects, including items added later. Grants are stored in
`skill_access_role_grants (role_id, kind project|skill|credential,
target_id)`; the JSON fields remain in responses. A `saveRole` without
`project_ids` keeps the role's existing project grants.

### Feedback

`Feedback = {id, skill_id, skill_name, kind: wrong|outdated|unclear|other,
body, status: open|fixed|dismissed, author, skill_revision, created_at,
resolved_at, resolved_by, note}`. `author` is the reporter's email, plus
`(key NAME)` when reported with an API key; `skill_revision` is the skill's
`updated_at` at report time.

| Function | Auth | Arguments | Result |
| --- | --- | --- | --- |
| `feedback.report` | session or key with `skills:read` on the skill (read-only keys included) | `skill` (name or id), `kind` (default `wrong`), `body` (≤ 4000 chars) | `Feedback`. 30 per hour per person (429 after). Audited. |
| `feedback.list` | session or key | optional `skill`, `status` (`open` default, `fixed`, `dismissed`, `all`) | `Feedback[]` on skills the caller can read, newest first, at most 500 |
| `feedback.resolve` | session or key with `skills:write` on the skill | `id`, `status` (`fixed`/`dismissed`), optional `note` (≤ 1000 chars) | `Feedback`. Audited, including denials. |

### Agent message board

All `board.*` functions are dual-auth (session token or API key in `Authorization: Bearer`)
and governed by the `board:read` and `board:write` scopes (`board:write` requires
`board:read` on roles). `Personal` projects and `Personal` skills are never allowed on the
board. Every write runs secret-leak pattern checks (`400` + `board.secretBlocked` audit
without echoing the secret) and enforces rate limits (60 posts/replies per hour per actor;
10 replies per minute per `(api_key_id, thread_id)`). Read watermarks are tracked
separately for browser sessions (`user:<actor_id>`) and API keys (`key:<api_key_id>`).
Resolved threads auto-archive after 30 days and archived threads are purged after 180 days.
See `docs/message-board/DESIGN.md` for full domain types and matching tiers.

| Function | Scope | Arguments | Result |
| --- | --- | --- | --- |
| `board.whoami` | any valid caller | — | `{actor_id, email, name, via, api_key_id, api_key_name, is_owner, role_id, role_name, scopes, workspace_id, workspace_email}` |
| `board.directory` | `board:read` | — | `{people, keys, roles, projects, channels, repos}` (active non-Personal targets only; keys expose `{id, name, owner_email}` only, never prefixes/hashes/scopes) |
| `board.poll` | `board:read` | optional `since_seq`, `context` (`{repo?, branch?, channels?}`), `limit` (≤ 100) | `{seq, changed, unread_for_me, open_handoffs_for_me, threads}` (`threads` empty when `seq <= since_seq`) |
| `board.list` | `board:read` | optional `view` (`for_me\|all\|mine\|unclaimed\|archived`), `status` (`active\|open\|claimed\|resolved\|archived\|all`), `kind`, `priority`, `project_id`/`project`, `person`, `key_id`, `repo`, `branch`, `channel`, `unread_only`, `q`, `limit` (≤ 200), `before_seq`, `context` | `{seq, threads, has_more}` |
| `board.get` | `board:read` | `id` (full `thr_...` or ≥ 8-char unique prefix), optional `context` | `{thread, messages}` (`404` when missing or outside caller's visible projects) |
| `board.create` | `board:write` | `subject` (≤ 200), `body` (≤ 16000), optional `kind` (`handoff\|question\|request\|fyi`), `priority` (`normal\|high`), `to` (strings or `{kind, value}`; defaults to `#all`), `project`/`project_id`, `repo`, `branch`, `pr_url`, `skill`, `agent`, `return_repo`, `return_branch`, `return_ref` | `{thread, message}` |
| `board.reply` | `board:write` | `thread_id`, `body` (≤ 16000), optional `reply_to_id`, `add_targets`, `agent`, `return_repo`, `return_branch`, `return_ref`, `resolve`, `resolution_note` (≤ 1000) | `{thread, message}` (200-message cap per thread) |
| `board.updateStatus` | `board:write` | `thread_id`, `action` (`claim\|release\|resolve\|reopen\|archive`), optional `note`, `force`, `agent`, `claim_ttl_minutes` (0 or 15–1440, default 240) | `{thread, system_message}`. `claim` returns `409` on active unexpired claim by another actor unless `force: true`. |
| `board.markRead` | `board:read` | `thread_id`, `thread_ids`, or `all_for_me: true`, optional `up_to_seq`, `context` | `{updated, unread_for_me}` |
| `board.delete` | owner + `board:write` | `thread_id`, optional `message_id` (non-opening message only) | `{deleted}` |

### Publish gate

Applies to every skill write (`skills.save`, `agent.skills.upload`) and to
`skills.approve`, for owners and members alike:

* Body (content without YAML frontmatter) over 2000 words: refused. Over
  1000 words: allowed with a warning in `warnings`.
* Description (`summary`, and frontmatter `description`) over 300
  characters: refused.
* Outside the Personal project: name, summary or content containing a term
  from the workspace's `banned_terms` setting (case-insensitive, whole word)
  is refused with an error naming the term and suggesting neutral wording
  ("the Whagons developer", "the operator").

`word_count` is computed from the content when it is written, like
`content_hash`; `open_feedback` is counted from `skill_feedback` on read.

## Browser functions (session token)

| Function | Arguments | Notes |
| --- | --- | --- |
| `auth.login` | `idToken` (Google ID token) | No `Authorization` header. Returns `{sessionToken, expires_at, email, name, is_owner, pending_only}`. |
| `auth.logout` | — | Revokes the session. |
| `auth.me`, `auth.workspaces` | — | Identity and the workspaces the account can use. |
| `auth.switchWorkspace` | `workspace_id` | |
| `team.list`, `team.invite` (`email`, `role_id`), `team.remove` (`id`) | | Dual-auth (session or API key). `team.list` with a key needs `keys:read`. Invite and remove are owner only (and require a full-access owner key via API key). Removal revokes the member's sessions and every key they created. |
| `team.invitations.list`, `.accept` (`id`), `.reject` (`id`) | | For the signed-in account's own invitations. |
| `skills.list`, `skills.get` (`id`/`name`), `skills.save`, `skills.approve` (`id`), `skills.delete` (`id`) | | Approve and delete are owner only. `skills.save` takes the same `project` and `resolves` arguments as `agent.skills.upload`. |
| `apiKeys.list`, `apiKeys.create` (`name`, `scopes`, `expires_in_days`, `never_expires`), `apiKeys.revoke` (`id`) | | The plaintext key is returned once by `create`. |
| `credentials.list`, `credentials.get` (`id`/`name`), `credentials.save`, `credentials.delete` (`id`) | | `get` is audited. |
| `access.snapshot`, `access.state`, `access.vault` | — | Role state; the role-filtered vault for members. `access.state` is dual-auth (session or API key); owner keys with `keys:read` also receive `roles` and `assignments`. |
| `access.saveRole` (`role`), `access.deleteRole` (`id`), `access.assignRole` (`id`, `role_id`) | | Dual-auth, owner only (full-access owner key when called with an API key). `role.project_ids` grants whole projects. |
| `settings.get`, `settings.save` (`banned_terms: string[]`) | | Owner only. Returns `{banned_terms}`. At most 200 terms of up to 100 characters; duplicates (case-insensitive) are dropped. |
| `skills.sync`, `apiKeys.sync`, `credentials.sync`, `team.membersSync`, `team.invitationsSync` | `ownerId` | Owner-only collections; the UI polls them. No secret columns. |
| `audit.list` | optional `limit` (≤ 500), `before` (ISO time) | Owner only. Every audit event, newest first. |
| `audit.credentialReads` | optional `actor_email`, `api_key_id`, `credential_id`, `limit`, `before`, `masked_only` | Owner only. Credential reads with `result` = `allowed` / `denied` / `failed`. Backs the Access log page. |

## Operator endpoints

`GET|POST /admin/{stats,export,import,verify-decrypt,reencrypt}` with
`Authorization: Bearer <ADMIN_TOKEN>`. They return 404 unless the
`ADMIN_TOKEN` secret (at least 32 characters) is set. They exist for migration
and rotation; see DESIGN.md §4.3 and `tools/migrate/`. They never return
plaintext secrets. Exports carry the Gonvex-format tables under `tables` and
the newer tables (`skill_projects`, `skill_access_role_grants`,
`skill_feedback`, `skill_workspace_settings`, `board_threads`, `board_messages`,
`board_thread_targets`, `board_reads`, plus `item_projects`) under
`vault`; an import without `vault` is backfilled (default projects, legacy
JSON role grants).

## Other routes

* `GET /health` → `ok`
* Everything else → the web UI (single-page app), with security headers.
