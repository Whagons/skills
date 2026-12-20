import { useMemo, useState, type FormEvent } from "react";
import { BookOpenText, Boxes, FolderLock, Folder, History, KeyRound, LogOut, MessageSquare, Plus, Search, Settings2, ShieldCheck, Users, Vault as VaultIcon } from "lucide-react";
import { useMutation } from "@backend";
import { useVault } from "../app/context";
import { projectsAPI, type Project } from "../lib/projects";
import { initials } from "../lib/format";
import type { VaultTab } from "../lib/vault-state";
import { BrandMark } from "./Brand";
import { Kbd } from "./common";
import { ThemeToggle } from "../pages/AuthPage";
import { Button } from "./ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

type NavItem = { tab: VaultTab; label: string; icon: React.ReactNode; count?: number; accentCount?: boolean };

export function Sidebar({ showAccessLog, onNavigate }: { showAccessLog: boolean; onNavigate: () => void }) {
  const vault = useVault();
  const {
    me, activeTab, changeVaultTab, isWorkspaceOwner, projects, projectFilter, setProjectFilter,
    skills, credentials, teamMembers, activeAPIKeys, boardSupported, boardUnreadCount, boardThreads,
    credentialVisibility, accessState,
  } = vault;
  const items: NavItem[] = [
    { tab: "skills", label: "Skills", icon: <BookOpenText size={15} />, count: skills.length },
    ...(boardSupported ? [{
      tab: "board" as const,
      label: "Board",
      icon: <MessageSquare size={15} />,
      count: boardUnreadCount > 0 ? boardUnreadCount : boardThreads.length,
      accentCount: boardUnreadCount > 0,
    }] : []),
    { tab: "credentials", label: "Credentials", icon: <VaultIcon size={15} />, count: credentials.length },
    { tab: "apiKeys", label: "API keys", icon: <KeyRound size={15} />, count: activeAPIKeys.length },
    { tab: "team", label: "Team", icon: <Users size={15} />, count: isWorkspaceOwner ? teamMembers.length : undefined },
    ...(showAccessLog ? [{ tab: "accessLog" as const, label: "Access log", icon: <History size={15} /> }] : []),
    ...(isWorkspaceOwner ? [{ tab: "settings" as const, label: "Settings", icon: <Settings2 size={15} /> }] : []),
  ];

  const sharedCredentials = useMemo(() => credentials.filter((credential) => credential.visibility !== "personal"), [credentials]);
  const counts = useMemo(() => {
    const result = new Map<string, number>();
    const source = activeTab === "credentials" ? sharedCredentials : activeTab === "board" ? boardThreads : skills;
    for (const item of source) {
      const id = item.project_id ?? "";
      result.set(id, (result.get(id) ?? 0) + 1);
    }
    return result;
  }, [activeTab, sharedCredentials, boardThreads, skills]);
  const totalCount = activeTab === "credentials" ? sharedCredentials.length : activeTab === "board" ? boardThreads.length : skills.length;
  const projectScoped = activeTab === "skills" || activeTab === "credentials" || activeTab === "board";
  const personalCredentials = activeTab === "credentials" && accessState?.credential_self_service && credentialVisibility === "personal";

  function openProject(id: string) {
    setProjectFilter(id);
    if (!projectScoped) changeVaultTab("skills");
    onNavigate();
  }

  return (
    <aside className="sidebar" aria-label="Vault navigation">
      <div className="sidebarHeader">
        <div className="brandLockup">
          <BrandMark size={26} />
          <div className="brandText">
            <strong>Skills Vault</strong>
            <span title={me?.workspace_email || me?.email}>{isWorkspaceOwner ? "Your workspace" : me?.workspace_email || "Shared workspace"}</span>
          </div>
        </div>
      </div>

      <button type="button" className="sidebarSearch" onClick={vault.openPalette}>
        <Search size={14} />
        <span>Search or jump to…</span>
        <Kbd>⌘K</Kbd>
      </button>

      <nav className="sidebarNav" aria-label="Sections">
        {items.map((item) => (
          <button
            key={item.tab}
            type="button"
            className="navItem"
            aria-current={activeTab === item.tab ? "page" : undefined}
            onClick={() => { changeVaultTab(item.tab); onNavigate(); }}
          >
            {item.icon}
            <span>{item.label}</span>
            {item.count !== undefined ? (
              <small className={item.accentCount ? "navBadgeAccent" : undefined}>{item.count}</small>
            ) : null}
          </button>
        ))}
      </nav>

      {projects && !personalCredentials ? (
        <ProjectList
          projects={projects}
          counts={counts}
          totalCount={totalCount}
          active={projectScoped ? projectFilter : null}
          canManage={isWorkspaceOwner}
          onOpen={openProject}
        />
      ) : null}

      <div className="sidebarFooter">
        <div className="accountChip">
          <span className="avatar" aria-hidden="true">{initials(me?.name || me?.email || "W")}</span>
          <div className="accountText">
            <strong title={me?.email}>{me?.name || me?.email || "Whagons member"}</strong>
            <span>{isWorkspaceOwner ? <><ShieldCheck size={11} /> Owner</> : vault.accessState?.role.name ?? "Member"}</span>
          </div>
        </div>
        <ThemeToggle theme={vault.theme} onToggle={vault.toggleTheme} />
        <Tooltip>
          <TooltipTrigger asChild>
            <Button type="button" variant="ghost" size="icon" aria-label="Sign out" onClick={() => void vault.signOut()}>
              <LogOut size={15} />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Sign out</TooltipContent>
        </Tooltip>
      </div>
    </aside>
  );
}

