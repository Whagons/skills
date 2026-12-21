// Dev-only in-memory backend for rendering the UI without a Worker or Google
// sign-in. Selected only by `vite --mode mock` (vite.config.ts); production
// builds never include it. Synthetic data only.
//
// URL flags (reload after changing):
//   ?mock_user=owner|member|pending|signedout   who is signed in (default owner)
//   ?mock_legacy=1                              backend without projects/feedback/settings
import type { ReactNode } from "react";
import {
  BOARD_LIMITS,
  GATE,
  countWords,
  findBannedTerm,
  findBoardSecretRule,
  gatedText,
  normalizeBoardRepo,
  type BoardActor,
  type BoardClaim,
  type BoardDirectory,
  type BoardKind,
  type BoardListResult,
  type BoardMessage,
  type BoardPollResult,
  type BoardPriority,
  type BoardStatus,
  type BoardTarget,
  type BoardThreadSummary,
  type BoardWhoami,
} from "../../shared/vault-api.ts";
import { BackendProvider as VaultBackendProvider, VaultClient } from "./cloudflare";

export { api, useConvex, useMutation, useSync } from "./cloudflare";

type Args = Record<string, unknown>;
type FunctionRef = { kind: string; path: string };

const params = new URLSearchParams(typeof window === "undefined" ? "" : window.location.search);
const mockUser = params.get("mock_user") ?? "owner";
const legacy = params.get("mock_legacy") === "1";
const sessionKey = "whagons-skills-vault-session";

if (typeof window !== "undefined") {
  if (mockUser === "signedout") sessionStorage.removeItem(sessionKey);
  else if (!sessionStorage.getItem(sessionKey)) sessionStorage.setItem(sessionKey, JSON.stringify({ sessionToken: `skv_sess_mock_${mockUser}`, expiresAt: "" }));
}

const now = Date.now();
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
const OWNER = "ws_owner";
const OWNER_EMAIL = "owner@whagons.com";

