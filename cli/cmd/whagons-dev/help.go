package main

import (
	"fmt"
	"strings"
)

var helpGroups = map[string]bool{
	"auth": true, "skills": true, "api-keys": true, "audit": true, "credentials": true, "startup": true, "projects": true, "roles": true, "team": true, "board": true, "msg": true,
}

// handleHelpRequest resolves help before command dispatch, so asking for help
// never starts browser authentication or opens a network connection.
func handleHelpRequest(args []string) (bool, error) {
	if len(args) == 0 {
		return true, printHelp(nil)
	}
	if args[0] == "help" {
		return true, printHelp(args[1:])
	}
	if args[0] == "-h" || args[0] == "--help" {
		return true, printHelp(nil)
	}
	if len(args) == 1 && helpGroups[args[0]] {
		return true, printHelp(args)
	}
	if len(args) >= 2 && args[1] == "help" {
		return true, printHelp(append([]string{args[0]}, args[2:]...))
	}
	for index, arg := range args {
		if arg != "-h" && arg != "--help" {
			continue
		}
		path := args[:index]
		if len(path) > 2 {
			path = path[:2]
		}
		return true, printHelp(path)
	}
	return false, nil
}

func normalizeHelpTopic(parts []string) string {
	clean := make([]string, 0, len(parts))
	for _, part := range parts {
		if part = strings.ToLower(strings.TrimSpace(part)); part != "" {
			clean = append(clean, part)
		}
	}
	if len(clean) > 0 && clean[0] == "msg" {
		clean[0] = "board"
	}
	topic := strings.Join(clean, " ")
	switch topic {
	case "--update", "self-update":
		return "update"
	case "api", "keys":
		return "api-keys"
	case "env", "config":
		return "environment"
	case "target", "agents":
		return "targets"
	}
	return topic
}

func printHelp(parts []string) error {
	topic := normalizeHelpTopic(parts)
	if topic == "" {
		fmt.Print(rootHelp)
		return nil
	}
	page, ok := helpPages[topic]
	if !ok {
		fmt.Print(helpTopics)
		return fmt.Errorf("unknown help topic %q", topic)
	}
	fmt.Print(page)
	return nil
}

const rootHelp = `whagons-dev — Whagons developer CLI for the Skills Vault

Downloads approved team skills from https://skills.whagons.com, installs them
for local coding agents, and safely provides project credentials to commands.

Quick start
  go install github.com/whagons/skills/cli/cmd/whagons-dev@latest
  whagons-dev setup

SKILLS & AGENTS
  setup          Configure this computer
  skills         List, publish, install, and update skills
  startup        Manage background skill synchronization
  daemon         Run synchronization directly
  projects       List the projects that group skills and credentials

SECRETS & ACCESS
  auth           Log in, check status, or log out
  credentials    List, store, or inject credentials
  api-keys       List or revoke API keys
  audit          Review workspace audit events (owner only)
  roles          Inspect or manage access roles and grants
  team           List, invite, assign roles to, or remove team members
  board          Async message board for developers and agents (alias: msg)

CLI
  update         Update whagons-dev
  version        Print the installed version
  help           Show help

  whagons-dev help <topic>    Group or command help
  whagons-dev help all        Complete command list

If a skill is wrong or outdated and you cannot edit it, report it:
  whagons-dev skills report <name> "what is wrong, and the evidence"

Secrets are not printed by default. Managed sync never overwrites an existing
user-owned skill directory.
`

const helpTopics = `Available help topics

  setup  update  startup  daemon  auth  skills  projects  api-keys  credentials
  audit  roles  team  board  targets  environment  examples  version  all

Use: whagons-dev help <topic>
     whagons-dev help <group> <command>
`

