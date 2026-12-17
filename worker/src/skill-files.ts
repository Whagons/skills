// Keep the original document intact for older clients, access checks and
// review. Match the portable paths accepted by the CLI in bundle.go.
export function validateSkillFiles(source: string): void {
  if (source.includes("\0")) throw new Error("skill must be text");
  if (!source.includes("<!-- whagons:")) return;
  const [entry, ...parts] = source.replaceAll("\r\n", "\n").split("\n<!-- whagons:file ", 66);
  if (!entry?.trim() || entry.includes("<!-- whagons:") || !parts.length || parts.length > 64) {
    throw new Error("invalid skill resource markers or too many files");
  }
  const names = new Set<string>();
  for (const part of parts) {
    const match = /^(references|scripts|assets)\/((?!(?:con|prn|aux|nul|com[0-9]|lpt[0-9])\.)[a-z0-9][a-z0-9_-]{0,79}\.[a-z0-9]{1,12}) -->\n([\s\S]*?)\n<!-- whagons:end -->\s*$/.exec(part);
    if (!match || match[2] === "skill.md" || !match[3]?.trim() || match[3].includes("<!-- whagons:")) {
      throw new Error("invalid skill resource path, body or closing marker");
    }
    const path = match[1] + "/" + match[2];
    if (names.has(path) || !entry.includes(path)) {
      throw new Error("skill resources must be unique and referenced in SKILL.md");
    }
    names.add(path);
  }
}