function skillDoc(name: string, description: string, sections: string[]) {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${sections.join("\n\n")}\n`;
}
const filler = (topic: string, count: number) => Array.from({ length: count }, (_, i) =>
  `### Step ${i + 1}: ${topic}\n\nCheck the current state before changing anything. Read the service logs, confirm the deployment target, and compare the running version with the expected release tag. If the values differ, stop and report the difference instead of guessing. Record each command you ran and its output summary so the next agent can continue from the same point without repeating work.`).join("\n\n");

type MockSkill = { id: string; name: string; summary: string; content: string; created_at: string; updated_at: string; approved_at: string | null; project_id: string };
const skills: MockSkill[] = [
  { id: "sk_deploy", name: "whagons-deploy", summary: "Deploy Whagons services to Coolify, verify health checks and roll back safely.", project_id: "p_whagons", created_at: ago(60 * 24 * 40), updated_at: ago(42), approved_at: ago(40),
    content: skillDoc("whagons-deploy", "Deploy Whagons services to Coolify.", [
      "Use this skill whenever a Whagons service must be released to staging or production.",
      "## Before you start\n\n- Confirm the branch is merged and CI is green.\n- Run `whagons-dev credentials exec coolify-whagons -- coolify status` to check the target.\n- Never print the Coolify token.",
      "## Release\n\n1. Trigger the deployment from the Coolify API.\n2. Watch the build log until the container reports healthy.\n3. Hit `/health` and compare the version string with the tag.\n\n```bash\nwhagons-dev credentials exec coolify-whagons -- node scripts/deploy.mjs --app api --tag v5.12.0\n```",
      "## Rollback\n\nIf health checks fail twice, redeploy the previous image tag and open an incident note.\n\n| Service | Health URL | Owner |\n| --- | --- | --- |\n| api | /health | backend |\n| web | /healthz | frontend |",
    ]) },
  { id: "sk_monitor", name: "whagons-monitor", summary: "Release intelligence: summarize errors, latency and deploys for the last 24 hours.", project_id: "p_whagons", created_at: ago(60 * 24 * 90), updated_at: ago(60 * 26), approved_at: ago(60 * 26),
    content: skillDoc("whagons-monitor", "Summarize production health.", ["Pull the error rate, p95 latency and deploy list for the window the operator asks about.", filler("collect metrics", 22)]) },
  { id: "sk_r2", name: "whagons-r2-backups", summary: "Inspect and restore R2 backups for tenant databases.", project_id: "p_whagons", created_at: ago(60 * 24 * 12), updated_at: ago(60 * 3), approved_at: null,
    content: skillDoc("whagons-r2-backups", "Restore tenant backups.", ["Lists backup objects and restores one into a scratch database.", "## Restore\n\n1. Find the newest object under `backups/<tenant>/`.\n2. Download it with the R2 credential.\n3. Restore into a disposable database and verify row counts."]) },
  { id: "sk_stripe", name: "whagons-stripe", summary: "Read and change billing configuration through the Stripe credential.", project_id: "p_whagons", created_at: ago(60 * 24 * 30), updated_at: ago(60 * 24 * 6), approved_at: ago(60 * 24 * 6),
    content: skillDoc("whagons-stripe", "Billing changes.", ["Use the `stripe` credential. Prefer test mode unless the operator says otherwise.", "## Common tasks\n\n- Look up a customer by email.\n- Change a price on a subscription.\n- Issue a refund (ask first)."]) },
  { id: "sk_dns", name: "lakecivic-dns", summary: "Manage lakecivic.com DNS records and Traefik routes.", project_id: "p_ops", created_at: ago(60 * 24 * 50), updated_at: ago(60 * 24 * 2), approved_at: ago(60 * 24 * 2),
    content: skillDoc("lakecivic-dns", "DNS for lakecivic.com.", ["Records live in Cloudflare. Use the `cloudflare-lakecivic` credential.", filler("change a record", 3)]) },
  { id: "sk_runbook", name: "ops-incident-runbook", summary: "Step-by-step incident handling across every service, with escalation rules.", project_id: "p_ops", created_at: ago(60 * 24 * 9), updated_at: ago(60 * 5), approved_at: ago(60 * 5),
    content: skillDoc("ops-incident-runbook", "Incident handling.", ["This runbook grew over time and now needs splitting.", filler("triage", 48)]) },
  { id: "sk_notes", name: "my-machine-setup", summary: "How my own laptop is set up: dotfiles, local services and paths.", project_id: "p_personal", created_at: ago(60 * 24 * 3), updated_at: ago(60 * 24), approved_at: ago(60 * 24),
    content: skillDoc("my-machine-setup", "Personal setup notes.", ["Dotfiles live in `~/src/dotfiles`. Local Postgres runs on 5433."]) },
  { id: "sk_review", name: "code-review-checklist", summary: "", project_id: "p_whagons", created_at: ago(60 * 24 * 70), updated_at: ago(60 * 24 * 21), approved_at: ago(60 * 24 * 21),
    content: skillDoc("code-review-checklist", "Review checklist.", ["- Tests cover the change\n- No secrets in logs\n- Migrations are reversible"]) },
];

type MockCredential = { id: string; name: string; summary: string; value: string; created_at: string; updated_at: string; project_id: string };
const credentials: MockCredential[] = [
  { id: "cr_coolify", name: "coolify-whagons", summary: "Coolify API token for the Whagons servers", value: "synthetic-coolify-token-000", created_at: ago(60 * 24 * 60), updated_at: ago(60 * 24 * 4), project_id: "p_whagons" },
  { id: "cr_stripe", name: "stripe", summary: "Stripe restricted key (billing)", value: '{"secret_key":"sk_test_synthetic","account":"acct_000"}', created_at: ago(60 * 24 * 60), updated_at: ago(60 * 24 * 20), project_id: "p_whagons" },
  { id: "cr_r2", name: "cloudflare-r2-whagons-backups", summary: "R2 access key for tenant backups", value: "synthetic-r2", created_at: ago(60 * 24 * 60), updated_at: ago(60 * 24 * 33), project_id: "p_whagons" },
  { id: "cr_do", name: "digitalocean", summary: "", value: "synthetic-do", created_at: ago(60 * 24 * 60), updated_at: ago(60 * 24 * 90), project_id: "p_whagons" },
  { id: "cr_cf", name: "cloudflare-lakecivic", summary: "DNS edit token for lakecivic.com", value: "synthetic-cf", created_at: ago(60 * 24 * 60), updated_at: ago(60 * 24 * 8), project_id: "p_ops" },
  { id: "cr_home", name: "home-assistant", summary: "My home automation token", value: "synthetic-ha", created_at: ago(60 * 24 * 6), updated_at: ago(60 * 24 * 6), project_id: "p_personal" },
];

type MockProject = { id: string; name: string; personal: boolean };
const projects: MockProject[] = [
  { id: "p_whagons", name: "Whagons", personal: false },
  { id: "p_ops", name: "Lakecivic Ops", personal: false },
  { id: "p_personal", name: "Personal", personal: true },
];

type MockFeedback = { id: string; skill_id: string; kind: string; body: string; status: string; author: string; skill_revision: string; created_at: string; resolved_at: string | null; resolved_by: string | null; note: string };
const feedback: MockFeedback[] = [
  { id: "fb_1", skill_id: "sk_deploy", kind: "outdated", body: "Step 3 says to hit /health, but the api service moved its health check to /healthz in v5.11. The deploy reported unhealthy for 4 minutes even though the container was fine.\n\nEvidence: curl https://api.whagons.com/health → 404, /healthz → 200.", status: "open", author: "dev@whagons.com via key “CI runner”", skill_revision: ago(60 * 24 * 3), created_at: ago(180), resolved_at: null, resolved_by: null, note: "" },
  { id: "fb_2", skill_id: "sk_deploy", kind: "unclear", body: "The rollback section does not say where the previous image tag is listed.", status: "open", author: "owner@whagons.com via key “Laptop”", skill_revision: ago(42), created_at: ago(30), resolved_at: null, resolved_by: null, note: "" },
  { id: "fb_3", skill_id: "sk_deploy", kind: "wrong", body: "Uses the old coolify CLI flag --force.", status: "fixed", author: "agent@whagons.com", skill_revision: ago(60 * 24 * 10), created_at: ago(60 * 24 * 9), resolved_at: ago(60 * 24 * 8), resolved_by: OWNER_EMAIL, note: "Removed the flag" },
  { id: "fb_4", skill_id: "sk_runbook", kind: "other", body: "Too long to load into context on smaller models; consider splitting triage and escalation.", status: "open", author: "dev@whagons.com", skill_revision: ago(60 * 5), created_at: ago(60 * 2), resolved_at: null, resolved_by: null, note: "" },
];

const keys = [
  { id: "k1", owner_id: OWNER, created_by: OWNER, name: "Arch3", prefix: "skv_a81f", scopes: "skills:read,skills:write,credentials:read,credentials:write,board:read,board:write,keys:read,keys:revoke", created_at: ago(60 * 24 * 20), expires_at: new Date(now + 86400000 * 345).toISOString(), revoked_at: null as string | null },
  { id: "k2", owner_id: OWNER, created_by: OWNER, name: "CI runner", prefix: "skv_09cc", scopes: "skills:read,board:read", created_at: ago(60 * 24 * 5), expires_at: new Date(now + 86400000 * 25).toISOString(), revoked_at: null as string | null },
  { id: "k3", owner_id: OWNER, created_by: "m1", name: "Matthias Mac", prefix: "skv_77de", scopes: "skills:read,credentials:read,board:read,board:write", created_at: ago(60 * 24 * 2), expires_at: null as string | null, revoked_at: null as string | null },
];

const members = [
  { id: "m1", workspace_owner_id: OWNER, email: "matthias@whagons.com", invited_by: OWNER, created_at: ago(60 * 24 * 30) },
  { id: "m2", workspace_owner_id: OWNER, email: "designer@whagons.com", invited_by: OWNER, created_at: ago(60 * 24 * 10) },
];
const invitations = [
  { id: "i1", workspace_owner_id: OWNER, email: "contractor@example.com", invited_by: OWNER, created_at: ago(60 * 5), accepted_at: null as string | null, rejected_at: null as string | null },
];

type Role = { id: string; name: string; description: string; scopes: string[]; all_skills: boolean; skill_ids: string[]; all_credentials: boolean; credential_ids: string[]; project_ids?: string[] };
const fullRole: Role = { id: "full", name: "Full access", description: "Everything except team administration", scopes: ["skills:read", "skills:write", "credentials:read", "credentials:write", "board:read", "board:write", "keys:read", "keys:revoke"], all_skills: true, skill_ids: [], all_credentials: true, credential_ids: [] };
const roles: Role[] = [
  fullRole,
  { id: "r_dev", name: "Developer", description: "Whagons project, read-only credentials", scopes: ["skills:read", "skills:write", "credentials:read", "board:read", "board:write"], all_skills: false, skill_ids: ["sk_dns"], all_credentials: false, credential_ids: [], project_ids: ["p_whagons"] },
  { id: "r_read", name: "Read only", description: "Skills only", scopes: ["skills:read", "board:read"], all_skills: true, skill_ids: [], all_credentials: false, credential_ids: [], project_ids: [] },
];
const assignments: Record<string, string> = { m1: "r_dev", m2: "r_read", i1: "r_read" };
let bannedTerms = ["Jane Doe", "jdoe"];

const memberRole = () => roles.find((role) => role.id === "r_dev")!;
const personalIDs = () => new Set(projects.filter((project) => project.personal).map((project) => project.id));
function roleAllows(role: Role, scope: string, id: string, projectID: string) {
  if (!role.scopes.includes(scope)) return false;
  if (personalIDs().has(projectID)) return false;
  if ((role.project_ids ?? []).includes(projectID)) return true;
  if (scope.startsWith("skills:")) return role.all_skills || role.skill_ids.includes(id);
  if (scope.startsWith("credentials:")) return role.all_credentials || role.credential_ids.includes(id);
  return true;
}
const isOwner = mockUser === "owner";
const visibleSkills = () => isOwner ? skills : skills.filter((skill) => roleAllows(memberRole(), "skills:read", skill.id, skill.project_id));
const visibleCredentials = () => isOwner ? credentials : credentials.filter((credential) => roleAllows(memberRole(), "credentials:read", credential.id, credential.project_id));
const words = countWords;
const openFeedback = (id: string) => feedback.filter((item) => item.skill_id === id && item.status === "open").length;

function skillRow(skill: MockSkill) {
  const row: Record<string, unknown> = { id: skill.id, owner_id: OWNER, name: skill.name, summary: skill.summary, content: skill.content, created_at: skill.created_at, updated_at: skill.updated_at, approved_at: skill.approved_at, approved_by: skill.approved_at ? OWNER : "" };
  if (!legacy) Object.assign(row, { project_id: skill.project_id, word_count: words(skill.content), open_feedback: openFeedback(skill.id) });
  return row;
}
function credentialRow(credential: MockCredential) {
  const { value: _value, ...meta } = credential;
  void _value;
  return legacy ? { ...meta, project_id: undefined, owner_id: OWNER } : { ...meta, owner_id: OWNER };
}
const id = (prefix: string) => `${prefix}_${Math.random().toString(36).slice(2, 8)}`;
const fail = (message: string): never => { throw new Error(message); };

const newFunctions = new Set([
  "projects.list", "projects.save", "projects.delete", "skills.move", "credentials.move",
  "feedback.list", "feedback.resolve", "feedback.report", "settings.get", "settings.save",
  "board.whoami", "board.directory", "board.poll", "board.list", "board.get",
  "board.create", "board.reply", "board.updateStatus", "board.markRead", "board.delete",
]);

// ---------------------------------------------------------------------------
// Mock Agent Message Board state & helpers

type MockBoardThread = {
  id: string;
  project_id: string;
  subject: string;
  kind: BoardKind;
  status: BoardStatus;
  priority: BoardPriority;
  repo: string;
  branch: string;
  pr_url: string;
  skill_name: string;
  author: BoardActor;
  targets: BoardTarget[];
  claimed_by: BoardClaim | null;
  resolved_by: string;
  resolved_at: string | null;
  resolution_note: string;
  seq: number;
  created_at: string;
  updated_at: string;
  messages: BoardMessage[];
};

const arch3Actor: BoardActor = { id: OWNER, email: OWNER_EMAIL, via: "api_key", key_id: "k1", key_name: "Arch3", agent: "t3:coach" };
const ownerBrowserActor: BoardActor = { id: OWNER, email: OWNER_EMAIL, via: "session", key_id: "", key_name: "", agent: "" };
const matthiasMacActor: BoardActor = { id: "m1", email: "matthias@whagons.com", via: "api_key", key_id: "k3", key_name: "Matthias Mac", agent: "claude" };

let boardSeq = 12;
const nextBoardSeq = () => ++boardSeq;
const mockHexId = (prefix: string) => `${prefix}_${Math.random().toString(16).slice(2, 10)}${Math.random().toString(16).slice(2, 10)}`;

const boardThreadsData: MockBoardThread[] = [
  {
    id: "thr_9f2a1c409e12b301",
    project_id: "p_whagons",
    subject: "Fix iOS Sqim signing on Xcode 16",
    kind: "handoff",
    status: "open",
    priority: "high",
    repo: "whagons/whagons5_app",
    branch: "fix/sqim-signing",
    pr_url: "https://github.com/whagons/whagons5_app/pull/412",
    skill_name: "whagons-deploy",
    author: arch3Actor,
    targets: [
      { kind: "person", value: "matthias@whagons.com", label: "Matthias" },
      { kind: "key", value: "k3", label: "Matthias Mac" },
      { kind: "person", value: OWNER_EMAIL, label: "Workspace Owner" },
      { kind: "repo", value: "whagons/whagons5_app", label: "whagons/whagons5_app" },
    ],
    claimed_by: null,
    resolved_by: "",
    resolved_at: null,
    resolution_note: "",
    seq: 12,
    created_at: ago(28),
    updated_at: ago(6),
    messages: [
      {
        id: "msg_9f2a1c4000000001",
        thread_id: "thr_9f2a1c409e12b301",
        reply_to_id: "",
        kind: "message",
        body: "Arch3 built the Flutter archive cleanly, but the final `xcodebuild -exportArchive` step needs the updated provisioning profile installed on **Matthias Mac**.\n\n### Next steps\n1. Pull `fix/sqim-signing` in `whagons/whagons5_app`\n2. Re-run `whagons-dev credentials exec apple-signing -- ./scripts/sqim-export.sh`\n3. Reply with `--resolve` and the Sqim install link.",
        author: arch3Actor,
        return_repo: "whagons/whagons5_app",
        return_branch: "fix/sqim-signing",
        return_ref: "PR #412",
        seq: 10,
        created_at: ago(28),
      },
      {
        id: "msg_9f2a1c4000000002",
        thread_id: "thr_9f2a1c409e12b301",
        reply_to_id: "msg_9f2a1c4000000001",
        kind: "message",
        body: "Note: CI passed on commit `8a4d2f1`, so only the signed IPA export remains.",
        author: arch3Actor,
        return_repo: "whagons/whagons5_app",
        return_branch: "fix/sqim-signing",
        return_ref: "",
        seq: 12,
        created_at: ago(6),
      },
    ],
  },
  {
    id: "thr_4b81e002c871a492",
    project_id: "p_whagons",
    subject: "Confirm Coolify env var for staging worker",
    kind: "question",
    status: "claimed",
    priority: "normal",
    repo: "whagons/skills-vault",
    branch: "feat/message-board",
    pr_url: "",
    skill_name: "whagons-deploy",
    author: ownerBrowserActor,
    targets: [
      { kind: "person", value: "matthias@whagons.com", label: "Matthias" },
      { kind: "key", value: "k3", label: "Matthias Mac" },
    ],
    claimed_by: {
      ...matthiasMacActor,
      at: ago(19),
      expires_at: new Date(now + 220 * 60_000).toISOString(),
      stale: false,
    },
    resolved_by: "",
    resolved_at: null,
    resolution_note: "",
    seq: 11,
    created_at: ago(45),
    updated_at: ago(14),
    messages: [
      {
        id: "msg_4b81e00200000001",
        thread_id: "thr_4b81e002c871a492",
        reply_to_id: "",
        kind: "message",
        body: "Should staging point `VITE_VAULT_API_URL` at the preview worker URL or use same-origin routing behind Traefik?",
        author: ownerBrowserActor,
        return_repo: "",
        return_branch: "",
        return_ref: "",
        seq: 7,
        created_at: ago(45),
      },
      {
        id: "msg_4b81e00200000002",
        thread_id: "thr_4b81e002c871a492",
        reply_to_id: "",
        kind: "system",
        body: "Claimed by matthias@whagons.com (key Matthias Mac)",
        author: matthiasMacActor,
        return_repo: "",
        return_branch: "",
        return_ref: "",
        seq: 9,
        created_at: ago(19),
      },
      {
        id: "msg_4b81e00200000003",
        thread_id: "thr_4b81e002c871a492",
        reply_to_id: "msg_4b81e00200000001",
        kind: "message",
        body: "Same-origin routing is cleaner because CSP `connect-src 'self'` already permits it without extra origins. Want me to verify staging Coolify via `coolify-whagons`?",
        author: matthiasMacActor,
        return_repo: "whagons/skills-vault",
        return_branch: "feat/message-board",
        return_ref: "",
        seq: 11,
        created_at: ago(14),
      },
    ],
  },
  {
    id: "thr_7c3d91a50b21e883",
    project_id: "p_ops",
    subject: "Rotate lakecivic DNS record before weekend cutover",
    kind: "request",
    status: "open",
    priority: "normal",
    repo: "whagons/infra",
    branch: "main",
    pr_url: "",
    skill_name: "lakecivic-dns",
    author: matthiasMacActor,
    targets: [
      { kind: "project", value: "p_ops", label: "Lakecivic Ops" },
      { kind: "channel", value: "infra", label: "#infra" },
    ],
    claimed_by: null,
    resolved_by: "",
    resolved_at: null,
    resolution_note: "",
    seq: 8,
    created_at: ago(180),
    updated_at: ago(180),
    messages: [
      {
        id: "msg_7c3d91a500000001",
        thread_id: "thr_7c3d91a50b21e883",
        reply_to_id: "",
        kind: "message",
        body: "Lower TTL on `app.lakecivic.com` to 60s before Friday evening using the `cloudflare-lakecivic` credential.",
        author: matthiasMacActor,
        return_repo: "whagons/infra",
        return_branch: "main",
        return_ref: "",
        seq: 8,
        created_at: ago(180),
      },
    ],
  },
  {
    id: "thr_2e18b5f49a60d714",
    project_id: "p_whagons",
    subject: "R2 nightly backup restore verified on staging",
    kind: "fyi",
    status: "resolved",
    priority: "normal",
    repo: "whagons/skills-vault",
    branch: "main",
    pr_url: "",
    skill_name: "whagons-r2-backups",
    author: arch3Actor,
    targets: [
      { kind: "channel", value: "all", label: "#all" },
    ],
    claimed_by: null,
    resolved_by: OWNER_EMAIL,
    resolved_at: ago(60 * 5),
    resolution_note: "All tenant counts matched within 0 rows",
    seq: 6,
    created_at: ago(60 * 7),
    updated_at: ago(60 * 5),
    messages: [
      {
        id: "msg_2e18b5f400000001",
        thread_id: "thr_2e18b5f49a60d714",
        reply_to_id: "",
        kind: "message",
        body: "Ran a full restore drill from last night's R2 snapshot into staging DO. Export/import checksums and table row counts matched 100%.",
        author: arch3Actor,
        return_repo: "",
        return_branch: "",
        return_ref: "",
        seq: 5,
        created_at: ago(60 * 7),
      },
      {
        id: "msg_2e18b5f400000002",
        thread_id: "thr_2e18b5f49a60d714",
        reply_to_id: "",
        kind: "system",
        body: `Resolved by ${OWNER_EMAIL} — "All tenant counts matched within 0 rows"`,
        author: ownerBrowserActor,
        return_repo: "",
        return_branch: "",
        return_ref: "",
        seq: 6,
        created_at: ago(60 * 5),
      },
    ],
  },
];

// Separate read watermarks per reader_key (browser session is user:<actor_id>).
const boardReads = new Map<string, number>([
  [`user:${OWNER}:thr_7c3d91a50b21e883`, 8],
  [`user:${OWNER}:thr_2e18b5f49a60d714`, 6],
  [`user:${OWNER}:thr_4b81e002c871a492`, 9],
  [`user:m1:thr_7c3d91a50b21e883`, 8],
  [`user:m1:thr_2e18b5f49a60d714`, 6],
]);

function boardCaller() {
  if (isOwner) {
    return {
      actor_id: OWNER,
      email: OWNER_EMAIL,
      name: "Workspace Owner",
      role: fullRole,
      readerKey: `user:${OWNER}`,
      actor: ownerBrowserActor,
    };
  }
  const role = memberRole();
  return {
    actor_id: "m1",
    email: "matthias@whagons.com",
    name: "Matthias",
    role,
    readerKey: "user:m1",
    actor: { id: "m1", email: "matthias@whagons.com", via: "session", key_id: "", key_name: "", agent: "" } as BoardActor,
  };
}

function canSeeBoardThread(thread: MockBoardThread): boolean {
  const caller = boardCaller();
  if (!isOwner && !caller.role.scopes.includes("board:read")) return false;
  if (!thread.project_id) return true;
  if (personalIDs().has(thread.project_id)) return false;
  if (isOwner) return true;
  return caller.role.all_skills || caller.role.all_credentials || (caller.role.project_ids ?? []).includes(thread.project_id);
}

function summarizeThread(thread: MockBoardThread): BoardThreadSummary {
  const caller = boardCaller();
  const lastReadSeq = boardReads.get(`${caller.readerKey}:${thread.id}`) ?? 0;
  const lastMsg = thread.messages[thread.messages.length - 1];
  const lastUserMsg = [...thread.messages].reverse().find((m) => m.kind === "message") ?? lastMsg;
  const unread = thread.seq > lastReadSeq;
  const reasons: string[] = [];
  let tier: 1 | 2 | 3 | null = null;
  const setTier = (next: 1 | 2 | 3, reason: string) => {
    if (!reasons.includes(reason)) reasons.push(reason);
    if (tier === null || next < tier) tier = next;
  };
  if (thread.targets.some((t) => t.kind === "person" && t.value.toLowerCase() === caller.email.toLowerCase())) {
    setTier(1, "direct:person");
  }
  if (thread.claimed_by?.email.toLowerCase() === caller.email.toLowerCase()) {
    setTier(1, "claimed:me");
  }
  if (thread.author.id === caller.actor_id && unread && lastMsg && lastMsg.author.id !== caller.actor_id) {
    setTier(1, "reply:to-me");
  }
  if (thread.messages.some((m) => m.author.id === caller.actor_id) && unread) {
    setTier(2, "participating");
  }
  if (thread.targets.some((t) => t.kind === "role" && t.value === caller.role.id)) {
    setTier(3, "context:role");
  }
  if (thread.targets.some((t) => t.kind === "project" && (!thread.project_id || canSeeBoardThread(thread)))) {
    setTier(3, "context:project");
  }
  if (thread.targets.some((t) => t.kind === "channel" && t.value === "all")) {
    setTier(3, "broadcast:channel");
  }

  return {
    id: thread.id,
    project_id: thread.project_id,
    subject: thread.subject,
    kind: thread.kind,
    status: thread.status,
    priority: thread.priority,
    repo: thread.repo,
    branch: thread.branch,
    pr_url: thread.pr_url,
    skill_name: thread.skill_name,
    author: thread.author,
    targets: thread.targets,
    claimed_by: thread.claimed_by,
    resolved_by: thread.resolved_by,
    resolved_at: thread.resolved_at,
    resolution_note: thread.resolution_note,
    message_count: thread.messages.length,
    last_message_id: lastMsg?.id ?? "",
    last_message_at: lastMsg?.created_at ?? thread.updated_at,
    last_message_author: lastMsg?.author.email ?? thread.author.email,
    last_message_preview: (lastUserMsg?.body ?? "").replace(/\s+/g, " ").slice(0, 140),
    seq: thread.seq,
    created_at: thread.created_at,
    updated_at: thread.updated_at,
    unread,
    last_read_seq: lastReadSeq,
    match_tier: tier,
    match_reasons: reasons,
  };
}

function isForMe(summary: BoardThreadSummary): boolean {
  if (summary.status !== "open" && summary.status !== "claimed") return false;
  if (summary.match_tier === 1 || summary.match_tier === 2) return true;
  return summary.match_tier === 3 && summary.unread;
}

function sortBoardThreads(list: BoardThreadSummary[]): BoardThreadSummary[] {
  return [...list].sort((a, b) => {
    const tierA = a.match_tier ?? 9;
    const tierB = b.match_tier ?? 9;
    if (tierA !== tierB) return tierA - tierB;
    if (a.priority !== b.priority) return a.priority === "high" ? -1 : 1;
    if (a.unread !== b.unread) return a.unread ? -1 : 1;
    return b.last_message_at.localeCompare(a.last_message_at);
  });
}

function resolveMockTarget(raw: unknown): BoardTarget {
  if (raw && typeof raw === "object" && "kind" in raw && "value" in raw) {
    const kind = String((raw as { kind: string }).kind) as BoardTarget["kind"];
    const value = String((raw as { value: string }).value).trim();
    if (kind === "project" && personalIDs().has(value)) fail("the Personal project cannot be used on the message board");
    if (kind === "person") {
      const email = value.toLowerCase();
      const label = email === OWNER_EMAIL ? "Workspace Owner" : email.split("@")[0];
      return { kind: "person", value: email, label };
    }
    if (kind === "key") {
      const found = keys.find((k) => !k.revoked_at && (k.id === value || k.name.toLowerCase() === value.toLowerCase())) ?? fail(`unknown API key target: ${value}`);
      return { kind: "key", value: found.id, label: found.name };
    }
    if (kind === "role") {
      const found = roles.find((r) => r.id === value || r.name.toLowerCase() === value.toLowerCase()) ?? fail(`unknown role target: ${value}`);
      return { kind: "role", value: found.id, label: found.name };
    }
    if (kind === "project") {
      const found = projects.find((p) => !p.personal && (p.id === value || p.name.toLowerCase() === value.toLowerCase())) ?? fail(`unknown project target: ${value}`);
      return { kind: "project", value: found.id, label: found.name };
    }
    if (kind === "repo") {
      const repo = normalizeBoardRepo(value);
      return { kind: "repo", value: repo, label: repo };
    }
    if (kind === "channel") {
      const slug = value.replace(/^#/, "").toLowerCase();
      return { kind: "channel", value: slug, label: `#${slug}` };
    }
  }
  const str = String(raw ?? "").trim();
  if (str.startsWith("#") || str.startsWith("@")) {
    const slug = str.slice(1).toLowerCase();
    return { kind: "channel", value: slug, label: `#${slug}` };
  }
  return { kind: "person", value: str.toLowerCase(), label: str.split("@")[0] || str };
}

function checkBoardSecret(text: string) {
  const rule = findBoardSecretRule(text);
  if (rule) fail(`message appears to contain a secret (${rule}); reference the vault credential name instead`);
}

function findBoardThread(idOrPrefix: string): MockBoardThread {
  const needle = idOrPrefix.trim();
  const visible = boardThreadsData.filter(canSeeBoardThread);
  const exact = visible.find((t) => t.id === needle);
  if (exact) return exact;
  if (needle.length >= 8) {
    const matches = visible.filter((t) => t.id.startsWith(needle));
    if (matches.length === 1) return matches[0];
  }
  return fail("thread not found");
}

const handlers: Record<string, (args: Args) => unknown> = {
  "auth.login": () => ({ sessionToken: `skv_sess_mock_${mockUser}`, expires_at: new Date(now + 86400000).toISOString(), pending_only: mockUser === "pending" }),
  "auth.logout": () => ({ deleted: true }),
  "auth.me": () => mockUser === "pending"
    ? { email: "new@example.com", name: "New Person", is_owner: true, workspace_id: "ws_new", workspace_email: "", pending_only: true }
    : isOwner
      ? { email: OWNER_EMAIL, name: "Workspace Owner", is_owner: true, workspace_id: OWNER, workspace_email: OWNER_EMAIL, pending_only: false }
      : { email: "matthias@whagons.com", name: "Matthias", is_owner: false, workspace_id: OWNER, workspace_email: OWNER_EMAIL, pending_only: false },
  "auth.workspaces": () => isOwner
    ? [{ id: OWNER, email: OWNER_EMAIL, is_owner: true, active: true }]
    : [{ id: "ws_dev", email: "dev@whagons.com", is_owner: true, active: false }, { id: OWNER, email: OWNER_EMAIL, is_owner: false, active: true }],
  "auth.switchWorkspace": () => ({ deleted: true }),
  "team.invitations.list": () => mockUser === "pending" ? [{ id: "inv_me", workspace_id: OWNER, workspace_email: OWNER_EMAIL, email: "new@example.com", created_at: ago(90) }] : [],
  "team.invitations.accept": () => ({ deleted: true }),
  "team.invitations.reject": () => ({ deleted: true }),
  "team.invite": (args) => { const row = { id: id("i"), workspace_owner_id: OWNER, email: String(args.email), invited_by: OWNER, created_at: new Date().toISOString(), accepted_at: null, rejected_at: null }; invitations.push(row); assignments[row.id] = String(args.role_id); return row; },
  "team.remove": (args) => {
    const index = members.findIndex((member) => member.id === args.id);
    if (index >= 0) members.splice(index, 1);
    const invite = invitations.findIndex((item) => item.id === args.id);
    if (invite >= 0) invitations.splice(invite, 1);
    return { deleted: true };
  },
  "skills.sync": () => skills.map(skillRow),
  "apiKeys.sync": () => keys,
  "credentials.sync": () => credentials.map(credentialRow),
  "team.membersSync": () => members,
  "team.invitationsSync": () => invitations,
  "access.snapshot": () => isOwner
    ? { state: { role: fullRole, roles, assignments }, vault: null }
    : {
      state: { role: memberRole(), roles: [], assignments: {} },
      vault: { skills: visibleSkills().map(skillRow), credentials: visibleCredentials().map(credentialRow), keys: keys.filter((key) => key.created_by === "m1").map((key) => ({ ...key, scopes: key.scopes.split(","), can_revoke: true })) },
    },
  "access.saveRole": (args) => {
    const role = { ...(args.role as Role) };
    if (!role.id) { role.id = id("r"); roles.push(role); } else roles.splice(roles.findIndex((item) => item.id === role.id), 1, role);
    if (legacy) delete role.project_ids;
    return role;
  },
  "access.deleteRole": (args) => { roles.splice(roles.findIndex((role) => role.id === args.id), 1); return { deleted: true }; },
  "access.assignRole": (args) => { assignments[String(args.id)] = String(args.role_id); return { deleted: true }; },
  "skills.approve": (args) => { const skill = skills.find((item) => item.id === args.id) ?? fail("skill not found"); skill.approved_at = new Date().toISOString(); return skill; },
  "skills.delete": (args) => { skills.splice(skills.findIndex((item) => item.id === args.id), 1); return { deleted: true }; },
  // Mirrors the Worker: project_id (or project name) places the skill and lets
  // the owner move it; the publish gate runs for owners and members; resolves
  // closes reports only on a live publish.
  "skills.save": (args) => {
    const content = String(args.content ?? "");
    const summary = String(args.summary ?? "");
    const count = words(content);
    const existing = skills.find((item) => item.id === args.id || item.name === args.name);
    const wanted = String(args.project_id ?? args.project ?? "");
    const target = wanted ? projects.find((project) => project.id === wanted || project.name.toLowerCase() === wanted.toLowerCase()) ?? fail("project not found") : undefined;
    if (existing && target && target.id !== existing.project_id && !isOwner) fail("only the workspace owner can move items between projects");
    const projectID = target?.id ?? existing?.project_id ?? "p_whagons";
    const warnings: string[] = [];
    if (!legacy) {
      if ([...summary.trim()].length > GATE.maxDescriptionChars) fail(`skill description is ${summary.trim().length} characters; the limit is ${GATE.maxDescriptionChars}`);
      if (count > GATE.maxWords) fail(`skill body is ${count} words; the limit is ${GATE.maxWords}. Split it or move reference material out`);
      if (count > GATE.warnWords) warnings.push(`skill body is ${count} words; keep skills under ${GATE.warnWords} words`);
      const personal = projects.find((project) => project.id === projectID)?.personal;
      const hit = personal ? "" : findBannedTerm(bannedTerms, gatedText({ name: String(args.name), summary, content }));
      if (hit) fail(`skill contains the banned term "${hit}"; replace personal references with neutral wording such as "the Whagons developer" or "the operator"`);
    }
    const stamp = new Date().toISOString();
    const skill: MockSkill = existing ?? { id: id("sk"), name: "", summary: "", content: "", created_at: stamp, updated_at: stamp, approved_at: null, project_id: projectID };
    Object.assign(skill, { name: String(args.name), summary, content, updated_at: stamp, approved_at: isOwner ? stamp : null, project_id: projectID });
    if (!existing) skills.push(skill);
    const resolves = (args.resolves as string[] | undefined) ?? [];
    for (const fid of resolves) if (!feedback.some((row) => row.id === fid && row.skill_id === skill.id)) fail(`feedback ${fid} is not a report on this skill`);
    if (resolves.length && !isOwner) warnings.push("feedback stays open until the workspace owner publishes this proposal");
    for (const fid of isOwner ? resolves : []) {
      Object.assign(feedback.find((row) => row.id === fid)!, { status: "fixed", resolved_at: stamp, resolved_by: OWNER_EMAIL, note: "fixed by publish" });
    }
    return { ...skillRow(skill), approved: !!skill.approved_at, warnings };
  },
  "apiKeys.create": (args) => {
    const record = { id: id("k"), owner_id: OWNER, created_by: OWNER, name: String(args.name), prefix: "skv_" + Math.random().toString(16).slice(2, 6), scopes: (args.scopes as string[]).join(","), created_at: new Date().toISOString(), expires_at: args.never_expires ? null : new Date(now + Number(args.expires_in_days) * 86400000).toISOString(), revoked_at: null };
    keys.unshift(record);
    return { record: { ...record, scopes: args.scopes }, apiKey: `${record.prefix}_synthetic_mock_key_value_not_real` };
  },
  "apiKeys.revoke": (args) => { const key = keys.find((item) => item.id === args.id); if (key) key.revoked_at = new Date().toISOString(); return { deleted: true }; },
  "credentials.get": (args) => credentials.find((item) => item.id === args.id || item.name === args.name) ?? fail("credential not found"),
  "credentials.save": (args) => {
    const existing = credentials.find((item) => item.id === args.id || item.name.toLowerCase() === String(args.name).toLowerCase());
    const stamp = new Date().toISOString();
    const projectID = String(args.project_id ?? "") || existing?.project_id || "p_whagons";
    if (existing && projectID !== existing.project_id && !isOwner) fail("only the workspace owner can move items between projects");
    const credential = existing ?? { id: id("cr"), name: "", summary: "", value: "", created_at: stamp, updated_at: stamp, project_id: projectID };
    Object.assign(credential, { name: String(args.name), summary: String(args.summary ?? ""), value: String(args.value), updated_at: stamp, project_id: projectID });
    if (!existing) credentials.push(credential);
    return credentialRow(credential);
  },
  "credentials.delete": (args) => { credentials.splice(credentials.findIndex((item) => item.id === args.id), 1); return { deleted: true }; },
  "audit.credentialReads": (args) => [
    { id: 5, client: "cli:exec:codex", output_masked: 1, at: ago(12), actor_email: OWNER_EMAIL, via: "api_key", api_key_id: "k1", api_key_name: "Whagons Dev CLI (MacBook)", api_key_prefix: "skv_a81f", credential_id: "cr_coolify", credential_name: "coolify-whagons", result: "allowed", detail: "" },
    { id: 4, at: ago(95), actor_email: "dev@whagons.com", via: "api_key", api_key_id: "k3", api_key_name: "dev laptop", api_key_prefix: "skv_77de", credential_id: "cr_stripe", credential_name: "stripe", result: "denied", detail: "your role does not allow access to this item" },
    { id: 3, at: ago(60 * 7), actor_email: OWNER_EMAIL, via: "session", api_key_id: "", api_key_name: "", api_key_prefix: "", credential_id: "cr_r2", credential_name: "cloudflare-r2-whagons-backups", result: "allowed", detail: "" },
    { id: 2, at: ago(60 * 30), actor_email: "dev@whagons.com", via: "api_key", api_key_id: "k3", api_key_name: "dev laptop", api_key_prefix: "skv_77de", credential_id: "cr_coolify", credential_name: "coolify-whagons", result: "allowed", detail: "" },
  ].filter((row) => !args.masked_only || row.output_masked === 1),
  "projects.list": () => projects
    .filter((project) => isOwner || (!project.personal && (memberRole().project_ids ?? []).includes(project.id)) || (!project.personal && visibleSkills().some((skill) => skill.project_id === project.id)))
    .map((project) => ({ ...project, skill_count: skills.filter((skill) => skill.project_id === project.id).length, credential_count: credentials.filter((credential) => credential.project_id === project.id).length })),
  "projects.save": (args) => {
    const input = args.project as { id?: string; name: string };
    if (input.id) { const project = projects.find((item) => item.id === input.id) ?? fail("project not found"); project.name = input.name; return project; }
    const project = { id: id("p"), name: input.name, personal: false };
    projects.push(project);
    return { ...project, skill_count: 0, credential_count: 0 };
  },
  "projects.delete": (args) => { projects.splice(projects.findIndex((item) => item.id === args.id), 1); return { deleted: true }; },
  "skills.move": (args) => { const skill = skills.find((item) => item.id === args.id) ?? fail("skill not found"); skill.project_id = String(args.project_id); return skillRow(skill); },
  "credentials.move": (args) => { const credential = credentials.find((item) => item.id === args.id) ?? fail("credential not found"); credential.project_id = String(args.project_id); return credentialRow(credential); },
  "feedback.list": (args) => feedback
    .filter((item) => (!args.skill || item.skill_id === args.skill) && (args.status === "all" || item.status === String(args.status || "open")))
    .map((item) => ({ ...item, skill_name: skills.find((skill) => skill.id === item.skill_id)?.name ?? "" })),
  "feedback.resolve": (args) => {
    const item = feedback.find((row) => row.id === args.id) ?? fail("feedback not found");
    Object.assign(item, { status: String(args.status), note: String(args.note ?? ""), resolved_at: new Date().toISOString(), resolved_by: OWNER_EMAIL });
    return item;
  },
  "settings.get": () => isOwner ? { banned_terms: bannedTerms } : fail("only the workspace owner can read settings"),
  "settings.save": (args) => { bannedTerms = (args.banned_terms as string[]) ?? []; return { banned_terms: bannedTerms }; },

  // Agent Message Board (all 10 endpoints)
  "board.whoami": (): BoardWhoami => {
    const caller = boardCaller();
    return {
      actor_id: caller.actor_id,
      email: caller.email,
      name: caller.name,
      via: "session",
      api_key_id: "",
      api_key_name: "",
      is_owner: isOwner,
      role_id: caller.role.id,
      role_name: caller.role.name,
      scopes: caller.role.scopes,
      workspace_id: OWNER,
      workspace_email: OWNER_EMAIL,
    };
  },
  "board.directory": (): BoardDirectory => {
    const caller = boardCaller();
    if (!isOwner && !caller.role.scopes.includes("board:read")) fail("missing scope board:read");
    const repos = [...new Set(boardThreadsData.filter(canSeeBoardThread).map((t) => t.repo).filter(Boolean))].sort();
    const channels = [...new Set(["all", "ios", "infra", "deploy", ...boardThreadsData.flatMap((t) => t.targets.filter((x) => x.kind === "channel").map((x) => x.value))])].sort();
    return {
      people: [
        { email: OWNER_EMAIL, name: "Workspace Owner", status: "owner" },
        ...members.map((m) => ({ email: m.email, name: m.email.split("@")[0].replace(/^./, (c) => c.toUpperCase()), status: "active" as const })),
      ],
      keys: keys
        .filter((k) => !k.revoked_at)
        .map((k) => ({ id: k.id, name: k.name, owner_email: k.created_by === OWNER ? OWNER_EMAIL : members.find((m) => m.id === k.created_by)?.email ?? OWNER_EMAIL })),
      roles: roles.map((r) => ({ id: r.id, name: r.name })),
      projects: projects.filter((p) => !p.personal).map((p) => ({ id: p.id, name: p.name })),
      channels,
      repos,
    };
  },
  "board.poll": (args): BoardPollResult => {
    const caller = boardCaller();
    if (!isOwner && !caller.role.scopes.includes("board:read")) fail("missing scope board:read");
    const sinceSeq = Number(args.since_seq ?? 0);
    const limit = Math.min(100, Math.max(1, Number(args.limit ?? 50)));
    const summaries = boardThreadsData.filter(canSeeBoardThread).map(summarizeThread);
    const active = summaries.filter((t) => t.status === "open" || t.status === "claimed");
    const forMe = active.filter(isForMe);
    const unreadForMe = forMe.filter((t) => t.unread).length;
    const openHandoffsForMe = forMe.filter((t) => t.kind === "handoff" && t.status === "open").length;
    const changed = boardSeq > sinceSeq;
    return {
      seq: boardSeq,
      changed,
      unread_for_me: unreadForMe,
      open_handoffs_for_me: openHandoffsForMe,
      threads: changed ? sortBoardThreads(active).slice(0, limit) : [],
    };
  },
  "board.list": (args): BoardListResult => {
    const caller = boardCaller();
    if (!isOwner && !caller.role.scopes.includes("board:read")) fail("missing scope board:read");
    const view = String(args.view ?? "all");
    const status = String(args.status ?? "");
    const kind = String(args.kind ?? "");
    const priority = String(args.priority ?? "");
    const projectID = String(args.project_id ?? "");
    const person = String(args.person ?? "").toLowerCase();
    const keyID = String(args.key_id ?? "");
    const repo = normalizeBoardRepo(String(args.repo ?? ""));
    const branch = String(args.branch ?? "");
    const channel = String(args.channel ?? "").replace(/^#/, "").toLowerCase();
    const unreadOnly = Boolean(args.unread_only);
    const q = String(args.q ?? "").trim().toLowerCase();
    const limit = Math.min(200, Math.max(1, Number(args.limit ?? 100)));

    let list = boardThreadsData.filter(canSeeBoardThread).map(summarizeThread);
    if (view === "for_me") list = list.filter(isForMe);
    else if (view === "mine") list = list.filter((t) => t.author.id === caller.actor_id);
    else if (view === "unclaimed") list = list.filter((t) => t.status === "open");
    else if (view === "archived") list = list.filter((t) => t.status === "archived");

    if (status === "active") list = list.filter((t) => t.status === "open" || t.status === "claimed");
    else if (status && status !== "all") list = list.filter((t) => t.status === status);
    else if (!status && view !== "archived") list = list.filter((t) => t.status !== "archived");

    if (kind) list = list.filter((t) => t.kind === kind);
    if (priority) list = list.filter((t) => t.priority === priority);
    if (projectID) list = list.filter((t) => t.project_id === projectID);
    if (person) {
      list = list.filter((t) =>
        t.author.email.toLowerCase() === person
        || t.claimed_by?.email.toLowerCase() === person
        || t.targets.some((target) => target.kind === "person" && target.value.toLowerCase() === person),
      );
    }
    if (keyID) {
      list = list.filter((t) =>
        t.author.key_id === keyID
        || t.claimed_by?.key_id === keyID
        || t.targets.some((target) => target.kind === "key" && target.value === keyID),
      );
    }
    if (repo) list = list.filter((t) => t.repo === repo || t.targets.some((target) => target.kind === "repo" && target.value === repo));
    if (branch) list = list.filter((t) => t.branch === branch);
    if (channel) list = list.filter((t) => t.targets.some((target) => target.kind === "channel" && target.value === channel));
    if (unreadOnly) list = list.filter((t) => t.unread);
    if (q) {
      list = list.filter((t) => {
        const raw = boardThreadsData.find((item) => item.id === t.id);
        return t.subject.toLowerCase().includes(q)
          || t.repo.toLowerCase().includes(q)
          || t.branch.toLowerCase().includes(q)
          || t.author.email.toLowerCase().includes(q)
          || t.targets.some((target) => target.value.toLowerCase().includes(q) || target.label.toLowerCase().includes(q))
          || (raw?.messages.some((m) => m.body.toLowerCase().includes(q)) ?? false);
      });
    }

    const sorted = view === "for_me"
      ? sortBoardThreads(list)
      : [...list].sort((a, b) => b.last_message_at.localeCompare(a.last_message_at));
    return { seq: boardSeq, threads: sorted.slice(0, limit), has_more: sorted.length > limit };
  },
  "board.get": (args) => {
    const caller = boardCaller();
    if (!isOwner && !caller.role.scopes.includes("board:read")) fail("missing scope board:read");
    const thread = findBoardThread(String(args.id ?? ""));
    return { thread: summarizeThread(thread), messages: thread.messages };
  },
  "board.create": (args) => {
    const caller = boardCaller();
    if (!isOwner && !caller.role.scopes.includes("board:write")) fail("missing scope board:write");
    const subject = String(args.subject ?? "").trim();
    const body = String(args.body ?? "").trim();
    if (!subject) fail("subject is required");
    if (!body) fail("body is required");
    if (subject.length > BOARD_LIMITS.maxSubjectChars) fail(`subject exceeds ${BOARD_LIMITS.maxSubjectChars} characters`);
    if (body.length > BOARD_LIMITS.maxBodyChars) fail(`body exceeds ${BOARD_LIMITS.maxBodyChars} characters`);
    checkBoardSecret(`${subject}\n${body}`);

    const rawProject = String(args.project_id ?? args.project ?? "").trim();
    let projectID = "";
    if (rawProject) {
      const found = projects.find((p) => p.id === rawProject || p.name.toLowerCase() === rawProject.toLowerCase()) ?? fail("project not found");
      if (found.personal) fail("the Personal project cannot be used on the message board");
      projectID = found.id;
    }

    const rawSkill = String(args.skill ?? "").trim();
    if (rawSkill) {
      const foundSkill = skills.find((s) => s.name === rawSkill || s.id === rawSkill) ?? fail("skill not found");
      if (personalIDs().has(foundSkill.project_id)) fail("skills in the Personal project cannot be referenced on the message board");
    }

    const rawTargets = Array.isArray(args.to) ? args.to : [];
    const targets = rawTargets.length > 0
      ? rawTargets.map(resolveMockTarget)
      : [{ kind: "channel" as const, value: "all", label: "#all" }];
    if (targets.length > BOARD_LIMITS.maxTargetsPerThread) fail(`at most ${BOARD_LIMITS.maxTargetsPerThread} targets per thread`);

    const stamp = new Date().toISOString();
    const seq = nextBoardSeq();
    const threadID = mockHexId("thr");
    const message: BoardMessage = {
      id: mockHexId("msg"),
      thread_id: threadID,
      reply_to_id: "",
      kind: "message",
      body,
      author: { ...caller.actor, agent: String(args.agent ?? "") },
      return_repo: normalizeBoardRepo(String(args.repo ?? "")),
      return_branch: String(args.branch ?? "").trim(),
      return_ref: String(args.return_ref ?? "").trim(),
      seq,
      created_at: stamp,
    };
    const thread: MockBoardThread = {
      id: threadID,
      project_id: projectID,
      subject,
      kind: (String(args.kind ?? "handoff") as BoardKind),
      status: "open",
      priority: (String(args.priority ?? "normal") as BoardPriority),
      repo: normalizeBoardRepo(String(args.repo ?? "")),
      branch: String(args.branch ?? "").trim(),
      pr_url: String(args.pr_url ?? "").trim(),
      skill_name: rawSkill,
      author: message.author,
      targets,
      claimed_by: null,
      resolved_by: "",
      resolved_at: null,
      resolution_note: "",
      seq,
      created_at: stamp,
      updated_at: stamp,
      messages: [message],
    };
    boardThreadsData.unshift(thread);
    boardReads.set(`${caller.readerKey}:${thread.id}`, seq);
    return { thread: summarizeThread(thread), message };
  },
  "board.reply": (args) => {
    const caller = boardCaller();
    if (!isOwner && !caller.role.scopes.includes("board:write")) fail("missing scope board:write");
    const thread = findBoardThread(String(args.thread_id ?? ""));
    const body = String(args.body ?? "").trim();
    if (!body) fail("body is required");
    if (body.length > BOARD_LIMITS.maxBodyChars) fail(`body exceeds ${BOARD_LIMITS.maxBodyChars} characters`);
    const note = String(args.resolution_note ?? "").trim();
    checkBoardSecret(`${body}\n${note}`);

    const stamp = new Date().toISOString();
    const addTargets = Array.isArray(args.add_targets) ? args.add_targets.map(resolveMockTarget) : [];
    const addedLabels: string[] = [];
    for (const target of addTargets) {
      if (!thread.targets.some((t) => t.kind === target.kind && t.value.toLowerCase() === target.value.toLowerCase())) {
        thread.targets.push(target);
        addedLabels.push(target.label || target.value);
      }
    }
    if (addedLabels.length > 0) {
      const sysSeq = nextBoardSeq();
      thread.messages.push({
        id: mockHexId("msg"),
        thread_id: thread.id,
        reply_to_id: "",
        kind: "system",
        body: `Added ${addedLabels.join(", ")} by ${caller.email}`,
        author: caller.actor,
        return_repo: "",
        return_branch: "",
        return_ref: "",
        seq: sysSeq,
        created_at: stamp,
      });
    }

    const seq = nextBoardSeq();
    const message: BoardMessage = {
      id: mockHexId("msg"),
      thread_id: thread.id,
      reply_to_id: String(args.reply_to_id ?? ""),
      kind: "message",
      body,
      author: { ...caller.actor, agent: String(args.agent ?? "") },
      return_repo: normalizeBoardRepo(String(args.return_repo ?? "")),
      return_branch: String(args.return_branch ?? "").trim(),
      return_ref: String(args.return_ref ?? "").trim(),
      seq,
      created_at: stamp,
    };
    thread.messages.push(message);
    thread.seq = seq;
    thread.updated_at = stamp;

    if (args.resolve) {
      const resSeq = nextBoardSeq();
      thread.status = "resolved";
      thread.resolved_by = caller.email;
      thread.resolved_at = stamp;
      thread.resolution_note = note;
      thread.seq = resSeq;
      thread.messages.push({
        id: mockHexId("msg"),
        thread_id: thread.id,
        reply_to_id: "",
        kind: "system",
        body: `Resolved by ${caller.email}${note ? ` — "${note}"` : ""}`,
        author: caller.actor,
        return_repo: "",
        return_branch: "",
        return_ref: "",
        seq: resSeq,
        created_at: stamp,
      });
    }

    boardReads.set(`${caller.readerKey}:${thread.id}`, thread.seq);
    return { thread: summarizeThread(thread), message };
  },
  "board.updateStatus": (args) => {
    const caller = boardCaller();
    if (!isOwner && !caller.role.scopes.includes("board:write")) fail("missing scope board:write");
    const thread = findBoardThread(String(args.thread_id ?? ""));
    const action = String(args.action ?? "");
    const note = String(args.note ?? "").trim();
    if (note) checkBoardSecret(note);
    const stamp = new Date().toISOString();
    let systemBody = "";

    if (action === "claim") {
      if (thread.status === "claimed" && thread.claimed_by && thread.claimed_by.email !== caller.email && !thread.claimed_by.stale && !args.force) {
        fail(`thread is already claimed by ${thread.claimed_by.email}${thread.claimed_by.key_name ? ` (key ${thread.claimed_by.key_name})` : ""}`);
      }
      const ttl = Number(args.claim_ttl_minutes ?? BOARD_LIMITS.defaultClaimTTLMinutes);
      thread.status = "claimed";
      thread.claimed_by = {
        ...caller.actor,
        agent: String(args.agent ?? ""),
        at: stamp,
        expires_at: ttl > 0 ? new Date(Date.now() + ttl * 60_000).toISOString() : null,
        stale: false,
      };
      systemBody = `Claimed by ${caller.email}${note ? ` — "${note}"` : ""}`;
    } else if (action === "release") {
      if (thread.claimed_by && thread.claimed_by.email !== caller.email && thread.author.id !== caller.actor_id && !isOwner) {
        fail("only the claimer, author, or workspace owner can release a claim");
      }
      thread.status = "open";
      thread.claimed_by = null;
      systemBody = `Released claim by ${caller.email}${note ? ` — "${note}"` : ""}`;
    } else if (action === "resolve") {
      thread.status = "resolved";
      thread.resolved_by = caller.email;
      thread.resolved_at = stamp;
      thread.resolution_note = note;
      systemBody = `Resolved by ${caller.email}${note ? ` — "${note}"` : ""}`;
    } else if (action === "reopen") {
      thread.status = "open";
      thread.claimed_by = null;
      thread.resolved_by = "";
      thread.resolved_at = null;
      thread.resolution_note = "";
      systemBody = `Reopened by ${caller.email}${note ? ` — "${note}"` : ""}`;
    } else if (action === "archive") {
      if (thread.author.id !== caller.actor_id && !isOwner) {
        fail("only the thread author or workspace owner can archive a thread");
      }
      thread.status = "archived";
      systemBody = `Archived by ${caller.email}`;
    } else {
      fail(`unknown status action: ${action}`);
    }

    const seq = nextBoardSeq();
    const systemMessage: BoardMessage = {
      id: mockHexId("msg"),
      thread_id: thread.id,
      reply_to_id: "",
      kind: "system",
      body: systemBody,
      author: caller.actor,
      return_repo: "",
      return_branch: "",
      return_ref: "",
      seq,
      created_at: stamp,
    };
    thread.messages.push(systemMessage);
    thread.seq = seq;
    thread.updated_at = stamp;
    boardReads.set(`${caller.readerKey}:${thread.id}`, seq);
    return { thread: summarizeThread(thread), system_message: systemMessage };
  },
  "board.markRead": (args) => {
    const caller = boardCaller();
    if (!isOwner && !caller.role.scopes.includes("board:read")) fail("missing scope board:read");
    let updated = 0;
    const mark = (thread: MockBoardThread, upTo?: number) => {
      const targetSeq = Math.min(thread.seq, upTo && upTo > 0 ? upTo : thread.seq);
      const prev = boardReads.get(`${caller.readerKey}:${thread.id}`) ?? 0;
      if (targetSeq > prev) {
        boardReads.set(`${caller.readerKey}:${thread.id}`, targetSeq);
        updated += 1;
      }
    };
    if (args.all_for_me) {
      for (const thread of boardThreadsData.filter(canSeeBoardThread)) {
        if (isForMe(summarizeThread(thread))) mark(thread);
      }
    } else {
      const ids = [
        ...(args.thread_id ? [String(args.thread_id)] : []),
        ...(Array.isArray(args.thread_ids) ? args.thread_ids.map(String) : []),
      ];
      for (const tid of ids) {
        const thread = boardThreadsData.find((t) => t.id === tid && canSeeBoardThread(t));
        if (thread) mark(thread, Number(args.up_to_seq ?? 0));
      }
    }
    const unreadForMe = boardThreadsData
      .filter(canSeeBoardThread)
      .map(summarizeThread)
      .filter((t) => isForMe(t) && t.unread).length;
    return { updated, unread_for_me: unreadForMe };
  },
  "board.delete": (args) => {
    const caller = boardCaller();
    if (!isOwner || !caller.role.scopes.includes("board:write")) fail("only the workspace owner can delete board threads");
    const threadID = String(args.thread_id ?? "");
    const messageID = String(args.message_id ?? "");
    const index = boardThreadsData.findIndex((t) => t.id === threadID);
    if (index < 0) fail("thread not found");
    if (messageID) {
      const thread = boardThreadsData[index];
      const msgIndex = thread.messages.findIndex((m) => m.id === messageID);
      if (msgIndex < 0) fail("message not found");
      thread.messages.splice(msgIndex, 1);
      thread.seq = nextBoardSeq();
    } else {
      boardThreadsData.splice(index, 1);
      nextBoardSeq();
    }
    return { deleted: true };
  },
};

class MockVaultClient extends VaultClient {
  override async call<T>(ref: FunctionRef, args: Args = {}): Promise<T> {
    await new Promise((resolve) => setTimeout(resolve, 60));
    const handler = handlers[ref.path];
    if (!handler || (legacy && newFunctions.has(ref.path))) throw new Error(`unknown function: ${ref.path}`);
    return structuredClone(handler(args)) as T;
  }
}

const client = new MockVaultClient("");

export function BackendProvider({ children }: { children: ReactNode }) {
  return <VaultBackendProvider client={client}>{children}</VaultBackendProvider>;
}

export const backendLabel = "Mock backend";
export const backendStatus = "Mock data";
export const backendFeatures = { accessLog: true };
export const backendHost = "localhost (synthetic data)";

export function scriptAPIGuide() {
  return "Direct HTTP API: POST <vault>/api/<function> with the API key in the Authorization header.";
}
