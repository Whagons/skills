// Signed-in vault: loads workspace data, exposes it through VaultContext and
// renders the shell (sidebar, banners, toasts, command palette) around pages.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { CredentialVisibility } from "../../shared/vault-api";
import { Check, KeyRound, TerminalSquare, Users, X } from "lucide-react";
import { api, backendFeatures, useConvex, useMutation, useSync } from "@backend";
import { accessAPI, canAccess, type AccessState } from "../lib/access";
import { boardAPI, type BoardPollResult } from "../lib/board";
import { dedupeCredentials } from "../lib/credentials";
import { countWords, projectsAPI, sortProjects, type Project } from "../lib/projects";
import { parseLoopbackCallback } from "../lib/format";
import { useOptionalQuery } from "../hooks/useOptionalQuery";
import {
  readBoardThreadHash,
  readVaultProject,
  readVaultTab,
  vaultURLForBoardThread,
  vaultURLForProject,
  vaultURLForSkill,
  vaultURLForTab,
  vaultURLWithoutCLIAuth,
  type VaultTab,
} from "../lib/vault-state";
import type {
  APIKeyRecord, APIKeyRow, CLIAuthRequest, CreateAPIKeyResult, CredentialMeta, CredentialRow, InvitationLoad, InvitationRow, MeResult,
  MemberRow, MemberVault, SkillMeta, SkillRow, TeamMember, WorkspaceRecord,
} from "../lib/types";
import { VaultContext, type ColorTheme, type Vault } from "./context";
import { isInvalidSessionError } from "./session";
import { Button } from "../components/ui/button";
import { Sidebar } from "../components/Sidebar";
import { CommandPalette } from "../components/CommandPalette";
import { SkillsPage } from "../pages/SkillsPage";
import { BoardPage } from "../pages/BoardPage";
import { CredentialsPage } from "../pages/CredentialsPage";
import { ApiKeysPage } from "../pages/ApiKeysPage";
import { TeamPage } from "../pages/TeamPage";
import { SettingsPage } from "../pages/SettingsPage";
import { AccessLog } from "../components/AccessLog";

const cliScopes = ["skills:read", "skills:write", "credentials:read", "credentials:write", "board:read", "board:write", "keys:read", "keys:revoke"];
const cliAPIKeyLifetimeDays = 365;