const skillsHelp = `SKILL COMMANDS

  whagons-dev skills list
  whagons-dev skills get <name-or-id> [--file PATH] [--output FILE] | --dir NEW_DIR
  whagons-dev skills copy <name-or-id>
  whagons-dev skills publish <SKILL.md|DIR> [--name NAME] [--id ID] [--summary TEXT]
      [--resolves ID,ID] [--project NAME]
  whagons-dev skills report <name> [--kind wrong|outdated|unclear|other] <text...>
  whagons-dev skills report <name> [--kind KIND] -        (text from stdin)
  whagons-dev skills feedback [--skill NAME] [--all]
  whagons-dev skills resolve <id> [--dismiss] [--note TEXT]
  whagons-dev skills move <skill> <project>
  whagons-dev skills sync [DIR]
  whagons-dev skills install [--targets all|LIST]
  whagons-dev skills update
  whagons-dev skills status
  whagons-dev skills hide TARGET NAME...
  whagons-dev skills show TARGET NAME...
  whagons-dev skills adopt <name>... | --all
  whagons-dev skills delete <name-or-id>

Compatibility
  whagons-dev skills install-codex [--dir DIR]
  whagons-dev skills update-codex [--dir DIR]

Progressive disclosure
  Publish a directory with SKILL.md and referenced text files directly in
  references/, scripts/ or assets/. Mention each path in the entry. Sync
  installs these separately. Use get --file SKILL.md for just the entry,
  --file references/example.md for one guide, --dir to edit the whole
  bundle, or plain get for readable single-file Markdown. Scripts never
  run on sync. Hide/show affects one installed integration on this machine.
  Codex and T3 share the agents target. Hidden skills remain available
  through skills list and get.

Publishing replaces the skill for every developer within seconds. A gate
runs first: it diffs against the published version, rejects filler and
repeated lines, and has Claude Code or Codex (or WHAGONS_DEV_REVIEW_COMMAND)
block slop and contradictions with other skills and AGENTS.md/CLAUDE.md.
Only the workspace owner's key publishes; other keys submit pending
proposals and cannot change published skills. "upload" is an alias.

The vault also checks every publish: a body over 2000 words or a description
over 300 characters is refused (over 1000 words warns), and outside the
Personal project the workspace's banned terms are refused. The reviewer
blocks a skill that bundles unrelated jobs, or whose description has no
clear trigger or "use X instead" boundary.

Feedback
  When a skill is wrong, outdated or unclear and you cannot edit it, report
  it with "skills report" (any key that can read the skill, read-only keys
  included). Say what is wrong and the evidence (command output, file path).
  Maintainers list open reports with "skills feedback", fix the skill and
  publish with --resolves ID to close them, or "skills resolve" them.

Projects
  Skills and credentials belong to projects ("whagons-dev projects list").
  Roles can grant whole projects. The owner's Personal project is never
  shared. "skills move" is owner only.
`

const projectsHelp = `PROJECT COMMANDS

  whagons-dev projects list
  whagons-dev skills move <skill> <project>

Lists the projects your key can see, with counts of the skills and
credentials in each that you can read. Members see only projects their role
reaches; the owner's Personal project is never shown to members. Create,
rename and delete projects in the Skills Vault (owner only).
`

const authHelp = `AUTH COMMANDS

  whagons-dev auth login [--app-url URL] [--name TEXT]
  whagons-dev auth set-key --stdin
  whagons-dev auth status
  whagons-dev auth logout [--local-only]

Browser login saves a one-year scoped key in ~/.whagons-dev/config.json. Use
--name to customize the API key name (defaults to the local hostname). Use
set-key with stdin for headless environments so keys do not enter shell history.
`

const credentialsHelp = `CREDENTIAL COMMANDS

  whagons-dev credentials list [--visibility personal|shared]
  whagons-dev credentials set <name> [--summary TEXT] [--id ID]
                                  [--visibility personal|shared] [--project PROJECT] --value-stdin
  whagons-dev credentials delete <id>
  whagons-dev credentials exec <name-or-id> [--by-id] [--visibility personal|shared]
                                   [--via file|stdin|env] [--prefix PREFIX]
      [--inherit-env NAME[,NAME...]] -- <command> [args...]

Exec uses a temporary private file by default and sets WHAGONS_CREDENTIAL_FILE.
Use --via stdin when appropriate. The --via env option is for compatibility.
Exec pipes child stdout and stderr and masks matching credential strings.
Pass secrets inside the child. Avoid full-screen terminal apps.
`

const apiKeysHelp = `API KEY COMMANDS

  whagons-dev api-keys list
  whagons-dev api-keys revoke <id>

Create new keys through a Google-verified session in the Skills Vault.
`

const auditUsage = `  whagons-dev audit list [--limit N] [--before-id ID] [--action ACTION]
      [--credential NAME] [--outcome ok|denied|error] [--masked] [--json]
`

const auditHelp = `AUDIT COMMANDS

` + auditUsage + `
Use a workspace owner key with the explicit audit:read scope. Browser login
does not request that scope. To leave your usual CLI key in place, use
WHAGONS_DEV_API_KEY for this invocation only.

Events are newest first. Filters match exactly. Use --limit 1 to 100 (default
25), then pass next_cursor to --before-id with the same filters. Credential
events show whether the vault allowed access. They do not record what a
command did afterward. Client labels are self-reported hints. --masked shows
reads where the CLI reported masking output. No output samples are sent.

  whagons-dev audit list --action credential.read --outcome denied
`

