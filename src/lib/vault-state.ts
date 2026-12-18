export type VaultTab = "skills" | "board" | "apiKeys" | "credentials" | "team" | "accessLog" | "settings";

const tabQueryValue: Record<VaultTab, string> = {
  skills: "skills",
  board: "board",
  apiKeys: "api-keys",
  credentials: "credentials",
  team: "team",
  accessLog: "access-log",
  settings: "settings",
};

const tabByQueryValue = new Map(
  Object.entries(tabQueryValue).map(([tab, value]) => [value, tab as VaultTab]),
);

function currentURL(input: string | URL) {
  return input instanceof URL ? new URL(input) : new URL(input, "https://skills.whagons.com");
}

function relativeURL(url: URL) {
  return `${url.pathname}${url.search}${url.hash}`;
}

export function readVaultTab(input: string | URL): VaultTab {
  const value = currentURL(input).searchParams.get("tab") ?? "";
  return tabByQueryValue.get(value) ?? "skills";
}

export function vaultURLForTab(input: string | URL, tab: VaultTab) {
  const url = currentURL(input);
  if (tab === "skills") {
    url.searchParams.delete("tab");
  } else {
    url.searchParams.set("tab", tabQueryValue[tab]);
  }
  return relativeURL(url);
}

export function vaultURLForSkill(input: string | URL, skillID: string) {
  const url = currentURL(input);
  url.hash = skillID;
  return relativeURL(url);
}

export function readBoardThreadHash(input: string | URL): string {
  const raw = decodeURIComponent(currentURL(input).hash.replace(/^#/, ""));
  return /^thr_[a-zA-Z0-9_-]+$/.test(raw) ? raw : "";
}

export function vaultURLForBoardThread(input: string | URL, threadID: string) {
  const url = currentURL(input);
  url.searchParams.set("tab", tabQueryValue.board);
  url.hash = threadID;
  return relativeURL(url);
}

export function vaultURLWithoutCLIAuth(input: string | URL) {
  const url = currentURL(input);
  url.searchParams.delete("cli_callback");
  url.searchParams.delete("cli_state");
  url.searchParams.delete("cli_name");
  return relativeURL(url);
}

// Project filter ("" = every project). Lives in ?project= so a filtered list
// can be shared and survives reloads.
export function readVaultProject(input: string | URL) {
  return currentURL(input).searchParams.get("project") ?? "";
}

export function vaultURLForProject(input: string | URL, projectID: string) {
  const url = currentURL(input);
  if (projectID) {
    url.searchParams.set("project", projectID);
  } else {
    url.searchParams.delete("project");
  }
  return relativeURL(url);
}
