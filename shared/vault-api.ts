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

export type CredentialMeta = { id: string; name: string; summary: string; created_at: string; updated_at: string; project_id: string };

// credentials.sync (owner) and access.snapshot vault.credentials (member) rows.
export type CredentialSyncRow = CredentialMeta & { owner_id: string };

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
