// Agent Message Board API references, formatting helpers, and shared contract
// re-exports (docs/message-board/DESIGN.md §6, §8).

import {
  BOARD_KINDS,
  BOARD_LIMITS,
  BOARD_PRIORITIES,
  BOARD_SECRET_RULES,
  BOARD_STATUSES,
  BOARD_TARGET_KINDS,
  findBoardSecretRule,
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
  type BoardTargetKind,
  type BoardThreadSummary,
  type BoardWhoami,
} from "../../shared/vault-api.ts";

export {
  BOARD_KINDS,
  BOARD_LIMITS,
  BOARD_PRIORITIES,
  BOARD_SECRET_RULES,
  BOARD_STATUSES,
  BOARD_TARGET_KINDS,
  findBoardSecretRule,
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
  type BoardTargetKind,
  type BoardThreadSummary,
  type BoardWhoami,
};

export const boardAPI = {
  whoami: { kind: "query", path: "board.whoami" },
  directory: { kind: "query", path: "board.directory" },
  poll: { kind: "query", path: "board.poll" },
  list: { kind: "query", path: "board.list" },
  get: { kind: "query", path: "board.get" },
  create: { kind: "mutation", path: "board.create" },
  reply: { kind: "mutation", path: "board.reply" },
  updateStatus: { kind: "mutation", path: "board.updateStatus" },
  markRead: { kind: "mutation", path: "board.markRead" },
  delete: { kind: "mutation", path: "board.delete" },
} as const;

export const boardKindLabel: Record<BoardKind, string> = {
  handoff: "Handoff",
  question: "Question",
  request: "Request",
  fyi: "FYI",
};

export const boardStatusLabel: Record<BoardStatus, string> = {
  open: "Open",
  claimed: "Claimed",
  resolved: "Resolved",
  archived: "Archived",
};

export function shortNameFromEmail(email: string): string {
  const local = email.split("@")[0]?.trim() ?? "";
  if (!local) return email || "Unknown";
  const first = local.split(/[._-]+/)[0] ?? local;
  return first.charAt(0).toUpperCase() + first.slice(1);
}

export function formatActorShort(actor: Pick<BoardActor, "email" | "via" | "key_name">): string {
  const name = shortNameFromEmail(actor.email);
  if (actor.via === "api_key" && actor.key_name) return `${name} (${actor.key_name})`;
  return name;
}

export function formatTargetShort(target: BoardTarget): string {
  switch (target.kind) {
    case "person":
      return target.label ? target.label.split(/\s+/)[0] : shortNameFromEmail(target.value);
    case "key":
      return `key:${target.label || target.value}`;
    case "role":
      return `role:${target.label || target.value}`;
    case "project":
      return `project:${target.label || target.value}`;
    case "repo":
      return `repo:${target.value}`;
    case "channel":
      return `#${target.value}`;
  }
}

export function formatTargetChip(target: BoardTarget): string {
  switch (target.kind) {
    case "person":
      return target.label && target.label !== target.value ? `${target.label} (${target.value})` : target.value;
    case "key":
      return target.label || target.value;
    case "role":
      return target.label || target.value;
    case "project":
      return target.label || target.value;
    case "repo":
      return target.value;
    case "channel":
      return `#${target.value}`;
  }
}

export function formatRoutingSummary(thread: Pick<BoardThreadSummary, "author" | "targets">): string {
  const from = formatActorShort(thread.author);
  const targets = thread.targets ?? [];
  if (!targets.length) return `${from} → #all`;
  const primary = formatTargetShort(targets[0]);
  const extra = targets.length > 1 ? ` +${targets.length - 1}` : "";
  return `${from} → ${primary}${extra}`;
}

export function boardSecretWarning(text: string): string {
  const rule = findBoardSecretRule(text);
  if (!rule) return "";
  return `Message appears to contain a secret (${rule}); reference the vault credential name instead.`;
}

export function targetKey(target: Pick<BoardTarget, "kind" | "value">): string {
  return `${target.kind}:${target.value.toLowerCase()}`;
}

// Parses freeform input in the composer/reply target picker into a structured
// BoardTarget when it matches #channel, repo:org/repo, or org/repo.
export function parseFreeformTarget(raw: string): BoardTarget | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("#") || trimmed.startsWith("@")) {
    const slug = trimmed.slice(1).toLowerCase();
    if (/^[a-z0-9_-]{1,32}$/.test(slug)) {
      return { kind: "channel", value: slug, label: `#${slug}` };
    }
    return null;
  }
  if (/^repo:/i.test(trimmed)) {
    const repo = normalizeBoardRepo(trimmed.slice(5));
    if (repo.includes("/")) return { kind: "repo", value: repo, label: repo };
    return null;
  }
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)) {
    const repo = normalizeBoardRepo(trimmed);
    return { kind: "repo", value: repo, label: repo };
  }
  return null;
}

export function safeExternalURL(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const url = new URL(trimmed);
    if (url.protocol === "https:" || url.protocol === "http:") return url.toString();
  } catch {
    // invalid URL
  }
  return "";
}

export function shortThreadID(id: string): string {
  return id.length > 12 ? id.slice(0, 12) : id;
}

export function formatMatchReason(reason: string): string {
  switch (reason) {
    case "direct:key": return "This machine";
    case "direct:person": return "Addressed to you";
    case "reply:to-me": return "New reply";
    case "claimed:me": return "Claimed by you";
    case "context:branch": return "Matching branch";
    case "context:repo": return "Matching repo";
    case "participating": return "Participating";
    case "context:role": return "Your role";
    case "context:project": return "Your project";
    case "broadcast:channel": return "Channel";
    default: return reason;
  }
}
