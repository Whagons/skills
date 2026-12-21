# Whagons Skills Vault

Gonvex + React app at https://skills.whagons.com for storing Whagons-specific agent skills and project credentials behind server-verified Google login, with a plug-and-play CLI (`whagons-dev`) for agents.

> **Serverless backend in progress:** `worker/` holds a Cloudflare Workers backend for the vault (same functions over a plain HTTP API, no Gonvex dependency), and `whagons-dev` in this branch talks to it. See [`docs/cloudflare/DESIGN.md`](docs/cloudflare/DESIGN.md) and [`docs/cloudflare/API.md`](docs/cloudflare/API.md). Production still runs on Gonvex until the cutover runbook in the design is carried out.

## Quick start for agents (plug and play)

```bash
go install github.com/whagons/skills/cli/cmd/whagons-dev@latest
whagons-dev setup
```

That's it. On first use the CLI opens https://skills.whagons.com in the browser; sign in with Google and click **Authorize CLI**. The CLI receives a scoped one-year key and stores it itself in the private `~/.whagons-dev/config.json` file; a model does not need to copy or save it. `setup` then:

- stores signed canonical skills in `~/.whagons-dev/skills`,
- links them into the compatible agents detected on the machine,
- installs a lightweight login service that receives live vault changes with a periodic fallback, and
- enables a daily CLI self-update check.

Install every supported integration instead of only detected agents with:

```bash
whagons-dev setup --targets all
```

Every later command just works:

```bash
whagons-dev skills update                                        # refresh managed skills now
whagons-dev --update                                             # update the CLI now
whagons-dev credentials list                                     # see what secrets exist
whagons-dev credentials exec coolify-whagons -- node deploy.mjs  # inject a secret, never print it
```

Headless environments can skip the browser: create a key in the UI's API keys tab, then either hand it to the agent to persist —

```bash
printf '%s' "$KEY" | whagons-dev auth set-key --stdin   # validates against the vault, saves to config
```

The stdin flow keeps the key out of shell history. Avoid exporting long-lived keys into a broad parent environment. Agents cannot mint keys themselves; a human creates a scoped, expiring key in a Google-verified session and hands it over separately from setup text.

## Team workspaces

All data (skills, credentials, API keys) belongs to a **workspace**, owned by the Google account that created it. From the **Team** tab in the UI, the workspace owner can invite other Google emails. Invited members:

- do not receive an automatic email, so the owner copies and sends the sign-in instructions shown beside a pending invite,
- must use the exact Google email address entered by the owner,
- sign in with their own Google account and explicitly accept the invitation,
- receive the role selected by the owner, with access to selected skills and credentials,
- lose access immediately when removed (their active sessions and keys are revoked).

Login is allowed for accounts that are either invited members or covered by the runtime allowlist:

```bash
SKILLS_ALLOWED_EMAILS=you@example.com,teammate@example.com
SKILLS_ALLOWED_DOMAINS=whagons.com
SKILLS_LEGACY_OWNER_EMAIL=you@example.com
```

If neither `SKILLS_ALLOWED_EMAILS` nor `SKILLS_ALLOWED_DOMAINS` is set, only the built-in default owner account (`DEFAULT_ALLOWED_EMAIL` in `worker/src/context.ts`) can own a workspace; set the allowlist explicitly for any other deployment. `SKILLS_LEGACY_OWNER_EMAIL` claims pre-owner-migration rows for that Google user only. An allowlisted owner always lands in their own workspace; an invitation never silently redirects that account.

## Roles and permissions

In **Team & access**, choose **New role** and select the skills, projects, and shared credentials the role can access. **Reveal & use** grants shared reads. **Manage shared** also grants edits and deletions on selected items, and creation or promotion in granted projects. The workspace owner can manage all credentials.

### Personal and shared credentials