const rolesHelp = `ROLE COMMANDS

  whagons-dev roles list
  whagons-dev roles show [<role-name-or-id>]
  whagons-dev roles create <name> [--description TEXT] [--scope SCOPE]
      [--skill NAME] [--credential NAME] [--project NAME]
      [--all-skills] [--all-credentials]
  whagons-dev roles grant <role> [--scope SCOPE] [--skill NAME]
      [--credential NAME] [--project NAME] [--all-skills] [--all-credentials]
  whagons-dev roles revoke <role> [--scope SCOPE] [--skill NAME]
      [--credential NAME] [--project NAME] [--all-skills] [--all-credentials]
  whagons-dev roles delete <role>

Members see their own effective role. Workspace owners with a full-access key
can list all roles, create or delete custom roles, and grant or revoke skills,
credentials, projects, and scopes. Granting a skill or credential adds the
matching read scope automatically.
`

const teamHelp = `TEAM COMMANDS

  whagons-dev team list
  whagons-dev team invite <email> --role <role-name-or-id>
  whagons-dev team assign <member-id-or-email> <role-name-or-id>
  whagons-dev team remove <member-id-or-email>

Workspace owners with a full-access key can list active members and pending
invitations with their roles, invite members, reassign roles, or remove
members (which immediately revokes their sessions and API keys).
`

const boardHelp = `BOARD COMMANDS (alias: msg)

  whagons-dev board inbox [--unread] [--all] [--kind KIND] [--repo REPO]
      [--branch BRANCH] [--project NAME] [--cached] [--no-git] [--json]
  whagons-dev board list [--view for_me|all|mine|unclaimed|archived]
      [--status STATUS] [--kind KIND] [--person EMAIL] [--key NAME]
      [--repo REPO] [--project NAME] [--channel NAME] [--q TEXT]
      [--limit N] [--json]
  whagons-dev board show <thread-id> [--mark-read] [--json]
  whagons-dev board post <subject> [--to TARGET,...] [--kind handoff|question|request|fyi]
      [--priority normal|high] [--project NAME] [--repo REPO] [--branch BRANCH]
      [--pr URL] [--skill NAME] [--agent LABEL] [--return-ref REF] [--no-git]
      [--body TEXT | --body-file FILE | -] [--json]
  whagons-dev board reply <thread-id> [--reply-to MSG_ID] [--to TARGET,...]
      [--agent LABEL] [--return-ref REF] [--no-git] [--resolve] [--note TEXT]
      [--json] <text... | ->
  whagons-dev board claim <thread-id> [--agent LABEL] [--ttl 4h] [--force] [--json]
  whagons-dev board release <thread-id> [--note TEXT] [--json]
  whagons-dev board resolve <thread-id> [--note TEXT] [--json]
  whagons-dev board reopen <thread-id> [--note TEXT] [--json]
  whagons-dev board archive <thread-id> [--json]
  whagons-dev board ack <thread-id>... | --all-for-me [--json]
  whagons-dev board watch [--thread ID | --for-me] [--kind KIND]
      [--interval 5s] [--timeout 30m] [--once] [--json]
  whagons-dev board hook [--format text|json] [--no-git]
  whagons-dev board whoami [--json]
  whagons-dev board directory [--json]

Asynchronous message board for developers, machines, and coding agents.
Git repo and branch are detected automatically unless --no-git is passed.
Use 'board hook' or 'board inbox --cached' to read the daemon's local inbox
cache without making a network request. Never paste raw secrets into board
messages; reference the vault credential name instead.
`

const startupHelp = `STARTUP COMMANDS

  whagons-dev startup install
  whagons-dev startup status
  whagons-dev startup remove

Uses a systemd user service on Linux, LaunchAgent on macOS, or Task Scheduler
on Windows. It runs as the current user, not root.
`

