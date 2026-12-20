// Shapes and publish-gate rules shared by the Worker (worker/src) and the vault
// UI (src). One definition, so the UI's checks and the records it reads cannot
// drift from what the Worker enforces and returns. Plain TypeScript with no
// runtime dependencies: the Worker, Vite and `node --experimental-strip-types`
// all load it as is. See docs/cloudflare/API.md.

// ---------------------------------------------------------------------------
// Records

export type Project = { id: string; name: string; personal: boolean; skill_count: number; credential_count: number };

export const FEEDBACK_KINDS = ["wrong", "outdated", "unclear", "other"] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];
export const FEEDBACK_STATUSES = ["open", "fixed", "dismissed"] as const;
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];
// feedback.list accepts one status or "all" (every status in one call).
export type FeedbackListStatus = FeedbackStatus | "all";

export type Feedback = {
  id: string;
  skill_id: string;
  skill_name: string;
  kind: FeedbackKind;
  body: string;
  status: FeedbackStatus;
  author: string;
  skill_revision: string;
  created_at: string;
  resolved_at: string | null;
  resolved_by: string | null;
  note: string;
};

export type WorkspaceSettings = { banned_terms: string[] };

// skills.list / agent.skills.list / skills.move rows.
export type SkillMeta = {
  id: string; name: string; summary: string; created_at: string; updated_at: string; approved: boolean;
  project_id: string; word_count: number; open_feedback: number;
};

// skills.sync (owner) and access.snapshot vault.skills (member) rows.
export type SkillSyncRow = {
  id: string; owner_id: string; name: string; summary: string; content: string; created_at: string; updated_at: string;
  approved_at: string | null; approved_by: string; project_id: string; word_count: number; open_feedback: number;
};

export type CredentialVisibility = "personal" | "shared";
export type CredentialMeta = {
  id: string; name: string; summary: string; created_at: string; updated_at: string; project_id: string;
  visibility?: CredentialVisibility;
};

// credentials.sync (owner) and access.snapshot vault.credentials (member) rows.
export type CredentialSyncRow = CredentialMeta & { owner_id: string; can_manage?: boolean; creator_label?: string };

// skills.save / agent.skills.upload result. `warnings` is always present
// (empty when the publish gate had nothing to say).
export type SavedSkill = SkillMeta & { content: string; warnings: string[] };

export type AccessRole = {
  id: string;
  name: string;
  description: string;
  scopes: string[];
  all_skills: boolean;
  skill_ids: string[];
  all_credentials: boolean;
  credential_ids: string[];
  // Grants every item in these projects (never Personal). access.saveRole
  // without project_ids keeps the role's existing project grants.
  project_ids: string[];
};

// ---------------------------------------------------------------------------
// Publish gate (enforced by the Worker on skills.save, agent.skills.upload,
// member proposals and skills.approve; mirrored by the UI as a preview).
// Size limits apply to every project; banned terms to every project except
// Personal.

export const GATE = { warnWords: 1000, maxWords: 2000, maxDescriptionChars: 300, maxBannedTerms: 200, maxBannedTermChars: 100 } as const;

export function splitFrontmatter(content: string): { frontmatter: string; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  return match ? { frontmatter: match[1], body: content.slice(match[0].length) } : { frontmatter: "", body: content };
}

// Words in the SKILL.md body; the YAML frontmatter does not count.
export function countWords(content: string): number {
  return splitFrontmatter(content).body.split(/\s+/u).filter(Boolean).length;
}

