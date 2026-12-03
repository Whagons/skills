import { readdir, readFile } from "node:fs/promises";

// The vault UI is split across src/App.tsx, src/app, src/pages and
// src/components. Source-level regression checks read all of it, excluding
// the backend adapters (src/backend), so a refactor that moves code between
// files keeps the checks meaningful.
export async function uiSource(): Promise<string> {
  const root = new URL("../../src/", import.meta.url);
  const files = (await readdir(root, { recursive: true }))
    .filter((path) => /\.(ts|tsx)$/.test(path) && !path.startsWith("backend"))
    .sort();
  const parts = await Promise.all(files.map((path) => readFile(new URL(path, root), "utf8")));
  return parts.join("\n");
}