const fullReference = `ALL COMMANDS

  whagons-dev setup [--targets LIST] [--no-startup] [--interval DURATION]
      [--no-auto-update]
  whagons-dev update
  whagons-dev self-update
  whagons-dev --update
  whagons-dev version
  whagons-dev help [topic [command]]

  whagons-dev startup install
  whagons-dev startup status
  whagons-dev startup remove
  whagons-dev daemon [--interval DURATION] [--once] [--no-self-update]

  whagons-dev auth login [--app-url URL] [--name TEXT]
  whagons-dev auth set-key --stdin
  whagons-dev auth status
  whagons-dev auth logout [--local-only]

  whagons-dev skills list
  whagons-dev skills get <name-or-id> [--file PATH] [--output FILE] | --dir NEW_DIR
  whagons-dev skills copy <name-or-id>
  whagons-dev skills publish <SKILL.md|DIR> [--name NAME] [--id ID] [--summary TEXT]
      [--resolves ID,ID] [--project NAME]
  whagons-dev skills report <name> [--kind wrong|outdated|unclear|other] <text...|->
  whagons-dev skills feedback [--skill NAME] [--all]
  whagons-dev skills resolve <id> [--dismiss] [--note TEXT]
  whagons-dev skills move <skill> <project>
  whagons-dev skills sync [DIR]
  whagons-dev skills install [--targets all|LIST]
  whagons-dev skills update
  whagons-dev skills status
  whagons-dev skills hide TARGET NAME...
  whagons-dev skills show TARGET NAME...
  whagons-dev skills adopt <name>... | --all
  whagons-dev skills install-codex [--dir DIR]
  whagons-dev skills update-codex [--dir DIR]
  whagons-dev skills delete <name-or-id>

  whagons-dev projects list

  whagons-dev api-keys list
  whagons-dev api-keys revoke <id>

` + auditUsage + `
  whagons-dev roles list
  whagons-dev roles show [<role-name-or-id>]
  whagons-dev roles create <name> [--description TEXT] [--scope SCOPE]
      [--skill NAME] [--credential NAME] [--project NAME]
      [--all-skills] [--all-credentials]
  whagons-dev roles grant <role> [--scope SCOPE] [--skill NAME]
      [--credential NAME] [--project NAME] [--all-skills] [--all-credentials]
  whagons-dev roles revoke <role> [--scope SCOPE] [--skill NAME]
      [--credential NAME] [--project NAME] [--all-skills] [--all-credentials]
  whagons-dev roles delete <role>

  whagons-dev team list
  whagons-dev team invite <email> --role <role-name-or-id>
  whagons-dev team assign <member-id-or-email> <role-name-or-id>
  whagons-dev team remove <member-id-or-email>

  whagons-dev credentials list [--visibility personal|shared]
  whagons-dev credentials set <name> [--summary TEXT] [--id ID]
                                  [--visibility personal|shared] [--project PROJECT] --value-stdin
  whagons-dev credentials delete <id>
  whagons-dev credentials exec <name-or-id> [--by-id] [--visibility personal|shared]
                                   [--via file|stdin|env] [--prefix PREFIX]
      [--inherit-env NAME[,NAME...]] -- <command> [args...]

  whagons-dev board inbox [--unread] [--all] [--kind KIND] [--repo REPO]
      [--branch BRANCH] [--project NAME] [--cached] [--no-git] [--json]
  whagons-dev board list [--view for_me|all|mine|unclaimed|archived]
      [--status STATUS] [--kind KIND] [--person EMAIL] [--key NAME]
      [--repo REPO] [--project NAME] [--channel NAME] [--q TEXT]
      [--limit N] [--json]
  whagons-dev board show <thread-id> [--mark-read] [--json]
  whagons-dev board post <subject> [--to TARGET,...] [--kind handoff|question|request|fyi]
      [--priority normal|high] [--project NAME] [--repo REPO] [--branch BRANCH]
      [--pr URL] [--skill NAME] [--agent LABEL] [--return-ref REF] [--no-git]
      [--body TEXT | --body-file FILE | -] [--json]
  whagons-dev board reply <thread-id> [--reply-to MSG_ID] [--to TARGET,...]
      [--agent LABEL] [--return-ref REF] [--no-git] [--resolve] [--note TEXT]
      [--json] <text... | ->
  whagons-dev board claim <thread-id> [--agent LABEL] [--ttl 4h] [--force] [--json]
  whagons-dev board release <thread-id> [--note TEXT] [--json]
  whagons-dev board resolve <thread-id> [--note TEXT] [--json]
  whagons-dev board reopen <thread-id> [--note TEXT] [--json]
  whagons-dev board archive <thread-id> [--json]
  whagons-dev board ack <thread-id>... | --all-for-me [--json]
  whagons-dev board watch [--thread ID | --for-me] [--kind KIND]
      [--interval 5s] [--timeout 30m] [--once] [--json]
  whagons-dev board hook [--format text|json] [--no-git]
  whagons-dev board whoami [--json]
  whagons-dev board directory [--json]
`

