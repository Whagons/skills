export function formatDate(value: string | null | undefined) {
  if (!value) return "Never";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

export function formatDay(value: string | null | undefined) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) }).format(date);
}

const relative = typeof Intl !== "undefined" && "RelativeTimeFormat" in Intl
  ? new Intl.RelativeTimeFormat(undefined, { numeric: "auto", style: "short" })
  : null;

export function timeAgo(value: string | null | undefined, now = Date.now()) {
  if (!value) return "never";
  const then = new Date(value).getTime();
  if (Number.isNaN(then)) return value;
  const seconds = Math.round((then - now) / 1000);
  const abs = Math.abs(seconds);
  if (!relative) return formatDate(value);
  if (abs < 45) return "just now";
  if (abs < 3600) return relative.format(Math.round(seconds / 60), "minute");
  if (abs < 86400) return relative.format(Math.round(seconds / 3600), "hour");
  if (abs < 86400 * 30) return relative.format(Math.round(seconds / 86400), "day");
  return formatDay(value);
}

export function displayMarkdown(value: string) {
  return value.replace(/^---\n[\s\S]*?\n---\n?/, "").trim();
}

export function shellQuote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function formatCredentialValue(value: string) {
  try {
    const parsed = JSON.parse(value);
    if (parsed !== null && typeof parsed === "object") {
      return JSON.stringify(parsed, null, 2);
    }
  } catch {
    // Credentials may be opaque tokens rather than JSON.
  }
  return value;
}

export function parseLoopbackCallback(rawCallback: string): URL | null {
  try {
    const url = new URL(rawCallback);
    const loopbackHosts = ["127.0.0.1", "[::1]"];
    if (url.protocol !== "http:" || !loopbackHosts.includes(url.hostname)) return null;
    if (!url.port || url.pathname !== "/callback" || url.username || url.password || url.search || url.hash) return null;
    return url;
  } catch {
    return null;
  }
}

export function initials(value: string) {
  const clean = value.replace(/@.*/, "").replace(/[^a-zA-Z0-9 ._-]/g, " ").trim();
  const parts = clean.split(/[ ._-]+/).filter(Boolean);
  const letters = parts.length > 1 ? parts[0][0] + parts[1][0] : clean.slice(0, 2);
  return (letters || "W").toUpperCase();
}

export function errorMessage(error: unknown, fallback = "Something went wrong") {
  return error instanceof Error ? error.message : typeof error === "string" ? error : fallback;
}
