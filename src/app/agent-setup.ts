import { scriptAPIGuide } from "@backend";

export function agentSetupInstructions() {
  return `Whagons Skills Vault — agent setup (plug and play)

Goal: give local coding agents the Whagons team's skills and project credentials with two commands.

1. Install the whagons-dev CLI:
   go install github.com/whagons/skills/cli/cmd/whagons-dev@latest

2. Configure managed skills, detected agent integrations, background sync, and CLI updates
   (the CLI opens https://skills.whagons.com on first run; click "Authorize CLI"):
   whagons-dev setup

   To link skills into every supported agent target:
   whagons-dev setup --targets all

The copied setup never includes a live key. The CLI opens the browser for an explicit,
scoped authorization. If a key was created manually, copy it separately and provide it
to \`whagons-dev auth set-key --stdin\` through a secure channel.

That's it. From then on:
- Refresh skills any time: whagons-dev skills update
- Update the CLI now: whagons-dev --update
- Inspect integrations/background sync: whagons-dev skills status
- See what credentials exist: whagons-dev credentials list
- Run anything that needs a secret WITHOUT printing it:
  whagons-dev credentials exec coolify-whagons -- <command> [args...]
  (the credential is provided through a temporary mode-0600 file by default)

Context:
- The vault at https://skills.whagons.com stores Whagons-specific agent skills and
  project credentials, shared across the workspace's invited team members.
- The API key grants access to this workspace only. Anyone on the team can be invited
  by the workspace owner from the Team tab.
- Do not print API keys, credential values, OAuth tokens, or full secret JSON.

Other useful commands:
whagons-dev skills list
whagons-dev skills get whagons-monitor --output ./SKILL.md
whagons-dev skills copy whagons-monitor
whagons-dev skills upload ./my-skill/SKILL.md
whagons-dev skills sync ./skills
whagons-dev skills install --targets all
whagons-dev startup status
whagons-dev auth status

If a skill is wrong or outdated and you cannot edit it, report it so the owner sees it:
  whagons-dev skills report <name> --kind wrong "what is wrong + evidence"

${scriptAPIGuide()}

Security rules:
- Use credentials exec for commands that need secrets.
- If using agent.credentials.get directly, pass the value only into the command that
  needs it and never echo it.
- The CLI stores its config at ~/.whagons-dev/config.json with mode 0600.
- Canonical vault skills live in ~/.whagons-dev/skills and are linked into supported
  agent directories. Signed ownership metadata lets the CLI prune only its own files.
- Keep uploaded skills universal; avoid private machine paths or one-person local
  assumptions unless the skill is explicitly local-infra scoped.`;
}
