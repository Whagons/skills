import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { BookOpenText, Folder, FolderLock, History, KeyRound, MessageSquare, MessageSquarePlus, Moon, Search, Settings2, Users, Vault as VaultIcon } from "lucide-react";
import { useVault } from "../app/context";
import { formatRoutingSummary } from "../lib/board";
import type { VaultTab } from "../lib/vault-state";
import { Kbd } from "./common";

type Command = { id: string; group: string; label: string; hint?: string; keywords?: string; icon: ReactNode; run: () => void };

// ⌘K: jump to any page, board thread, skill, credential or project.
export function CommandPalette({ onClose, showAccessLog }: { onClose: () => void; showAccessLog: boolean }) {
  const vault = useVault();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);

  const commands = useMemo<Command[]>(() => {
    const go = (tab: VaultTab) => () => vault.changeVaultTab(tab);
    const pages: Command[] = [
      { id: "p-skills", group: "Pages", label: "Skills", icon: <BookOpenText size={14} />, run: go("skills") },
      ...(vault.boardSupported ? [{ id: "p-board", group: "Pages", label: "Board", hint: vault.boardUnreadCount ? `${vault.boardUnreadCount} unread` : undefined, icon: <MessageSquare size={14} />, run: go("board") }] : []),
      { id: "p-credentials", group: "Pages", label: "Credentials", icon: <VaultIcon size={14} />, run: go("credentials") },
      { id: "p-keys", group: "Pages", label: "API keys", icon: <KeyRound size={14} />, run: go("apiKeys") },
      { id: "p-team", group: "Pages", label: "Team & access", icon: <Users size={14} />, run: go("team") },
      ...(showAccessLog ? [{ id: "p-log", group: "Pages", label: "Access log", icon: <History size={14} />, run: go("accessLog") }] : []),
      ...(vault.isWorkspaceOwner ? [{ id: "p-settings", group: "Pages", label: "Settings", icon: <Settings2 size={14} />, run: go("settings") }] : []),
      ...(vault.boardSupported && vault.allowed("board:write") ? [{ id: "a-board-new", group: "Actions", label: "New board message", hint: "Post a handoff, question or request", icon: <MessageSquarePlus size={14} />, run: vault.openBoardComposer }] : []),
      { id: "a-theme", group: "Actions", label: `Switch to ${vault.theme === "dark" ? "light" : "dark"} theme`, icon: <Moon size={14} />, run: vault.toggleTheme },
    ];
    const board: Command[] = vault.boardSupported ? vault.boardThreads.map((thread) => ({
      id: `b-${thread.id}`,
      group: "Board",
      label: thread.subject,
      hint: `${formatRoutingSummary(thread)}${thread.repo ? ` · ${thread.repo}` : ""}`,
      keywords: [
        thread.id,
        thread.repo,
        thread.branch,
        thread.author.email,
        thread.author.key_name,
        thread.kind,
        thread.status,
        ...thread.targets.map((target) => `${target.kind}:${target.value} ${target.label}`),
      ].filter(Boolean).join(" "),
      icon: <MessageSquare size={14} />,
      run: () => { vault.setProjectFilter(""); vault.selectBoardThread(thread.id); vault.changeVaultTab("board"); },
    })) : [];
    const skills: Command[] = vault.skills.map((skill) => ({
      id: `s-${skill.id}`, group: "Skills", label: skill.name, hint: skill.summary, icon: <BookOpenText size={14} />,
      run: () => { vault.setProjectFilter(""); vault.selectSkill(skill.id); vault.changeVaultTab("skills"); },
    }));
    const credentials: Command[] = vault.credentials.map((credential) => ({
      id: `c-${credential.id}`, group: "Credentials", label: credential.name, hint: credential.summary, icon: <VaultIcon size={14} />,
      run: () => { if (credential.project_id) vault.setProjectFilter(credential.project_id); vault.changeVaultTab("credentials"); },
    }));
    const projects: Command[] = (vault.projects ?? []).map((project) => ({
      id: `pr-${project.id}`, group: "Projects", label: project.name, hint: project.personal ? "Private" : undefined,
      icon: project.personal ? <FolderLock size={14} /> : <Folder size={14} />,
      run: () => { vault.setProjectFilter(project.id); if (vault.activeTab !== "skills" && vault.activeTab !== "credentials" && vault.activeTab !== "board") vault.changeVaultTab("skills"); },
    }));
    return [...pages, ...board, ...projects, ...skills, ...credentials];
  }, [vault, showAccessLog]);

  const results = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) {
      return commands
        .filter((command) => command.group !== "Credentials" && command.group !== "Skills" && command.group !== "Board")
        .concat(commands.filter((command) => command.group === "Board").slice(0, 4))
        .concat(commands.filter((command) => command.group === "Skills").slice(0, 6));
    }
    return commands
      .map((command) => {
        const label = command.label.toLowerCase();
        const score = label.startsWith(needle)
          ? 0
          : label.includes(needle)
            ? 1
            : (command.hint ?? "").toLowerCase().includes(needle) || (command.keywords ?? "").toLowerCase().includes(needle)
              ? 2
              : -1;
        return { command, score };
      })
      .filter((item) => item.score >= 0)
      .sort((a, b) => a.score - b.score)
      .slice(0, 40)
      .map((item) => item.command);
  }, [commands, query]);

  useEffect(() => { setActive(0); }, [query]);
  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  function run(command: Command | undefined) {
    if (!command) return;
    onClose();
    command.run();
  }

  let lastGroup = "";
  return (
    <div className="paletteOverlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="Command menu">
        <div className="paletteInput">
          <Search size={15} />
          <input
            ref={input}
            value={query}
            placeholder={vault.boardSupported ? "Search skills, board, credentials, projects, pages…" : "Search skills, credentials, projects, pages…"}
            aria-label="Search"
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-results"
            aria-activedescendant={results[active] ? `palette-${results[active].id}` : undefined}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") { event.preventDefault(); onClose(); }
              if (event.key === "ArrowDown") { event.preventDefault(); setActive((value) => Math.min(results.length - 1, value + 1)); }
              if (event.key === "ArrowUp") { event.preventDefault(); setActive((value) => Math.max(0, value - 1)); }
              if (event.key === "Enter") { event.preventDefault(); run(results[active]); }
            }}
          />
          <Kbd>Esc</Kbd>
        </div>
        <div className="paletteResults" id="palette-results" role="listbox" ref={list}>
          {results.length === 0 ? <p className="paletteEmpty">No results for “{query}”</p> : results.map((command, index) => {
            const header = command.group !== lastGroup ? command.group : "";
            lastGroup = command.group;
            return (
              <div key={command.id}>
                {header ? <div className="paletteGroup">{header}</div> : null}
                <button
                  type="button"
                  id={`palette-${command.id}`}
                  role="option"
                  aria-selected={index === active}
                  data-index={index}
                  className="paletteItem"
                  onMouseMove={() => setActive(index)}
                  onClick={() => run(command)}
                >
                  {command.icon}
                  <span className="paletteLabel">{command.label}</span>
                  {command.hint ? <span className="paletteHint">{command.hint}</span> : null}
                </button>
              </div>
            );
          })}
        </div>
        <div className="paletteFooter"><span><Kbd>↑</Kbd><Kbd>↓</Kbd> navigate</span><span><Kbd>↵</Kbd> open</span><span><Kbd>j</Kbd><Kbd>k</Kbd> move through skills</span></div>
      </div>
    </div>
  );
}