function ProjectList({ projects, counts, totalCount, active, canManage, onOpen }: {
  projects: Project[]; counts: Map<string, number>; totalCount: number; active: string | null; canManage: boolean; onOpen: (id: string) => void;
}) {
  const { sessionToken, runGuarded, notify, reloadProjects } = useVault();
  const saveProject = useMutation(projectsAPI.save);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);

  async function create(event: FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    const ok = await runGuarded(async () => {
      const project = await saveProject({ sessionToken, project: { name: trimmed } }) as Project;
      notify(`Created project ${project?.name ?? trimmed}`);
      reloadProjects();
      if (project?.id) onOpen(project.id);
    });
    setBusy(false);
    if (ok) { setName(""); setCreating(false); }
  }

  return (
    <div className="projectNav">
      <div className="sidebarLabel">
        <span>Projects</span>
        {canManage ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <button type="button" className="iconButtonTiny" aria-label="New project" onClick={() => setCreating((value) => !value)}><Plus size={13} /></button>
            </TooltipTrigger>
            <TooltipContent>New project</TooltipContent>
          </Tooltip>
        ) : null}
      </div>
      {creating ? (
        <form className="projectCreate" onSubmit={(event) => void create(event)}>
          <input
            className="ui-input ui-input--sm"
            autoFocus
            value={name}
            maxLength={80}
            placeholder="Project name"
            aria-label="New project name"
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Escape") { setCreating(false); setName(""); } }}
          />
        </form>
      ) : null}
      <button type="button" className="projectItem" aria-current={active === "" ? "true" : undefined} onClick={() => onOpen("")}>
        <Boxes size={14} />
        <span>All projects</span>
        {active !== null ? <small>{totalCount}</small> : null}
      </button>
      {projects.map((project) => (
        <button
          key={project.id}
          type="button"
          className="projectItem"
          aria-current={active === project.id ? "true" : undefined}
          onClick={() => onOpen(project.id)}
          title={project.personal ? "Private: only you can see this project" : undefined}
        >
          {project.personal ? <FolderLock size={14} /> : <Folder size={14} />}
          <span>{project.name}</span>
          {project.personal ? <em className="privateTag">Private</em> : null}
          {active !== null ? <small>{counts.get(project.id) ?? 0}</small> : null}
        </button>
      ))}
    </div>
  );
}