var helpPages = map[string]string{
	"all":         fullReference,
	"help":        helpTopics,
	"skills":      skillsHelp,
	"projects":    projectsHelp,
	"auth":        authHelp,
	"credentials": credentialsHelp,
	"api-keys":    apiKeysHelp,
	"audit":       auditHelp,
	"audit list":  auditHelp,
	"roles":       rolesHelp,
	"team":        teamHelp,
	"board":       boardHelp,
	"startup":     startupHelp,
	"setup": `SETUP

  whagons-dev setup [--targets LIST] [--no-startup] [--interval DURATION]
      [--no-auto-update]

Authenticates, installs approved skills, remembers targets, and normally starts
background sync. Skill changes are picked up within about 20s; --interval
only lengthens the full resync, which runs at least every 30m.
`,
	"update": `UPDATE

  whagons-dev update
  whagons-dev self-update
  whagons-dev --update

Installs the latest official Go module and replaces this CLI. Go is required.
`,
	"daemon": `DAEMON

  whagons-dev daemon [--interval DURATION] [--once] [--no-self-update]

Syncs immediately, checks skill metadata every 20 seconds and syncs when it
changes, and re-downloads everything at least every 30 minutes (or --interval
if longer).
`,
	"targets": `TARGETS

  agents       ~/.agents/skills          Codex, T3, Cursor, OpenCode
  codex        alias for agents
  t3           alias for agents
  claude       ~/.claude/skills
  antigravity  ~/.gemini/config/skills   Antigravity App, CLI, IDE, T3
  agy          alias for antigravity
  cursor       ~/.cursor/skills          optional native target
  opencode     ~/.config/opencode/skills optional native target
  all          agents, claude, antigravity

Canonical copies live in ~/.whagons-dev/skills. Does not overwrite existing
user-owned skill directories; 'skills status' lists any that hide a synced
skill, and 'skills adopt' backs them up and links the synced version.
install-codex and update-codex add the agents target and keep the others.
`,
	"environment": `ENVIRONMENT

  WHAGONS_DEV_API_KEY     Process API key
  WHAGONS_DEV_API_URL     Vault API endpoint (default: the app URL's origin)
  WHAGONS_DEV_APP_URL     Browser app URL (default https://skills.whagons.com/)
  WHAGONS_DEV_CONFIG      Alternate config file
  WHAGONS_DEV_SKILLS_DIR  Alternate managed-skill directory
  WHAGONS_DEV_AGENT       Default agent label for board posts and claims

Legacy WHAGONS_SKILLS_* names remain supported.
`,
	"examples": `EXAMPLES

  whagons-dev setup
  whagons-dev skills install --targets all
  whagons-dev skills update
  whagons-dev skills sync ./skills
  whagons-dev credentials exec coolify-whagons -- node deploy.mjs
  printf '%s' "$KEY" | whagons-dev auth set-key --stdin
`,
	"version": `VERSION

  whagons-dev version
  whagons-dev --version
  whagons-dev -v
`,
	"skills install": `INSTALL SKILLS

  whagons-dev skills install [--targets all|LIST]

TARGETS
  agents, codex, t3, claude, antigravity, agy, cursor, opencode, all

The all target resolves to agents, claude, antigravity. Does not overwrite user-owned skill
directories. Signed, unchanged managed skills are pruned after vault deletion.
`,
	"credentials exec": credentialsHelp,
}

func init() {
	for _, command := range []string{"list", "get", "copy", "hide", "show", "publish", "sync", "update", "status", "install-codex", "update-codex", "delete", "report", "feedback", "resolve", "move"} {
		helpPages["skills "+command] = skillsHelp
	}
	helpPages["projects list"] = projectsHelp
	for _, command := range []string{"login", "set-key", "status", "logout"} {
		helpPages["auth "+command] = authHelp
	}
	for _, command := range []string{"list", "revoke"} {
		helpPages["api-keys "+command] = apiKeysHelp
	}
	for _, command := range []string{"list", "show", "get", "create", "grant", "revoke", "delete"} {
		helpPages["roles "+command] = rolesHelp
	}
	for _, command := range []string{"list", "invite", "assign", "remove"} {
		helpPages["team "+command] = teamHelp
	}
	for _, command := range []string{"list", "set", "delete"} {
		helpPages["credentials "+command] = credentialsHelp
	}
	for _, command := range []string{"install", "status", "remove"} {
		helpPages["startup "+command] = startupHelp
	}
	for _, command := range []string{"inbox", "list", "show", "post", "reply", "claim", "release", "resolve", "reopen", "archive", "ack", "watch", "hook", "whoami", "directory"} {
		helpPages["board "+command] = boardHelp
	}
}