In the default workspace, open **Credentials → Personal → New personal credential**. Active members can create and manage their personal credentials. The workspace owner can see them too. **Credentials → Shared** shows the shared entries your role can use. Creating or promoting a shared credential, editing it, and deleting it require shared management authority even if you created it. Values stay masked until explicitly revealed or copied.

Run `whagons-dev auth login` and choose **Authorize CLI** in the same workspace. The CLI shows visibility in `credentials list`; use `--visibility personal` or `--visibility shared` to filter. For example:

```bash
whagons-dev credentials set NAME --visibility personal --value-stdin
whagons-dev credentials exec NAME --visibility personal -- <command>
whagons-dev credentials set NEW_NAME --id ID --value-stdin
whagons-dev credentials delete ID
```

With shared management authority, use the **Shared** tab to create an entry or **Promote to shared** when editing a personal entry. The CLI equivalents use `credentials set --visibility shared`, with the personal ID for a promotion. See the [role migration instructions](docs/cloudflare/API.md#retire-a-broad-credential-grant).

### Projects

Every skill and credential belongs to one project. Each workspace starts with a shared **Whagons** project (existing items were moved there by the v2 schema migration) and a **Personal** project. Items in the legacy owner-only **Personal** project stay owner-only and cannot be granted to a role. The **Personal** credentials tab uses per-member visibility within the default workspace. The owner's own keys still sync them.

A role can grant whole projects as well as individual items. A project grant covers items added to the project later; **All** covers every shared project but never Personal. Members see only projects their role reaches. The owner creates, renames and deletes (empty) projects and moves items between them; `whagons-dev projects list` and `whagons-dev skills move <skill> <project>` do the same from the CLI.

Select a role when inviting a Google account. Use the role selector beside an active member or pending invitation to change it. Changes also restrict previously created API keys on their next request. Members can create keys for their current role and their own credential access, and can always view and revoke their own keys. Separate permissions control viewing and revoking other workspace keys. Only the workspace owner can invite people, assign roles, or edit roles.

Existing memberships and pending invitations retain **Full access** during migration. New invitations require an explicit role choice. Full access is a built-in role; ownership and team administration remain with the owner. Assigned roles cannot be deleted until their members and pending invitations are reassigned.

Owners retain durable workspace sync. Members use permission-filtered snapshots refreshed every five seconds and after their own mutations. The server rejects member subscriptions to workspace-wide sync, and enforces resource grants for browser and CLI reads and writes. Previously downloaded content or copied secrets cannot be recalled by changing a role.

Deploy the backend schema and functions together with the frontend. `npx gonvex codegen` only updates local bindings; it does not deploy. The backend migration adds the role table and role IDs on memberships and invitations. Existing sync projections are unchanged, so this change does not require regenerating the durable sync SQL.

### Access tests

```bash
npm test
npm run build
GONVEX_SOURCE_ROOT=/path/to/gonvex bash scripts/test-backend.sh
```

Set `SKILLS_TEST_DATABASE_URL` to an empty disposable PostgreSQL database to run the integration cases. They cover filtered lists, ID/name lookups, invitation acceptance, cross-workspace access, key escalation, role downgrades, and member removal. The test creates tables and fixture rows, so never point it at a shared or production database.

## Local development

- `.env.local` contains the Gonvex runtime settings and project key. It is ignored by git and must remain mode `0600`.

```bash
npm install
npm run build
npm run gonvex:once   # sync gonvex/*.go and schema metadata to the runtime
npm run dev
```

Render the UI without a backend or Google sign-in (dev only, synthetic data; add `?mock_user=member|pending|signedout` or `?mock_legacy=1` to the URL):

```bash
npm run dev:mock
```

Run on a specific local port:

```bash
npm run vite -- --host 127.0.0.1 --port 5175 --strictPort
```

`SKILLS_GOOGLE_CLIENT_ID` is optional on the runtime because the Whagons web client id is the built-in default. Configure the frontend with the same Google OAuth client id:

```bash
VITE_GOOGLE_CLIENT_ID=...
```

Seed local custom skills from `~/.codex/skills` and `~/.agents/skills`:

```bash
WHAGONS_SKILLS_API_KEY=skv_... node scripts/seed-local-skills.mjs
```

Import selected local credentials into the vault without printing secret values:

```bash
WHAGONS_SKILLS_API_KEY=skv_... node scripts/import-local-credentials.mjs
```

By default this imports `coolify-whagons`, `coolify-gabrielmalek`, `digitalocean`, `cloudflare`, and `cloudflare-r2-whagons-backups` from `~/.secrets/keys.json`. Override with:

```bash
SKILLS_CREDENTIAL_IMPORT_FILE=/path/to/keys.json \
SKILLS_CREDENTIAL_IMPORT_NAMES=coolify-whagons,cloudflare \
WHAGONS_SKILLS_API_KEY=skv_... \
node scripts/import-local-credentials.mjs
```

### Durable sync storage (production)

The vault UI renders skills, API keys, credentials, and team rows from Gonvex sync collections (`gonvex/syncs.go`). Those collections need the runtime's durable change log (`_gonvex_sync_clock`, `_gonvex_sync_changes`, per-table triggers) inside the project database. The runtime only installs that storage while applying *tenant* schemas; every vault table is a tenant table and this single-mode project has no tenant targets, so the runtime never installs it and every sync subscribe fails with `relation "_gonvex_sync_clock" does not exist` (a black screen after login).

`scripts/install-sync-storage.sql` is the idempotent install, generated from the runtime's own `schema/sync.go`. Re-generate and re-apply it whenever a sync definition changes its table, key, or projected columns; verify with `select to_regclass('public._gonvex_sync_clock')`.

## Auth model

The UI uses Google Identity Services. The browser sends a Google ID token to the Gonvex backend, which verifies it against `https://oauth2.googleapis.com/tokeninfo` (audience, verified email) before creating a session. Sessions store both who logged in and which workspace they access; invited members resolve to the inviter's workspace.

Google-only: there is no password login.

Agents do not use Google directly. They use a scoped API key created in the UI or via the CLI browser flow. UI-created keys can expire after 7, 30, 90, or 365 days, or explicitly be created without an expiration; CLI browser-flow keys expire after 365 days. Agents call these functions:

- `agent.skills.list` / `get` / `upload` / `delete` (lists are metadata-only; `get` returns content)
- `agent.apiKeys.list` / `revoke`
- `agent.credentials.list` / `get` / `save` / `delete`
- `projects.list`, `feedback.report` / `list` / `resolve`, `skills.move` (these accept a session token or an API key)

There is deliberately no `agent.apiKeys.create`: a leaked API key cannot mint replacement keys that survive its own revocation. New keys only come from a Google-verified session (UI or CLI browser flow).

Keys record their creator, scopes, and expiration. Removing a member revokes every key they created.

Workspace skills are global: every developer's agents install them. Only the workspace owner changes them. An upload with `publish: true` from a key the owner created goes live immediately, with no UI approval. Members can only propose new skills; proposals stay out of agent reads until the owner publishes them, and members cannot change or delete a published skill from the CLI or the UI. Older CLIs, which omit `publish`, still create pending uploads.

#### Publishing rules

Every skill write passes two gates.

1. **Vault (server side, every caller and client):** a body over 2000 words is refused and over 1000 words returns a warning; a description (summary or frontmatter `description`) over 300 characters is refused. Outside the Personal project, a skill whose name, description or body contains one of the workspace's **banned terms** (whole word, case-insensitive) is refused with a request to use neutral wording such as "the Whagons developer" or "the operator". The owner keeps the list in workspace settings (`settings.get` / `settings.save {banned_terms}`); nothing is hardcoded.
2. **`whagons-dev skills publish` (CLI):** lints the added lines, then has Claude Code or Codex review the change. The reviewer blocks filler, contradictions with other skills or AGENTS.md/CLAUDE.md, and **skills that cover more than one job**: a skill does one job an agent would look up on its own. One that bundles deploys, DNS, SSH hosts and other unrelated domains is rejected with the separate jobs named and a suggested split. It also flags a description without a clear trigger (when to use the skill) or boundary ("excludes …", "use X instead").

#### Feedback

An agent that finds a skill wrong, outdated or unclear and cannot edit it reports it: `whagons-dev skills report <name> [--kind wrong|outdated|unclear|other] "what is wrong, with evidence"` (or `-` to read the text from stdin). Any key that can read the skill may report, read-only keys included; reports are rate limited to 30 per hour per person and audited. Anyone with edit access on the skill lists reports (`skills feedback`), dismisses or fixes them (`skills resolve <id> [--dismiss] [--note TEXT]`), or closes them by publishing the fix with `skills publish … --resolves <id>,<id>`. Skill records carry `open_feedback` and `word_count`.

A session or API key can only read and mutate rows in its own workspace. Credential values are only returned through `agent.credentials.get` / `credentials.get` — never in lists. Do not print credential values in logs or chat.

### Encryption at rest

Set `SKILLS_SECRET_KEY` to exactly 32 random bytes encoded as 64 hex characters or base64. Credential operations fail closed when it is missing or malformed. AES-256-GCM ciphertext is bound to its workspace and credential ID. Existing plaintext and `encv1` rows are migrated to `encv2` when read.

For rotation, set the new key in `SKILLS_SECRET_KEY` and temporarily list old keys in comma-separated `SKILLS_SECRET_KEY_PREVIOUS`. Reads made with a previous key are immediately re-encrypted with the current key. Remove previous keys after all rows have migrated.

This workspace keeps the current operator-side rotation copy in the ignored `.skills-vault-password` file with mode `0600`; it is also excluded from Docker build contexts. Never print or commit that file.

### CLI authorization flow

`whagons-dev` starts a loopback HTTP server on `127.0.0.1`, opens the vault with `?cli_callback=...&cli_state=...`, and waits. After Google login the UI validates the exact callback shape, mints a 365-day CLI key, and sends a state-bound JSON `POST`. The listener permits only the exact vault origin and the key never appears in a URL or browser history. The CLI verifies the key before atomically saving it to a mode-`0600` config file. If delivery or verification fails, the new key is revoked or discarded.

## CLI reference

Install from a checkout:

```bash
cd cli
go install ./cmd/whagons-dev
```

Or directly:

```bash
go install github.com/whagons/skills/cli/cmd/whagons-dev@latest
```

Commands:

```bash
whagons-dev setup [--targets all|codex,t3,claude,antigravity,cursor,opencode] [--no-startup]
whagons-dev --update
whagons-dev update
whagons-dev self-update
whagons-dev version

whagons-dev startup install
whagons-dev startup status
whagons-dev startup remove
whagons-dev daemon [--interval 1m] [--once]

whagons-dev auth login [--app-url https://skills.whagons.com/]
printf '%s' "$KEY" | whagons-dev auth set-key --stdin
whagons-dev auth status
whagons-dev auth logout

whagons-dev skills list
whagons-dev skills get whagons-monitor --output ./SKILL.md
whagons-dev skills copy whagons-monitor
whagons-dev skills publish ./my-skill/SKILL.md   # live for every developer within seconds
whagons-dev skills publish ./my-skill/SKILL.md --resolves fb_1,fb_2 --project Infra
whagons-dev skills report whagons-monitor --kind outdated "the dashboard moved to /status (curl shows 404)"
whagons-dev skills feedback [--skill whagons-monitor] [--all]
whagons-dev skills resolve <feedback-id> [--dismiss] [--note TEXT]
whagons-dev skills move whagons-monitor Infra
whagons-dev projects list
whagons-dev skills sync ./skills
whagons-dev skills install [--targets all|codex,t3,claude,antigravity,cursor,opencode]
whagons-dev skills update
whagons-dev skills status
whagons-dev skills install-codex [--dir DIR]
whagons-dev skills update-codex [--dir DIR]
whagons-dev skills delete <name-or-id>

whagons-dev api-keys list
whagons-dev api-keys revoke <id>

whagons-dev credentials list
printf '%s' "$SECRET_JSON" | whagons-dev credentials set coolify-whagons --summary "Coolify token" --value-stdin
whagons-dev credentials exec coolify-whagons -- node ./scripts/deploy.mjs
whagons-dev credentials delete <id>
```

`credentials exec` writes the credential to a temporary mode-`0600` file, exposes its path as `WHAGONS_CREDENTIAL_FILE` and `<NAME>_FILE`, and deletes it after the child exits. The child receives a minimal non-secret environment. Use `--inherit-env NAME[,NAME...]` for additional non-secret variables, `--via stdin` for stdin delivery, or the explicit compatibility mode `--via env` for flattened credential variables.

#### Output masking and access history

Keep credential values inside the child. Let the program read the private file
or its environment directly. Avoid shell tracing, verbose authentication logs,
printing entire API responses and passing credentials in command arguments.

`whagons-dev credentials exec` filters stdout and stderr automatically before
forwarding them. It replaces the exact credential, JSON string values, long
integer codes and common multiline and escaped forms with `[REDACTED]`.
This applies to pipes too. Perform intentional handoffs inside the child.
Matching bytes in binary streams and short, ordinary strings can be replaced.
Piped output may affect interactive programs. This does not cover arbitrary
encodings, other credentials returned by a service, file writes or screenshots.

The owner can filter **Access log** by **Masked output only**. A matching CLI
reports just the audit row ID to a compatible server. No command, environment
values or output samples are submitted. A missing flag is inconclusive if
offline, using an older CLI, or already masking inside the child.

For terminal access, use **API keys** to create a short-lived owner key with
only **Read workspace audit metadata** selected. Supply it through your secret
manager for this invocation. Regular CLI login does not request this scope.

```sh
whagons-dev audit list --masked
whagons-dev audit list --action credential.read --outcome denied
whagons-dev audit list --limit 25 --json
```

Actor and API key are authenticated. CLI, Codex and Claude labels are hints
based on the calling environment. Use separate named keys for separate devices.


### Progressive disclosure

Put the trigger, permission boundaries, required checks, and common decisions in `SKILL.md`. Give each optional procedure a relative path, a condition for reading it and a heading for people using the single-file version. For example, “If verification fails, read `references/recovery.md` (Recovery in single-file copies).”

```sh
whagons-dev skills get deploy --dir ./staged-deploy
# Edit the entry and its supporting files outside the managed store.
whagons-dev skills publish ./staged-deploy --id <existing-id>
whagons-dev skills get deploy --file SKILL.md
whagons-dev skills get deploy --file references/recovery.md
```

The export directory must be new. Directory publishing reads only a root `SKILL.md` and up to 64 referenced UTF-8 text files directly under `references/`, `assets/` or `scripts/`. Use lowercase ASCII letters, digits, underscores and hyphens, start with a letter or digit and use a single extension. Links, nested directories, Windows device names, additional entries and binary files are rejected. Bundle text uses LF and a final newline. Sync writes scripts as ordinary files and never runs them. Review them before using an interpreter. Keep caches and generated outputs outside managed directories.

The API, editor, clipboard, and plain `skills get` retain the whole Markdown source. This lets older clients use the appendices inline. The complete document passes the same review, word and byte limits, approval, access controls and versioning as any other skill. A single-file publisher can append files in this form after the main instructions. The marker prefix `<!-- whagons:` is reserved.

```md
For failed verification read references/recovery.md (Recovery in single-file copies).

<!-- whagons:file references/recovery.md -->
## Recovery

Check which release is running before retrying.
<!-- whagons:end -->
```

Publish the **directory** after editing an unpacked skill. Passing just the extracted entry can lose its supporting files. Bulk `skills sync` is for complete single-file sources. To intentionally remove all resources, publish a directory containing only the revised entry. Update the CLI and its daemon together before editing bundles. An old daemon can interpret an unpacked bundle as locally changed.

#### Control discovery locally

```sh
whagons-dev skills hide agents deploy
whagons-dev skills status
whagons-dev skills show agents deploy
```

Use an installed target and installed skill directory names. All skills are visible by default. Hiding removes only managed links or unchanged copies from that target. The signed store stays current, and `skills list` and `get` still work within the caller's Vault permissions. Codex and T3 share `agents`. Clients that scan multiple roots may still see the skill through another integration or a user-owned alias. Refresh the client catalog after changes. This setting has no effect on other machines or workspace roles.

### Managed skills and integrations

The canonical store is `~/.whagons-dev/skills/<skill-name>/`. Each skill has a secret-key-authenticated `.whagons-managed.json` ownership marker. A sync will only overwrite or delete a directory when that signature is valid and the complete local file set, including each resource path and its contents, still matches its recorded hash. Locally modified and unsigned directories are preserved and reported.

The CLI creates one link per managed skill, never replaces an existing user-owned skill, and removes links and canonical directories when the corresponding vault skill is deleted. On Windows it falls back to directory junctions when ordinary symlinks are unavailable.

Supported targets:

- `codex`, `t3`, and `agents` use the portable `~/.agents/skills` directory. Current Codex, T3 Code, Cursor, and OpenCode understand this Agent Skills location.
- `claude` uses `~/.claude/skills`.
- `antigravity` (`agy` alias) uses `~/.gemini/config/skills` (shared global discovery directory for Antigravity App, CLI, IDE, and T3 Code Antigravity). Skills are synced as signed managed copies rather than symlinks into `~/.whagons-dev/skills` so Antigravity's file-read boundary can read them.
- `cursor` explicitly uses `~/.cursor/skills` when that native path is preferred.
- `opencode` explicitly uses `~/.config/opencode/skills` when that native path is preferred.

`--targets all` selects the portable Agent Skills directory plus Claude and Antigravity. This covers every supported tool without making Cursor or OpenCode discover duplicate copies.

`skills install-codex` and `skills update-codex` remain compatibility aliases for the portable Codex/T3 target. A supplied legacy `--dir` is treated as a custom linked target.

### Background synchronization and CLI updates

`setup` registers a per-user service through systemd on Linux, a LaunchAgent on macOS, or Task Scheduler on Windows. The daemon checks vault skill metadata every 20 seconds and syncs when it changes, so approved edits and deletions arrive within about 20 seconds; it re-downloads everything at least every 30 minutes as a safety net. It does not expose credentials or run as root.

The daemon checks once per day for a new CLI and runs the same safe updater exposed as `whagons-dev --update`. The current updater uses the official Go module, so Go must remain installed and available on `PATH`. Disable background registration with `setup --no-startup`, disable automatic CLI updates with `setup --no-auto-update`, or remove the service with `startup remove`.

Environment overrides: `WHAGONS_DEV_API_KEY`, `WHAGONS_DEV_API_URL` (vault API endpoint; defaults to the app URL's origin), `WHAGONS_DEV_APP_URL`, `WHAGONS_DEV_CONFIG`, `WHAGONS_DEV_SKILLS_DIR` (the legacy `WHAGONS_SKILLS_*` names still work). The CLI calls `POST <api>/api/<function>` with the API key in the `Authorization` header. Config from the old `whagons-skills` CLI at `~/.whagons-skills/config.json` is read automatically if the new path does not exist.

## Agent bootstrap

The UI has a **Copy agent setup** button in the API keys tab. It copies a self-contained handoff with installation and safe credential rules, but never embeds a live API key. Transfer a manually created key separately through a secure channel.
