// Projects, agent feedback and workspace settings (shared API contract:
// projects.*, skills.move, credentials.move, feedback.*, settings.*). The UI
// may deploy before or after the backend functions exist, so every caller
// treats "unknown function" as "feature not available" instead of an error.

export type Project = {
  id: string;
  name: string;
  personal: boolean;
  skill_count: number;
  credential_count: number;
};

export type FeedbackKind = "wrong" | "outdated" | "unclear" | "other";
export type FeedbackStatus = "open" | "fixed" | "dismissed";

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

export type WorkspaceSettings = {
  banned_terms: string[];
};

export const projectsAPI = {
  list: { kind: "query", path: "projects.list" },
  save: { kind: "mutation", path: "projects.save" },
  delete: { kind: "mutation", path: "projects.delete" },
  moveSkill: { kind: "mutation", path: "skills.move" },
  moveCredential: { kind: "mutation", path: "credentials.move" },
} as const;

export const feedbackAPI = {
  list: { kind: "query", path: "feedback.list" },
  resolve: { kind: "mutation", path: "feedback.resolve" },
  report: { kind: "mutation", path: "feedback.report" },
} as const;

export const settingsAPI = {
  get: { kind: "query", path: "settings.get" },
  save: { kind: "mutation", path: "settings.save" },
} as const;

export const feedbackKindLabel: Record<FeedbackKind, string> = {
  wrong: "Wrong",
  outdated: "Outdated",
  unclear: "Unclear",
  other: "Other",
};

// The Worker answers an unknown path with 404 {"error":"unknown function: x"};
// other runtimes use similar wording.
export function isUnknownFunctionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /unknown function|function not found|no such function|unknown (?:query|mutation|action)|not registered/i.test(message);
}

export const wordLimits = { warn: 1000, fail: 2000 } as const;
export const descriptionLimit = 300;

export type SizeLevel = "ok" | "warn" | "fail";

export function wordCountLevel(words: number): SizeLevel {
  if (words > wordLimits.fail) return "fail";
  if (words > wordLimits.warn) return "warn";
  return "ok";
}

export function countWords(value: string) {
  const trimmed = value.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

// Owner sees Personal; members never receive it from the server, and the UI
// never offers it as a role grant.
export function grantableProjects(projects: Project[]): Project[] {
  return projects.filter((project) => !project.personal);
}

export function sortProjects(projects: Project[]): Project[] {
  return [...projects].sort((left, right) => {
    if (left.personal !== right.personal) return left.personal ? 1 : -1;
    return left.name.localeCompare(right.name, undefined, { sensitivity: "base" });
  });
}

// Normalizes the many shapes a banned-terms editor accepts (commas, new lines)
// into a deduplicated, case-insensitive list in input order.
export function normalizeTerms(terms: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of terms.flatMap((term) => term.split(/[,\n]/))) {
    const term = raw.trim();
    const key = term.toLowerCase();
    if (!term || seen.has(key)) continue;
    seen.add(key);
    out.push(term);
  }
  return out;
}