export function VaultApp({
  sessionToken, me, workspaces, invitationLoad, reloadInvitations, dropInvitation, theme, toggleTheme, signOut, onSessionExpired,
  cliAuthRequest, clearCliAuthRequest,
}: {
  sessionToken: string;
  me: MeResult;
  workspaces: WorkspaceRecord[];
  invitationLoad: InvitationLoad;
  reloadInvitations: () => void;
  dropInvitation: (id: string) => void;
  theme: ColorTheme;
  toggleTheme: () => void;
  signOut: () => Promise<void>;
  onSessionExpired: () => void;
  cliAuthRequest: CLIAuthRequest | null;
  clearCliAuthRequest: () => void;
}) {
  const gonvex = useConvex();
  const [activeTab, setActiveTab] = useState<VaultTab>(() => readVaultTab(window.location.href));
  const [credentialVisibility, setCredentialVisibility] = useState<CredentialVisibility>("personal");
  const [projectFilter, setProjectFilterState] = useState(() => readVaultProject(window.location.href));
  const [selectedSkillID, setSelectedSkillID] = useState(() => decodeURIComponent(window.location.hash.replace(/^#/, "")));
  const [selectedBoardThreadID, setSelectedBoardThreadID] = useState(() => readBoardThreadHash(window.location.href));
  const [boardComposeRequest, setBoardComposeRequest] = useState(0);
  const [notice, setNotice] = useState<{ id: number; text: string; tone?: "error" } | null>(null);
  const [accessState, setAccessState] = useState<AccessState | null>(null);
  const [accessReload, setAccessReload] = useState(0);
  const [accessError, setAccessError] = useState("");
  const [memberVault, setMemberVault] = useState<MemberVault | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [cliBusy, setCliBusy] = useState(false);

  const isWorkspaceOwner = me.is_owner;
  // Only owners subscribe to workspace-wide durable collections. Member
  // snapshots recheck the current role and never persist forbidden rows.
  const syncArgs = sessionToken && me.is_owner && !me.pending_only && me.workspace_id
    ? { sessionToken, ownerId: me.workspace_id }
    : "skip" as const;
  const syncedSkillRows = useSync<SkillRow>(api.skills.sync, syncArgs) ?? [];
  const skillRows = me.is_owner ? syncedSkillRows : memberVault?.skills ?? [];
  const apiKeyRows = useSync<APIKeyRow>(api.apiKeys.sync, syncArgs) ?? [];
  const syncedCredentialRows = useSync<CredentialRow>(api.credentials.sync, syncArgs) ?? [];
  const credentialRows = me.is_owner ? syncedCredentialRows : memberVault?.credentials ?? [];
  const memberRows = useSync<MemberRow>(api.team.membersSync, syncArgs) ?? [];
  const invitationRows = useSync<InvitationRow>(
    api.team.invitationsSync,
    syncArgs !== "skip" && me.is_owner ? syncArgs : "skip",
  ) ?? [];

  const projectsQuery = useOptionalQuery<Project[]>(projectsAPI.list, sessionToken ? { sessionToken } : "skip", 20000);
  const canReadBoard = isWorkspaceOwner || canAccess(accessState?.role, "board:read");
  const boardPollQuery = useOptionalQuery<BoardPollResult>(
    boardAPI.poll,
    sessionToken && !me.pending_only && canReadBoard ? { sessionToken } : "skip",
    5000,
  );
  const boardSupported = canReadBoard && boardPollQuery.status !== "unsupported";
  const boardPoll = boardSupported ? (boardPollQuery.data ?? null) : null;
  const boardThreads = boardPoll?.threads ?? [];
  const boardUnreadCount = boardPoll?.unread_for_me ?? 0;
  const boardOpenHandoffs = boardPoll?.open_handoffs_for_me ?? 0;
  const projects = useMemo(() => {
    if (projectsQuery.status === "unsupported" || !Array.isArray(projectsQuery.data)) return null;
    return sortProjects(projectsQuery.data);
  }, [projectsQuery.status, projectsQuery.data]);
  const projectByID = useMemo(() => new Map((projects ?? []).map((project) => [project.id, project])), [projects]);

  const skills = useMemo<SkillMeta[]>(() => [...skillRows]
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    .map((row) => ({
      id: row.id,
      name: row.name,
      summary: row.summary,
      created_at: row.created_at,
      updated_at: row.updated_at,
      approved: row.approved_at !== null,
      project_id: row.project_id ?? "",
      word_count: typeof row.word_count === "number" ? row.word_count : countWords(row.content ?? ""),
      open_feedback: typeof row.open_feedback === "number" ? row.open_feedback : null,
    })), [skillRows]);
  const syncedAPIKeys = useMemo<APIKeyRecord[]>(() => [...apiKeyRows]
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .map((row) => ({
      id: row.id,
      name: row.name,
      prefix: row.prefix,
      created_at: row.created_at,
      revoked_at: row.revoked_at,
      expires_at: row.expires_at,
      scopes: row.scopes.split(",").map((scope) => scope.trim()).filter(Boolean),
    })), [apiKeyRows]);
  const apiKeys = me.is_owner ? syncedAPIKeys : memberVault?.keys ?? [];
  const credentialRecords = useMemo<CredentialMeta[]>(() => [...credentialRows]
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at)), [credentialRows]);
  const credentials = useMemo(() => dedupeCredentials(credentialRecords), [credentialRecords]);
  const teamMembers = useMemo<TeamMember[]>(() => [
    ...memberRows.map((row) => ({ id: row.id, email: row.email, created_at: row.created_at, status: "active" as const })),
    ...invitationRows
      .filter((row) => row.accepted_at === null && row.rejected_at === null)
      .map((row) => ({ id: row.id, email: row.email, created_at: row.created_at, status: "pending" as const })),
  ].sort((a, b) => b.created_at.localeCompare(a.created_at)), [memberRows, invitationRows]);
  const activeAPIKeys = apiKeys.filter((key) => !key.revoked_at && (!key.expires_at || new Date(key.expires_at).getTime() > Date.now()));
  const roleScopes = accessState?.role.scopes ?? [];
  const permittedKeyScopes = isWorkspaceOwner ? cliScopes : accessState?.credential_self_service
    ? [...new Set([...roleScopes, "credentials:read", "credentials:write"])]
    : roleScopes;

  const createAPIKey = useMutation(api.apiKeys.create);
  const revokeAPIKey = useMutation(api.apiKeys.revoke);

  useEffect(() => {
    if (!sessionToken || me.pending_only) { setAccessState(null); setMemberVault(null); return; }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const { state, vault } = await gonvex.action(accessAPI.snapshot, { sessionToken }) as { state: AccessState; vault: MemberVault | null };
        if (!cancelled) { setAccessState(state); setMemberVault(vault); setAccessError(""); }
      } catch (error) {
        if (!cancelled) { setAccessState(null); setMemberVault(null); setAccessError(error instanceof Error ? error.message : "Could not load permissions"); }
      } finally { if (!cancelled) timer = setTimeout(() => void refresh(), 5000); }
    }
    void refresh();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [gonvex, sessionToken, me.workspace_id, me.is_owner, me.pending_only, accessReload]);

  const notify = useCallback((text: string, tone?: "error") => setNotice({ id: Date.now(), text, tone }), []);
  useEffect(() => {
    if (!notice) return;
    const timeout = window.setTimeout(() => setNotice(null), notice.tone === "error" ? 6000 : 3200);
    return () => window.clearTimeout(timeout);
  }, [notice]);

  // Wraps session-backed actions: an expired/revoked session drops back to the
  // login screen instead of failing silently; other errors surface as a toast.
  const runGuarded = useCallback(async (action: () => Promise<void>) => {
    try {
      await action();
      setAccessReload((value) => value + 1);
      projectsQuery.reload();
      boardPollQuery.reload();
      return true;
    } catch (error) {
      if (isInvalidSessionError(error)) {
        onSessionExpired();
        return false;
      }
      notify(error instanceof Error ? error.message : "Something went wrong", "error");
      return false;
    }
  }, [notify, onSessionExpired, projectsQuery.reload, boardPollQuery.reload]);

  const copyText = useCallback(async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      notify(label);
    } catch {
      notify("Clipboard is not available in this browser", "error");
    }
  }, [notify]);

  const changeVaultTab = useCallback((tab: VaultTab) => {
    setActiveTab(tab);
    setNavOpen(false);
    const nextURL = vaultURLForTab(window.location.href, tab);
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (nextURL !== current) {
      window.history.pushState(null, "", nextURL);
    }
  }, []);

  const setProjectFilter = useCallback((id: string) => {
    setProjectFilterState(id);
    setNavOpen(false);
    window.history.replaceState(null, "", vaultURLForProject(window.location.href, id));
  }, []);

  const selectSkill = useCallback((id: string) => {
    setSelectedSkillID(id);
    window.history.replaceState(null, "", vaultURLForSkill(window.location.href, id));
  }, []);

  const selectBoardThread = useCallback((id: string) => {
    setSelectedBoardThreadID(id);
    window.history.replaceState(null, "", vaultURLForBoardThread(window.location.href, id));
  }, []);

  const openBoardComposer = useCallback(() => {
    changeVaultTab("board");
    setBoardComposeRequest((value) => value + 1);
  }, [changeVaultTab]);

  useEffect(() => {
    function onHashChange() {
      setSelectedSkillID(decodeURIComponent(window.location.hash.replace(/^#/, "")));
      const threadID = readBoardThreadHash(window.location.href);
      if (threadID || readVaultTab(window.location.href) === "board") {
        setSelectedBoardThreadID(threadID);
      }
    }
    function onPopState() {
      setActiveTab(readVaultTab(window.location.href));
      setProjectFilterState(readVaultProject(window.location.href));
      setSelectedBoardThreadID(readBoardThreadHash(window.location.href));
    }
    window.addEventListener("hashchange", onHashChange);
    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener("hashchange", onHashChange);
      window.removeEventListener("popstate", onPopState);
    };
  }, []);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPaletteOpen((open) => !open);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // A filter for a project that no longer exists (or that members cannot see)
  // falls back to every project.
  useEffect(() => {
    if (projectFilter && projects && !projectByID.has(projectFilter)) setProjectFilter("");
  }, [projectFilter, projects, projectByID, setProjectFilter]);

  const allowed = useCallback((scope: string, id = "", projectID = "") => isWorkspaceOwner || canAccess(accessState?.role, scope, id, projectID), [isWorkspaceOwner, accessState]);
  const showAccessLog = backendFeatures.accessLog && isWorkspaceOwner;
  const tab: VaultTab = activeTab === "board" && !boardSupported
    ? "skills"
    : activeTab === "accessLog" && !showAccessLog
      ? "skills"
      : activeTab === "settings" && !isWorkspaceOwner
        ? "skills"
        : activeTab;

  const cliCallbackURL = cliAuthRequest?.state ? parseLoopbackCallback(cliAuthRequest.callback) : null;

  async function deliverCLIKey(request: CLIAuthRequest, callbackURL: URL) {
    const result = await createAPIKey({
      sessionToken,
      name: `${request.name} ${new Date().toLocaleString()}`,
      scopes: permittedKeyScopes,
      expires_in_days: cliAPIKeyLifetimeDays,
    }) as CreateAPIKeyResult;
    const payload = {
      api_key: result.apiKey,
      state: request.state,
    };
    try {
      // POST keeps the API key out of browser history. The CLI's loopback
      // server answers with CORS headers.
      const response = await fetch(callbackURL.toString(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        cache: "no-store",
        credentials: "omit",
        referrerPolicy: "no-referrer",
      });
      if (!response.ok) throw new Error(`callback returned ${response.status}`);
      clearCliAuthRequest();
      window.history.replaceState(null, "", vaultURLWithoutCLIAuth(window.location.href));
      notify("CLI authorized — return to your terminal");
    } catch (error) {
      await revokeAPIKey({ sessionToken, id: result.record.id }).catch(() => undefined);
      throw new Error(`Could not deliver the CLI key; it was revoked. ${error instanceof Error ? error.message : ""}`.trim());
    }
  }

  async function authorizeCLI() {
    if (!cliAuthRequest || !cliCallbackURL || cliBusy) return;
    setCliBusy(true);
    await runGuarded(async () => {
      await deliverCLIKey(cliAuthRequest, cliCallbackURL);
    });
    setCliBusy(false);
  }

  const vault: Vault = {
    sessionToken,
    me,
    isWorkspaceOwner,
    workspaces,
    invitations: invitationLoad.invitations,
    invitationLoad,
    reloadInvitations,
    skills,
    skillRows,
    credentials,
    credentialVisibility,
    setCredentialVisibility,
    apiKeys,
    activeAPIKeys,
    teamMembers,
    accessState,
    setAccessState,
    accessError,
    reloadAccess: () => setAccessReload((value) => value + 1),
    allowed,
    permittedKeyScopes,
    projects,
    projectsReady: projectsQuery.status !== "loading" && projectsQuery.status !== "idle",
    reloadProjects: projectsQuery.reload,
    projectByID,
    projectFilter: projects ? projectFilter : "",
    setProjectFilter,
    activeTab: tab,
    changeVaultTab,
    selectSkill,
    selectedSkillID,
    boardSupported,
    boardUnreadCount,
    boardOpenHandoffs,
    boardPoll,
    boardThreads,
    boardReload: boardPollQuery.reload,
    selectedBoardThreadID,
    selectBoardThread,
    openBoardComposer,
    boardComposeRequest,
    theme,
    toggleTheme,
    notify,
    copyText,
    runGuarded,
    signOut,
    openPalette: () => setPaletteOpen(true),
    cliAuthRequest,
  };

  const invitations = invitationLoad.invitations;

  return (
    <VaultContext.Provider value={vault}>
      <div className="appShell" data-nav-open={navOpen ? "true" : undefined}>
        <Sidebar showAccessLog={showAccessLog} onNavigate={() => setNavOpen(false)} />
        <button type="button" className="navScrim" aria-label="Close navigation" tabIndex={navOpen ? 0 : -1} onClick={() => setNavOpen(false)} />
        <div className="appMain">
          <div className="mobileBar">
            <Button type="button" variant="ghost" size="icon" aria-label="Open navigation" aria-expanded={navOpen} onClick={() => setNavOpen(true)}>
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4h12M2 8h12M2 12h12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
            </Button>
            <span className="mobileBarTitle">Skills Vault</span>
            <Button type="button" variant="ghost" size="sm" onClick={() => setPaletteOpen(true)}>Search</Button>
          </div>

          {cliAuthRequest ? (
            <div className="banner bannerAccent" role="region" aria-label="CLI authorization request">
              <div className="bannerIcon"><TerminalSquare size={16} /></div>
              <div className="bannerCopy">
                <strong>Connect {cliAuthRequest.name}</strong>
                {cliCallbackURL ? (
                  <span>Create a scoped key valid for one year and send it to <code>{cliCallbackURL.origin}</code> on this machine.</span>
                ) : (
                  <span className="dangerText">Blocked: callback {cliAuthRequest.callback} is not a local (127.0.0.1) address, so it cannot be a CLI on this machine.</span>
                )}
              </div>
              <div className="bannerActions">
                {cliCallbackURL ? (
                  <Button type="button" variant="accent" size="sm" disabled={permittedKeyScopes.length === 0 || cliBusy} onClick={() => void authorizeCLI()}>
                    <KeyRound size={14} />
                    {cliBusy ? "Authorizing…" : "Authorize CLI"}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Dismiss CLI authorization"
                  onClick={() => {
                    clearCliAuthRequest();
                    window.history.replaceState(null, "", vaultURLWithoutCLIAuth(window.location.href));
                  }}
                >
                  <X size={16} />
                </Button>
              </div>
            </div>
          ) : null}
          {!cliAuthRequest && invitations.length > 0 && tab !== "team" ? (
            <div className="banner" role="region" aria-label="Workspace invitation">
              <div className="bannerIcon"><Users size={16} /></div>
              <div className="bannerCopy">
                <strong>{invitations.length === 1 ? "A workspace invitation is waiting" : `${invitations.length} workspace invitations are waiting`}</strong>
                <span>Review who invited you before accepting access to shared skills and credentials.</span>
              </div>
              <div className="bannerActions">
                <Button type="button" variant="outline" size="sm" onClick={() => changeVaultTab("team")}>Review invitation</Button>
              </div>
            </div>
          ) : null}
          {accessError && tab !== "team" ? <div className="banner bannerDanger" role="alert"><div className="bannerCopy"><strong>Could not load workspace permissions</strong><span>{accessError}</span></div></div> : null}

          <div className="pageViewport">
            {tab === "skills" ? <SkillsPage /> : null}
            {tab === "board" && boardSupported ? <BoardPage /> : null}
            {tab === "credentials" ? <CredentialsPage /> : null}
            {tab === "apiKeys" ? <ApiKeysPage /> : null}
            {tab === "team" ? <TeamPage dropInvitation={dropInvitation} /> : null}
            {tab === "settings" ? <SettingsPage /> : null}
            {tab === "accessLog" && showAccessLog ? (
              <AccessLog
                sessionToken={sessionToken}
                people={[...new Set([me.email ?? "", ...teamMembers.filter((member) => member.status !== "pending").map((member) => member.email)].filter(Boolean))]}
                keys={apiKeys.map((key) => ({ id: key.id, label: `${key.name} (${key.prefix}…)` }))}
                secrets={credentials.map((credential) => ({ id: credential.id, label: credential.name }))}
              />
            ) : null}
          </div>
        </div>
      </div>
      {paletteOpen ? <CommandPalette onClose={() => setPaletteOpen(false)} showAccessLog={showAccessLog} /> : null}
      {notice ? (
        <div className={notice.tone === "error" ? "toast toastError" : "toast"} role={notice.tone === "error" ? "alert" : "status"} key={notice.id}>
          {notice.tone === "error" ? <X size={14} /> : <Check size={14} />}
          <span>{notice.text}</span>
        </div>
      ) : null}
    </VaultContext.Provider>
  );
}
