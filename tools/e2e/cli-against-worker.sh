#!/usr/bin/env bash
# Builds whagons-dev from this checkout and drives it against the Worker's
# HTTP API on synthetic data: migrate fixtures in, then credentials, skills,
# managed sync, projects and skill feedback, the daemon picking up a newly
# published skill, and logout revocation. Everything runs under a throwaway $HOME.
#
#   tools/e2e/cli-against-worker.sh --local
#       starts `wrangler dev` with a throwaway key and admin token
#   tools/e2e/cli-against-worker.sh --url https://skills-cf-dev-vault.<sub>.workers.dev --material FILE
#       uses a deployed dev Worker; FILE is from `migrate.mjs fixtures` and the
#       Worker's SKILLS_SECRET_KEY must be that file's key; VAULT_ADMIN_TOKEN must be set.
#
# Never point this at production: it replaces the vault's contents.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
work="$(mktemp -d "${TMPDIR:-/tmp}/vault-e2e.XXXXXX")"
pids=()
cleanup() { for pid in "${pids[@]:-}"; do [ -n "$pid" ] && kill "$pid" 2>/dev/null || true; done; rm -rf "$work"; }
trap cleanup EXIT
migrate() { node "$root/tools/migrate/migrate.mjs" "$@"; }
step() { printf '\n== %s\n' "$*"; }
fail() { echo "E2E FAILED: $*" >&2; exit 1; }

mode="${1:-}"
case "$mode" in
  --local)
    migrate fixtures "$work/export.json" "$work/material.json" >/dev/null
    export VAULT_ADMIN_TOKEN="$(node -e 'console.log(require("crypto").randomBytes(24).toString("hex"))')"
    printf 'SKILLS_SECRET_KEY=%s\nADMIN_TOKEN=%s\nSKILLS_ALLOWED_EMAILS=owner@fixtures.invalid\n' \
      "$(jq -r .key "$work/material.json")" "$VAULT_ADMIN_TOKEN" > "$work/dev.vars"
    port="${E2E_PORT:-8791}"
    (cd "$root/worker" && exec npx wrangler dev --port "$port" --ip 127.0.0.1 --env-file "$work/dev.vars" --persist-to "$work/state" >"$work/wrangler.log" 2>&1) &
    pids+=($!)
    url="http://127.0.0.1:$port"
    for _ in $(seq 1 60); do curl -fsS "$url/health" >/dev/null 2>&1 && break; sleep 1; done
    curl -fsS "$url/health" >/dev/null || { tail -20 "$work/wrangler.log"; fail "wrangler dev did not start"; }
    ;;
  --url)
    url="${2:?url}"; [ "${3:-}" = "--material" ] || fail "--material FILE is required with --url"
    cp "${4:?material file}" "$work/material.json"
    : "${VAULT_ADMIN_TOKEN:?set VAULT_ADMIN_TOKEN}"
    case "$url" in *skills-cf-dev-*|http://127.0.0.1:*|http://localhost:*) ;; *) fail "refusing non-dev URL $url";; esac
    node --input-type=module -e "
      import { generateGonvexExport } from '$root/tools/migrate/fixtures.mjs';
      import { readFileSync, writeFileSync } from 'node:fs';
      const m = JSON.parse(readFileSync('$work/material.json','utf8'));
      const f = await generateGonvexExport({ key: m.key });
      writeFileSync('$work/export.json', JSON.stringify(f.exportDoc), { mode: 0o600 });
      writeFileSync('$work/material.json', JSON.stringify({ key: m.key, apiKeys: f.apiKeys, sessions: f.sessions, secrets: f.secrets }), { mode: 0o600 });"
    ;;
  *) echo "usage: $0 --local | --url URL --material FILE" >&2; exit 2 ;;
esac

step "migrate synthetic Gonvex export into $url"
migrate transform "$work/export.json" "$work/bundle.json" --allow-plaintext
migrate import "$work/bundle.json" --url "$url" --replace
verify_out="$(migrate verify "$work/bundle.json" --url "$url")" || { echo "$verify_out"; fail "verify"; }
echo "$verify_out"
echo "$verify_out" | grep -q "credentials: 7/7 decrypt with the configured key; 0 need re-encryption; 0 failed" || fail "decrypt verification"

