// Dev-only in-memory backend for rendering the UI without a Worker or Google
// sign-in. Selected only by `vite --mode mock` (vite.config.ts); production
// builds never include it. Synthetic data only.
//
// URL flags (reload after changing):
//   ?mock_user=owner|member|pending|signedout   who is signed in (default owner)
//   ?mock_legacy=1                              backend without projects/feedback/settings
import type { ReactNode } from "react";
import { GATE, countWords, findBannedTerm, gatedText } from "../../shared/vault-api.ts";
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
  { id: "k1", owner_id: OWNER, created_by: OWNER, name: "Whagons Dev CLI (MacBook)", prefix: "skv_a81f", scopes: "skills:read,skills:write,credentials:read,credentials:write,keys:read,keys:revoke", created_at: ago(60 * 24 * 20), expires_at: new Date(now + 86400000 * 345).toISOString(), revoked_at: null as string | null },
  { id: "k2", owner_id: OWNER, created_by: OWNER, name: "CI runner", prefix: "skv_09cc", scopes: "skills:read", created_at: ago(60 * 24 * 5), expires_at: new Date(now + 86400000 * 25).toISOString(), revoked_at: null as string | null },
  { id: "k3", owner_id: OWNER, created_by: "m1", name: "dev laptop", prefix: "skv_77de", scopes: "skills:read,credentials:read", created_at: ago(60 * 24 * 2), expires_at: null as string | null, revoked_at: null as string | null },
];

const members = [
  { id: "m1", workspace_owner_id: OWNER, email: "dev@whagons.com", invited_by: OWNER, created_at: ago(60 * 24 * 30) },
  { id: "m2", workspace_owner_id: OWNER, email: "designer@whagons.com", invited_by: OWNER, created_at: ago(60 * 24 * 10) },
];
const invitations = [
  { id: "i1", workspace_owner_id: OWNER, email: "contractor@example.com", invited_by: OWNER, created_at: ago(60 * 5), accepted_at: null as string | null, rejected_at: null as string | null },
];

type Role = { id: string; name: string; description: string; scopes: string[]; all_skills: boolean; skill_ids: string[]; all_credentials: boolean; credential_ids: string[]; project_ids?: string[] };
const fullRole: Role = { id: "full", name: "Full access", description: "Everything except team administration", scopes: ["skills:read", "skills:write", "credentials:read", "credentials:write", "keys:read", "keys:revoke"], all_skills: true, skill_ids: [], all_credentials: true, credential_ids: [] };
const roles: Role[] = [
  fullRole,
  { id: "r_dev", name: "Developer", description: "Whagons project, read-only credentials", scopes: ["skills:read", "skills:write", "credentials:read"], all_skills: false, skill_ids: ["sk_dns"], all_credentials: false, credential_ids: [], project_ids: ["p_whagons"] },
  { id: "r_read", name: "Read only", description: "Skills only", scopes: ["skills:read"], all_skills: true, skill_ids: [], all_credentials: false, credential_ids: [], project_ids: [] },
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

const newFunctions = new Set(["projects.list", "projects.save", "projects.delete", "skills.move", "credentials.move", "feedback.list", "feedback.resolve", "feedback.report", "settings.get", "settings.save"]);

const handlers: Record<string, (args: Args) => unknown> = {
  "auth.login": () => ({ sessionToken: `skv_sess_mock_${mockUser}`, expires_at: new Date(now + 86400000).toISOString(), pending_only: mockUser === "pending" }),
  "auth.logout": () => ({ deleted: true }),
  "auth.me": () => mockUser === "pending"
    ? { email: "new@example.com", name: "New Person", is_owner: true, workspace_id: "ws_new", workspace_email: "", pending_only: true }
    : isOwner
      ? { email: OWNER_EMAIL, name: "Workspace Owner", is_owner: true, workspace_id: OWNER, workspace_email: OWNER_EMAIL, pending_only: false }
      : { email: "dev@whagons.com", name: "Dev Member", is_owner: false, workspace_id: OWNER, workspace_email: OWNER_EMAIL, pending_only: false },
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
  "audit.credentialReads": () => [
    { id: 5, at: ago(12), actor_email: OWNER_EMAIL, via: "api_key", api_key_id: "k1", api_key_name: "Whagons Dev CLI (MacBook)", api_key_prefix: "skv_a81f", credential_id: "cr_coolify", credential_name: "coolify-whagons", result: "allowed", detail: "" },
    { id: 4, at: ago(95), actor_email: "dev@whagons.com", via: "api_key", api_key_id: "k3", api_key_name: "dev laptop", api_key_prefix: "skv_77de", credential_id: "cr_stripe", credential_name: "stripe", result: "denied", detail: "your role does not allow access to this item" },
    { id: 3, at: ago(60 * 7), actor_email: OWNER_EMAIL, via: "session", api_key_id: "", api_key_name: "", api_key_prefix: "", credential_id: "cr_r2", credential_name: "cloudflare-r2-whagons-backups", result: "allowed", detail: "" },
    { id: 2, at: ago(60 * 30), actor_email: "dev@whagons.com", via: "api_key", api_key_id: "k3", api_key_name: "dev laptop", api_key_prefix: "skv_77de", credential_id: "cr_coolify", credential_name: "coolify-whagons", result: "allowed", detail: "" },
  ],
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
