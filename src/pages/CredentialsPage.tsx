import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Clipboard, Eye, EyeOff, FolderLock, KeyRound, Pencil, Plus, Search, TerminalSquare, Trash2 } from "lucide-react";
import { api, useMutation } from "@backend";
import { useVault } from "../app/context";
import { Button } from "../components/ui/button";
import { Dialog, EmptyState, Field, PageHeader, ProjectSelect } from "../components/common";
import { Tooltip, TooltipContent, TooltipTrigger } from "../components/ui/tooltip";
import { formatCredentialValue, formatDate, shellQuote, timeAgo } from "../lib/format";
import { creatableProjects, defaultCreateProject } from "../lib/projects";
import type { Credential, CredentialDraft, CredentialMeta } from "../lib/types";
import type { CredentialVisibility } from "../../shared/vault-api";

const emptyCredentialDraft: CredentialDraft = { id: "", name: "", summary: "", value: "" };

export function CredentialsPage() {
  const vault = useVault();
  const { sessionToken, credentials, allowed, runGuarded, notify, copyText, projects, projectByID, projectFilter, isWorkspaceOwner, accessState, accessError, reloadProjects } = vault;
  const { credentialVisibility: activeVisibility, setCredentialVisibility: setActiveVisibility } = vault;
  const getCredential = useMutation(api.credentials.get);
  const saveCredential = useMutation(api.credentials.save);
  const deleteCredential = useMutation(api.credentials.delete);
  const [query, setQuery] = useState("");
  const [credentialDraft, setCredentialDraft] = useState<CredentialDraft>(emptyCredentialDraft);
  const [draftProject, setDraftProject] = useState("");
  const [draftVisibility, setDraftVisibility] = useState<CredentialVisibility>("personal");
  const [editorOpen, setEditorOpen] = useState(false);
  const [credentialSaving, setCredentialSaving] = useState(false);
  const [credentialSecrets, setCredentialSecrets] = useState<Record<string, string>>({});
  const [credentialLoadingID, setCredentialLoadingID] = useState("");
  const [pendingDelete, setPendingDelete] = useState<CredentialMeta | null>(null);

  // Revealed values never outlive a role change or a permissions failure.
  const roleRevision = JSON.stringify(accessState?.role);
  useEffect(() => { setCredentialSecrets({}); setEditorOpen(false); setCredentialDraft(emptyCredentialDraft); }, [roleRevision]);
  useEffect(() => { if (accessError) setCredentialSecrets({}); }, [accessError]);

  const selfService = !!accessState?.credential_self_service;
  const personal = selfService && activeVisibility === "personal";
  const project = !personal && projectFilter ? projectByID.get(projectFilter) : undefined;
  const scopedCredentials = useMemo(() => selfService
    ? credentials.filter((credential) => (credential.visibility ?? "shared") === activeVisibility)
    : credentials, [selfService, credentials, activeVisibility]);
  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return scopedCredentials.filter((credential) => {
      if (!personal && projectFilter && credential.project_id !== projectFilter) return false;
      return !needle || `${credential.name} ${credential.summary}`.toLowerCase().includes(needle);
    });
  }, [scopedCredentials, personal, projectFilter, query]);
  const creatable = projects ? creatableProjects(projects, isWorkspaceOwner, (id) => allowed("credentials:write", "", id)) : [];
  const sharedProjects = (projects ?? []).filter((item) => !item.personal &&
    (isWorkspaceOwner || accessState?.credential_shared_projects?.includes(item.id)));
  const canCreateShared = isWorkspaceOwner || !!accessState?.credential_shared_projects?.length;
  const canCreate = selfService ? personal || canCreateShared
    : isWorkspaceOwner || (projects ? creatable.length > 0 : allowed("credentials:write"));
  const canManage = (credential: CredentialMeta) => isWorkspaceOwner ||
    (selfService ? credential.can_manage === true : allowed("credentials:write", credential.id, credential.project_id));
  const editing = credentials.find((credential) => credential.id === credentialDraft.id);
  const promoting = selfService && editing?.visibility === "personal" && draftVisibility === "shared";
  const projectChoices = editing?.visibility !== "personal" && editing && isWorkspaceOwner ? projects ?? [] : sharedProjects;
  const chooseSharedProject = () => defaultCreateProject(sharedProjects, projectFilter);

  function openNew() {
    setCredentialDraft(emptyCredentialDraft);
    setDraftVisibility(activeVisibility);
    setDraftProject(selfService ? (personal ? "" : chooseSharedProject()) : defaultCreateProject(creatable, projectFilter));
    setEditorOpen(true);
  }

  async function loadCredential(credential: CredentialMeta) {
    return getCredential({ sessionToken, id: credential.id, name: "" }) as Promise<Credential>;
  }

  async function storeCredential(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (credentialSaving) return;
    setCredentialSaving(true);
    try {
      const ok = await runGuarded(async () => {
        // project_id places a new credential and, for the owner, moves an
        // existing one in the same write.
        await saveCredential({ sessionToken, ...credentialDraft, ...(projects && draftProject ? { project_id: draftProject } : {}),
          ...(selfService ? { visibility: draftVisibility, create_only: !credentialDraft.id } : {}),
        });
        reloadProjects();
        setCredentialSecrets((current) => {
          if (!credentialDraft.id) return current;
          const next = { ...current };
          delete next[credentialDraft.id];
          return next;
        });
        notify(promoting ? "Promoted to shared" : credentialDraft.id ? "Updated credential" : "Stored credential");
      });
      if (ok) {
        if (promoting) setActiveVisibility("shared");
        setCredentialDraft(emptyCredentialDraft);
        setEditorOpen(false);
      }
    } finally {
      setCredentialSaving(false);
    }
  }

  async function editCredential(credential: CredentialMeta) {
    setCredentialLoadingID(credential.id);
    try {
      await runGuarded(async () => {
        const full = await loadCredential(credential);
        setCredentialDraft({
          id: credential.id,
          name: credential.name,
          summary: credential.summary,
          value: full.value,
        });
        setDraftVisibility(credential.visibility ?? "shared");
        setDraftProject(credential.visibility === "personal" ? "" : credential.project_id ?? "");
        setEditorOpen(true);
      });
    } finally {
      setCredentialLoadingID("");
    }
  }

  async function toggleCredentialValue(credential: CredentialMeta) {
    if (credentialSecrets[credential.id] !== undefined) {
      setCredentialSecrets((current) => {
        const next = { ...current };
        delete next[credential.id];
        return next;
      });
      return;
    }
    setCredentialLoadingID(credential.id);
    try {
      await runGuarded(async () => {
        const full = await loadCredential(credential);
        setCredentialSecrets((current) => ({ ...current, [credential.id]: full.value }));
      });
    } finally {
      setCredentialLoadingID("");
    }
  }

  async function copyCredentialValue(credential: CredentialMeta) {
    setCredentialLoadingID(credential.id);
    try {
      await runGuarded(async () => {
        const full = await loadCredential(credential);
        await copyText(full.value, `Copied ${credential.name} value`);
      });
    } finally {
      setCredentialLoadingID("");
    }
  }

  async function confirmDelete() {
    if (!pendingDelete) return;
    const credential = pendingDelete;
    const ok = await runGuarded(async () => {
      await deleteCredential({ sessionToken, id: credential.id });
      notify(`Deleted ${credential.name}`);
    });
    if (ok) setPendingDelete(null);
  }

  return (
    <div className="page">
      <PageHeader
        eyebrow={project ? <>{project.personal ? <FolderLock size={12} /> : null}{project.name}</> : null}
        title="Credentials"
        description="Secrets agents use through whagons-dev credentials exec. Values stay hidden until you reveal or copy them, and every read is logged."
        actions={canCreate ? <Button type="button" variant="default" size="sm" onClick={openNew}>
          <Plus size={14} /> {selfService ? personal ? "New personal credential" : "New shared credential" : "New credential"}
        </Button> : null}
      />
      <div className="tableToolbar">
        {selfService ? (
          <div className="segmented" role="group" aria-label="Credential visibility">
            {(["personal", "shared"] as const).map((visibility) => (
              <button key={visibility} type="button" aria-pressed={activeVisibility === visibility} onClick={() => {
                setActiveVisibility(visibility); setCredentialSecrets({});
              }}>
                {visibility === "personal" ? "Personal" : "Shared"}
              </button>
            ))}
          </div>
        ) : null}
        <div className="searchField">
          <Search size={14} />
          <input className="searchInput" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Filter credentials" aria-label="Search credentials" />
        </div>
        <span className="toolbarMeta">{visible.length} of {scopedCredentials.length}</span>
      </div>
      <div className="dataList" role="list">
        {visible.length === 0 ? (
          <EmptyState icon={<KeyRound size={18} />} title={scopedCredentials.length ? "No matching credentials"
            : selfService ? personal ? "No personal credentials" : "No shared credentials" : "No credentials stored"}>
            {scopedCredentials.length ? "Try another filter or project." : personal
              ? "Personal credentials are visible to their creator and the workspace owner."
              : selfService ? "Shared credentials appear here when your role grants access." : "Store tokens and service accounts for your agents."}
          </EmptyState>
        ) : visible.map((credential) => {
          const revealed = credentialSecrets[credential.id] !== undefined;
          const itemProject = credential.project_id ? projectByID.get(credential.project_id) : undefined;
          const canWrite = canManage(credential);
          const loading = credentialLoadingID === credential.id;
          return (
            <div className="keyRow credentialRow" key={credential.id} role="listitem">
              <div className="credentialIdentity">
                <strong>{credential.name}</strong>
                <span>{credential.summary || "No description"}</span>
              </div>
              <div className="credentialMeta">
                {personal && isWorkspaceOwner && credential.creator_label ? <span className="projectTag">{credential.creator_label}</span> : null}
                {!personal && itemProject && !projectFilter ? <span className="projectTag">{itemProject.personal ? <FolderLock size={10} /> : null}{itemProject.name}</span> : null}
                <span className="mutedText" title={formatDate(credential.updated_at)}>Updated {timeAgo(credential.updated_at)}</span>
              </div>
              <div className="rowActions">
                <Button type="button" variant="ghost" size="sm" disabled={loading} onClick={() => void toggleCredentialValue(credential)}>
                  {revealed ? <EyeOff size={14} /> : <Eye size={14} />}
                  {revealed ? "Hide value" : "Show value"}
                </Button>
                <Button type="button" variant="ghost" size="sm" disabled={loading} onClick={() => void copyCredentialValue(credential)}>
                  <Clipboard size={14} />
                  Copy value
                </Button>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button type="button" variant="ghost" size="icon" aria-label="Copy CLI command" onClick={() => void copyText(
                      credential.visibility ? `whagons-dev credentials exec ${shellQuote(credential.id)} --by-id -- <command>`
                        : `whagons-dev credentials exec ${shellQuote(credential.name)} -- <command>`,
                      "Copied safe CLI command",
                    )}>
                      <TerminalSquare size={14} />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>Copy a credentials exec command</TooltipContent>
                </Tooltip>
                {canWrite ? (
                  <>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button type="button" variant="ghost" size="icon" aria-label={`Edit ${credential.name}`} disabled={loading} onClick={() => void editCredential(credential)}>
                          <Pencil size={14} />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>Edit</TooltipContent>
                    </Tooltip>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button type="button" variant="ghost" size="icon" className="dangerButton" aria-label={`Delete ${credential.name}`} onClick={() => setPendingDelete(credential)}>
                          <Trash2 size={14} />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>Delete</TooltipContent>
                    </Tooltip>
                  </>
                ) : null}
              </div>
              {revealed ? (
                <div className="credentialValuePanel">
                  <code className="credentialSecret" aria-label={`${credential.name} value`}>
                    {formatCredentialValue(credentialSecrets[credential.id])}
                  </code>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      <Dialog
        open={editorOpen}
        title={credentialDraft.id ? `Edit ${credentialDraft.name || "credential"}`
          : selfService ? `New ${draftVisibility} credential` : "New credential"}
        description={credentialDraft.id ? "Saving replaces the stored value." : selfService && draftVisibility === "personal"
          ? "Visible to you and the workspace owner." : "Choose a unique name in this credential list."}
        onClose={() => { setEditorOpen(false); setCredentialDraft(emptyCredentialDraft); }}
      >
        <form className="formStack" onSubmit={(event) => void storeCredential(event)}>
          <Field label="Name">
            <input className="ui-input mono" value={credentialDraft.name} onChange={(event) => setCredentialDraft((current) => ({ ...current, name: event.target.value }))} placeholder="coolify-whagons" required />
          </Field>
          <Field label="Description">
            <input className="ui-input" value={credentialDraft.summary} onChange={(event) => setCredentialDraft((current) => ({ ...current, summary: event.target.value }))} placeholder="What this credential unlocks" />
          </Field>
          {selfService && editing?.visibility === "personal" && canCreateShared ? (
            <label className="checkOption">
              <input type="checkbox" checked={promoting} onChange={(event) => {
                setDraftVisibility(event.target.checked ? "shared" : "personal");
                setDraftProject(event.target.checked ? chooseSharedProject() : "");
              }} />
              <span>Promote to shared<small>Members with access to the destination project can use this credential.</small></span>
            </label>
          ) : null}
          {projects && (selfService ? draftVisibility === "shared" && (!editing || promoting || isWorkspaceOwner) : isWorkspaceOwner) ? (
            <Field label="Project" hint={projectByID.get(draftProject)?.personal ? "Private: members never see this credential." : undefined}>
              <ProjectSelect projects={selfService ? projectChoices : projects} value={draftProject} onChange={setDraftProject} />
            </Field>
          ) : null}
          <Field label="Secret value">
            <input className="ui-input mono" value={credentialDraft.value} onChange={(event) => setCredentialDraft((current) => ({ ...current, value: event.target.value }))} placeholder="Paste the secret value" type="password" autoComplete="new-password" maxLength={262144} required />
          </Field>
          <div className="formActions">
            <Button type="button" variant="ghost" onClick={() => { setEditorOpen(false); setCredentialDraft(emptyCredentialDraft); }}>Cancel</Button>
            <Button type="submit" variant="accent" disabled={credentialSaving || (credentialDraft.id ? !editing || !canManage(editing) : !canCreate)}>
              {credentialSaving ? "Saving…" : promoting ? "Promote credential" : credentialDraft.id ? "Update credential" : "Store credential"}
            </Button>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={!!pendingDelete}
        title={`Delete ${pendingDelete?.name ?? "credential"}?`}
        description="Agents and scripts using it stop working immediately. This cannot be undone."
        onClose={() => setPendingDelete(null)}
        footer={<>
          <Button type="button" variant="ghost" onClick={() => setPendingDelete(null)}>Cancel</Button>
          <Button type="button" variant="destructive" onClick={() => void confirmDelete()}><Trash2 size={14} /> Delete</Button>
        </>}
      />
    </div>
  );
}