step "build whagons-dev from this checkout"
(cd "$root/cli" && go build -buildvcs=false -o "$work/whagons-dev" ./cmd/whagons-dev)
export HOME="$work/home"; mkdir -p "$HOME"
export WHAGONS_DEV_API_URL="$url"
unset WHAGONS_DEV_API_KEY WHAGONS_SKILLS_API_KEY WHAGONS_DEV_CONFIG WHAGONS_DEV_APP_URL
cli() { "$work/whagons-dev" "$@"; }
owner_key="$(jq -r .apiKeys.skill_fixturekey_owner "$work/material.json")"

step "auth set-key (verifies the migrated key against the API)"
printf '%s' "$owner_key" | cli auth set-key --stdin
cli auth status

step "credentials list / exec (value compared by hash, never printed)"
[ "$(cli credentials list | wc -l)" -eq 7 ] || fail "expected 7 credentials"
cred_id="$(cli credentials list | awk -F'\t' '$1=="fixture-credential-0"{print $2}')"
expected="$(jq -r --arg id "$cred_id" '.secrets[$id]' "$work/material.json" | tr -d '\n' | sha256sum | cut -d' ' -f1)"
got="$(cli credentials exec fixture-credential-0 -- sh -c 'tr -d "\n" < "$WHAGONS_CREDENTIAL_FILE" | sha256sum | cut -d" " -f1')"
[ "$got" = "$expected" ] || fail "credentials exec delivered a different value"
printf '%s' '{"fixture":"e2e"}' | cli credentials set e2e-credential --summary "e2e" --value-stdin
cli credentials list | grep '^e2e-credential' >/dev/null || fail "credentials set"

step "ordinary member credentials from the default workspace"
member_session="$(jq -r .sessions.skill_fixturesession_member "$work/material.json")"
member_manage_key="$(curl -fsS -X POST "$url/api/apiKeys.create" \
  -H "Authorization: Bearer $member_session" -H 'content-type: application/json' \
  -d '{"name":"E2E member credentials","scopes":["credentials:read","credentials:write"]}' | jq -er '.result.apiKey')"
member_cli() { WHAGONS_DEV_API_KEY="$member_manage_key" cli "$@"; }
printf '%s' 'dummy value' | member_cli credentials set e2e-member --value-stdin
member_cred_id="$(member_cli credentials list --visibility personal | awk -F'\t' '$1=="e2e-member"{print $2}')"
[ -n "$member_cred_id" ] || fail "member cannot list own credential"
printf '%s' 'rotated dummy value' | member_cli credentials set e2e-member --value-stdin
member_cli credentials exec e2e-member --visibility personal -- sh -c 'test "$(cat "$WHAGONS_CREDENTIAL_FILE")" = "rotated dummy value"'
if printf '%s' dummy | member_cli credentials set fixture-credential-0 --visibility shared --value-stdin; then fail "member replaced a legacy credential by name"; fi
if printf '%s' dummy | member_cli credentials set replacement --id "$cred_id" --value-stdin; then fail "member replaced a legacy credential by id"; fi
if member_cli credentials delete "$cred_id"; then fail "member deleted a legacy credential"; fi
if printf '%s' dummy | member_cli credentials set e2e-member --id "$member_cred_id" --visibility shared --value-stdin; then fail "member promoted a personal credential"; fi
member_cli credentials delete "$member_cred_id" | grep -q '^Deleted '

step "skills list / get / update (managed skills under the throwaway HOME)"
[ "$(cli skills list | wc -l)" -eq 11 ] || fail "expected 11 published skills"
cli skills get fixture-skill-3 --output "$work/skill.md"
head -1 "$work/skill.md" | grep -q '^---$' || fail "skills get"
cli skills update
[ "$(find "$HOME/.whagons-dev/skills" -mindepth 1 -maxdepth 1 -type d | wc -l)" -eq 11 ] || fail "managed skills not installed"