export function frontmatterDescription(content: string): string {
  for (const line of splitFrontmatter(content).frontmatter.split(/\r?\n/)) {
    const match = /^description\s*:\s*(.*)$/.exec(line);
    if (match) return match[1].trim().replace(/^["']|["']$/g, "");
  }
  return "";
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function bannedTermPattern(term: string): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(term)}(?![\\p{L}\\p{N}_])`, "iu");
}

// Every banned term in the text: case-insensitive, whole word (the term may
// not touch a letter, digit or underscore on either side).
export function findBannedTerms(terms: readonly string[], text: string): string[] {
  const found: string[] = [];
  for (const term of terms) {
    const trimmed = term.trim();
    if (trimmed && bannedTermPattern(trimmed).test(text)) found.push(trimmed);
  }
  return found;
}

export function findBannedTerm(terms: readonly string[], text: string): string {
  return findBannedTerms(terms, text)[0] ?? "";
}

// The text the banned-term check reads.
export function gatedText(skill: { name: string; summary: string; content: string }): string {
  return `${skill.name}\n${skill.summary}\n${skill.content}`;
}

// ---------------------------------------------------------------------------
// Agent Message Board (shared by Worker, Web UI, and documented in
// docs/message-board/DESIGN.md).

export const BOARD_KINDS = ["handoff", "question", "request", "fyi"] as const;
export type BoardKind = (typeof BOARD_KINDS)[number];

export const BOARD_STATUSES = ["open", "claimed", "resolved", "archived"] as const;
export type BoardStatus = (typeof BOARD_STATUSES)[number];

export const BOARD_PRIORITIES = ["normal", "high"] as const;
export type BoardPriority = (typeof BOARD_PRIORITIES)[number];

export const BOARD_TARGET_KINDS = ["person", "key", "role", "project", "repo", "channel"] as const;
export type BoardTargetKind = (typeof BOARD_TARGET_KINDS)[number];

export type BoardTarget = {
  kind: BoardTargetKind;
  value: string;
  label: string;
};

export type BoardActor = {
  id: string;
  email: string;
  via: "session" | "api_key";
  key_id: string;
  key_name: string;
  agent: string;
};

export type BoardClaim = BoardActor & {
  at: string;
  expires_at: string | null;
  stale: boolean;
};

export type BoardThreadSummary = {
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
  message_count: number;
  last_message_id: string;
  last_message_at: string;
  last_message_author: string;
  last_message_preview: string;
  seq: number;
  created_at: string;
  updated_at: string;
  unread: boolean;
  last_read_seq: number;
  match_tier: 1 | 2 | 3 | null;
  match_reasons: string[];
};

export type BoardMessage = {
  id: string;
  thread_id: string;
  reply_to_id: string;
  kind: "message" | "system";
  body: string;
  author: BoardActor;
  return_repo: string;
  return_branch: string;
  return_ref: string;
  seq: number;
  created_at: string;
};

export type BoardWhoami = {
  actor_id: string;
  email: string;
  name: string;
  via: "session" | "api_key";
  api_key_id: string;
  api_key_name: string;
  is_owner: boolean;
  role_id: string;
  role_name: string;
  scopes: string[];
  workspace_id: string;
  workspace_email: string;
};

export type BoardDirectory = {
  people: Array<{ email: string; name: string; status: "owner" | "active" | "pending" }>;
  keys: Array<{ id: string; name: string; owner_email: string }>;
  roles: Array<{ id: string; name: string }>;
  projects: Array<{ id: string; name: string }>;
  channels: string[];
  repos: string[];
};

export type BoardPollResult = {
  seq: number;
  changed: boolean;
  unread_for_me: number;
  open_handoffs_for_me: number;
  threads: BoardThreadSummary[];
};

export type BoardListResult = {
  seq: number;
  threads: BoardThreadSummary[];
  has_more: boolean;
};

export const BOARD_LIMITS = {
  maxSubjectChars: 200,
  maxBodyChars: 16_000,
  maxNoteChars: 1_000,
  maxTargetsPerThread: 16,
  maxMessagesPerThread: 200,
  maxActiveThreads: 1_000,
  defaultClaimTTLMinutes: 240,
  maxClaimTTLMinutes: 1_440,
} as const;

export const BOARD_SECRET_RULES: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: "vault-session-token", pattern: /\bskv_sess_[A-Za-z0-9_-]{16,}/ },
  { name: "vault-api-key", pattern: /\bskv_[A-Za-z0-9_-]{16,}/ },
  { name: "github-token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/ },
  { name: "api-secret-key", pattern: /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}|rk_(?:live|test)_[A-Za-z0-9]{20,})/ },
  { name: "aws-access-key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "slack-token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/ },
  { name: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "private-key-block", pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { name: "bearer-header", pattern: /\bAuthorization\s*:\s*Bearer\s+[A-Za-z0-9._~+/-]{20,}/i },
  { name: "database-url-password", pattern: /\b(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/]+:[^@\s]{8,}@/i },
];

// Returns the matched rule name (never the secret itself), or "" when clean.
export function findBoardSecretRule(text: string): string {
  for (const rule of BOARD_SECRET_RULES) {
    if (rule.pattern.test(text)) return rule.name;
  }
  return "";
}

// Normalizes a git remote URL or shorthand ("git@github.com:Org/Repo.git",
// "https://github.com/Org/Repo", "Org/Repo") into lowercase "org/repo".
export function normalizeBoardRepo(raw: string): string {
  let value = raw.trim();
  if (!value) return "";
  value = value.replace(/^(?:https?:\/\/|ssh:\/\/|git:\/\/)/i, "");
  value = value.replace(/^[^@/]+@/, "");
  const colon = value.indexOf(":");
  if (colon >= 0 && !value.slice(0, colon).includes("/")) {
    value = value.slice(colon + 1);
  } else {
    const firstSlash = value.indexOf("/");
    if (firstSlash >= 0 && value.slice(0, firstSlash).includes(".")) {
      value = value.slice(firstSlash + 1);
    }
  }
  value = value.replace(/^\/+/, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  const parts = value.split("/").filter(Boolean);
  if (parts.length >= 2) return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`.toLowerCase();
  return value.toLowerCase();
}