step "projects, feedback report (read-only member key), resolve, publish --resolves"
cli projects list | grep -q '^Whagons' || fail "projects list"
cli skills list | awk -F'\t' '$1=="fixture-skill-1" && $3=="Whagons"{found=1} END{exit !found}' || fail "skills list project column"
member_key="$(jq -r .apiKeys.skill_fixturekey_member "$work/material.json")"
WHAGONS_DEV_API_KEY="$member_key" cli skills report fixture-skill-1 "Step 2 names a flag that no longer exists." >/dev/null
echo "the example uses the v1 path" | WHAGONS_DEV_API_KEY="$member_key" cli skills report fixture-skill-1 --kind outdated - >/dev/null
ids="$(cli skills feedback --skill fixture-skill-1 | awk -F'\t' '/^fb_/{print $1}')"
[ "$(echo "$ids" | wc -l)" -eq 2 ] || fail "expected 2 open reports"
cli skills resolve "$(echo "$ids" | sed -n 2p)" --dismiss --note "duplicate" >/dev/null
cli skills get fixture-skill-1 --output "$work/fixture-skill-1.md"
printf '\n## Flags\n\nUse the v2 flag names.\n' >> "$work/fixture-skill-1.md"
(cd "$work" && WHAGONS_DEV_REVIEW_COMMAND='cat >/dev/null; echo "{\"verdict\":\"publish\",\"problems\":[]}"' \
  cli skills publish "$work/fixture-skill-1.md" --resolves "$(echo "$ids" | sed -n 1p)") >/dev/null
cli skills feedback --skill fixture-skill-1 | grep -q '^No open feedback' || fail "reports still open after publish --resolves"
[ "$(cli skills feedback --skill fixture-skill-1 --all | grep -cE $'\t(fixed|dismissed)\t')" -eq 2 ] || fail "expected one fixed and one dismissed report"
echo "reported, dismissed and resolved by publish"

step "publish, selectively read, install and hide a skill bundle"
mkdir -p "$work/bundle/references"
printf '%s\n' '---' 'name: bundle' 'description: Verify fixtures.' '---' 'For a release read references/release.md.' > "$work/bundle/SKILL.md"
printf '%s\n' 'Verify the release revision.' > "$work/bundle/references/release.md"
(cd "$work" && WHAGONS_DEV_REVIEW_COMMAND='cat >/dev/null; echo "{\"verdict\":\"publish\",\"problems\":[]}"' \
  cli skills publish "$work/bundle")
cli skills get bundle | grep -q 'Verify the release revision' || fail "missing inline fallback"
cli skills get bundle --file references/release.md | cmp - "$work/bundle/references/release.md"
cli skills install --targets agents,antigravity
cmp "$work/bundle/SKILL.md" "$HOME/.agents/skills/bundle/SKILL.md"
cli skills hide agents bundle
[ ! -e "$HOME/.agents/skills/bundle" ] || fail "hidden bundle still linked"
cmp "$work/bundle/references/release.md" "$HOME/.gemini/config/skills/bundle/references/release.md"
cli skills show agents bundle
cmp "$work/bundle/references/release.md" "$HOME/.agents/skills/bundle/references/release.md"

owner_session="$(jq -r .sessions.skill_fixturesession_live "$work/material.json")"
step "credentials exec masks both streams and flags the read for the owner"
audit_key="$(curl -fsS -X POST "$url/api/apiKeys.create" \
  -H "Authorization: Bearer $owner_session" -H 'content-type: application/json' \
  -d '{"name":"E2E audit only","scopes":["audit:read"]}' | jq -er '.result.apiKey')"
# Only the disposable synthetic fixture is used. Keep the outputs out of CI logs.
cli credentials exec e2e-credential -- sh -c 'cat "$WHAGONS_CREDENTIAL_FILE"; cat "$WHAGONS_CREDENTIAL_FILE" >&2' >"$work/masked.out" 2>"$work/masked.err"
for stream in out err; do
  [ "$(cat "$work/masked.$stream")" = '[REDACTED]' ] || fail "unmasked $stream"
done
WHAGONS_DEV_API_KEY="$audit_key" cli audit list --credential e2e-credential --masked --json | \
  jq -e '(.events | length) == 1 and .events[0].output_masked == 1 and .events[0].action == "credential.read"' >/dev/null || fail "missing mask report"

step "board: post handoff, inbox discovery, claim, reply --resolve, daemon cache & hook"
board_owner_key="$(curl -fsS -X POST "$url/api/apiKeys.create" \
  -H "Authorization: Bearer $owner_session" -H 'content-type: application/json' \
  -d '{"name":"E2E Board Owner","scopes":["skills:read","skills:write","credentials:read","credentials:write","keys:read","keys:revoke","board:read","board:write"]}' | jq -r '.result.apiKey')"
[ -n "$board_owner_key" ] && [ "$board_owner_key" != "null" ] || fail "failed to mint board owner key"
WHAGONS_DEV_API_KEY="$board_owner_key" cli board whoami --json | jq -e '.is_owner == true' >/dev/null || fail "board whoami"
thread_id="$(WHAGONS_DEV_API_KEY="$board_owner_key" cli board post "E2E handoff" --to "key:E2E Board Owner" --kind handoff --priority high --repo whagons/skills --branch main --no-git --body "Check deploy pipeline." --json | jq -r '.thread.id')"
[ -n "$thread_id" ] && [ "$thread_id" != "null" ] || fail "board post"
WHAGONS_DEV_API_KEY="$board_owner_key" cli board inbox --no-git --json | jq -e --arg id "$thread_id" '.threads | any(.id == $id)' >/dev/null || fail "board inbox missing thread"
WHAGONS_DEV_API_KEY="$board_owner_key" cli board claim "$thread_id" --json | jq -e '.thread.status == "claimed"' >/dev/null || fail "board claim"
WHAGONS_DEV_API_KEY="$board_owner_key" cli board reply "$thread_id" --resolve --no-git --json "Pipeline verified." | jq -e '.thread.status == "resolved"' >/dev/null || fail "board reply --resolve"
WHAGONS_DEV_API_KEY="$board_owner_key" cli daemon --once --no-self-update >/dev/null
[ -f "$HOME/.whagons-dev/inbox/state.json" ] || fail "daemon did not write inbox cache"
WHAGONS_DEV_API_KEY="$board_owner_key" cli board hook --no-git >/dev/null
echo "board post, inbox, claim, reply --resolve, daemon cache and hook ok"

step "daemon picks up a newly published skill (polls every 20s)"
cli daemon --interval 60s --no-self-update >"$work/daemon.log" 2>&1 &
pids+=($!)
for _ in $(seq 1 30); do grep -q "skills are current" "$work/daemon.log" && break; sleep 0.5; done
sleep 1
curl -fsS -X POST "$url/api/agent.skills.upload" -H "Authorization: Bearer $owner_key" -H 'content-type: application/json' \
  -d '{"name":"e2e-live-skill","summary":"live push","content":"---\nname: e2e-live-skill\ndescription: pushed\n---\n\n# Live\n","publish":true}' >/dev/null
for _ in $(seq 1 90); do [ -d "$HOME/.whagons-dev/skills/e2e-live-skill" ] && break; sleep 0.5; done
[ -d "$HOME/.whagons-dev/skills/e2e-live-skill" ] || { cat "$work/daemon.log"; fail "daemon did not apply the pushed skill"; }
grep -q "vault edit detected" "$work/daemon.log" || fail "daemon did not log the change"
echo "daemon applied the published skill"

step "auth logout revokes the key server-side"
cli auth logout
code="$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$url/api/agent.apiKeys.verify" -H "Authorization: Bearer $owner_key" -H 'content-type: application/json' -d '{}')"
[ "$code" = "401" ] || fail "key still valid after logout (HTTP $code)"

echo; echo "E2E OK against $url"
