import { useMemo, useState, type FormEvent } from "react";
import { BookOpenText, Check, Folder, KeyRound, MessageSquare, Pencil, Plus, Search, ShieldCheck, Trash2 } from "lucide-react";
import { Button } from "./ui/button";
import { Dialog, Field, Section } from "./common";
import { boardAccessSummary, newRole, resourceSummary, type AccessRole, type AccessState } from "../lib/access";
import { grantableProjects, type Project } from "../lib/projects";

type Resource = { id: string; name: string; summary: string; project_id?: string; visibility?: "personal" | "shared" };
type Props = {
  state: AccessState | null;
  skills: Resource[];
  credentials: Resource[];
  projects: Project[] | null;
  onSave: (role: AccessRole) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
};

function ResourcePicker({ kind, resources, role, projectNames, onChange, credentialSelfService = false }: {
  kind: "skills" | "credentials"; resources: Resource[]; role: AccessRole; projectNames: Map<string, string>;
  onChange: (role: AccessRole) => void; credentialSelfService?: boolean;
}) {
  const [query, setQuery] = useState("");
  const allKey = kind === "skills" ? "all_skills" : "all_credentials";
  const idsKey = kind === "skills" ? "skill_ids" : "credential_ids";
  const read = role.scopes.includes(`${kind}:read`);
  const writeScope = credentialSelfService ? "credentials:manage-shared" : `${kind}:write`;
  const write = role.scopes.includes(writeScope);
  const selected = role[idsKey] ?? [];
  const grantedProjects = new Set(role.project_ids ?? []);
  const choices = [...resources, ...selected.filter(id => !resources.some(item => item.id === id)).map(id => ({ id, name: "Removed item", summary: `Unselect this item before saving. ${id}`, project_id: "" }))];
  const visible = choices.filter(item => `${item.name} ${item.summary}`.toLowerCase().includes(query.toLowerCase()));
  const level = write ? "edit" : read ? "read" : "none";
  function setLevel(next: string) {
    const scopes = role.scopes.filter(scope => !scope.startsWith(`${kind}:`));
    if (next !== "none") scopes.push(`${kind}:read`);
    if (next === "edit") scopes.push(writeScope);
    onChange({ ...role, scopes, ...(next === "none" ? { [idsKey]: [], [allKey]: false } : {}) });
  }
  return (
    <fieldset className="resourcePicker">
      <legend>{kind === "skills" ? <BookOpenText size={14} /> : <KeyRound size={14} />}{kind === "skills" ? "Skills" : "Credentials"}</legend>
      <div className="segmented segmentedFull" role="radiogroup" aria-label={`${kind} permission`}>
        {[
          ["none", credentialSelfService ? "Own credentials" : "No access"],
          ["read", kind === "skills" ? "Read & install" : "Reveal & use"],
          ["edit", credentialSelfService ? "Manage shared" : "Read & edit"],
        ].map(([value, label]) => (
          <button type="button" role="radio" key={value} aria-checked={level === value} aria-pressed={level === value} onClick={() => setLevel(value)}>{label}</button>
        ))}
      </div>
      {read ? <>
        <label className="checkOption accessAll">
          <input type="checkbox" checked={role[allKey]} onChange={event => onChange({ ...role, [allKey]: event.target.checked, ...(event.target.checked ? { [idsKey]: [] } : {}) })} />
          <span>All {kind}<small>Every shared project, including future items. Never Personal.</small></span>
        </label>
        {!role[allKey] ? <>
          <div className="searchField searchFieldSm"><Search size={13} /><input className="searchInput" aria-label={`Search ${kind}`} placeholder={`Individual ${kind}…`} value={query} onChange={event => setQuery(event.target.value)} /></div>
          <div className="resourceChoices">
            {visible.length ? visible.map(item => {
              const viaProject = !!item.project_id && grantedProjects.has(item.project_id);
              return (
                <label key={item.id} className="resourceChoice" data-via-project={viaProject || undefined}>
                  <input
                    type="checkbox"
                    checked={viaProject || selected.includes(item.id)}
                    disabled={viaProject && !selected.includes(item.id)}
                    onChange={event => onChange({ ...role, [idsKey]: event.target.checked ? [...selected, item.id] : selected.filter(id => id !== item.id) })}
                  />
                  <span>
                    <strong>{item.name}</strong>
                    <small>{viaProject ? `Included with ${projectNames.get(item.project_id ?? "") ?? "project"}` : item.summary || "No description"}</small>
                  </span>
                  {selected.includes(item.id) ? <Check size={13} /> : null}
                </label>
              );
            }) : <p className="mutedText">{resources.length ? "No matching items." : `No ${kind} to grant yet.`}</p>}
          </div>
          <p className="fieldHint">{selected.length} individually selected.{write ? credentialSelfService
            ? " Members can edit and delete granted credentials, and create or promote credentials in granted projects."
            : " Members can edit or delete granted items, and create items in granted projects. Creating elsewhere requires All access." : ""}</p>
        </> : <p className="fieldHint">{write ? credentialSelfService
          ? "Members can manage all shared credentials, including creation and promotion in shared projects."
          : `Members can create, edit and delete ${kind}.` : `Members can read all ${kind}.`}</p>}
        {kind === "credentials" ? <p className="fieldHint warnHint">Read access lets members reveal and copy secret values.</p> : null}
      </> : <p className="fieldHint">{credentialSelfService
        ? "Members can create and manage their own personal credentials."
        : "Hidden from members with this role."}</p>}
    </fieldset>
  );
}

function ProjectPicker({ projects, role, skills, credentials, onChange }: { projects: Project[]; role: AccessRole; skills: Resource[]; credentials: Resource[]; onChange: (role: AccessRole) => void }) {
  const selected = role.project_ids ?? [];
  const reads = ["skills", "credentials"].filter(kind => role.scopes.includes(`${kind}:read`));
  const counts = (project: Project) => {
    const s = skills.filter(item => item.project_id === project.id).length || project.skill_count;
    const c = credentials.filter(item => item.project_id === project.id).length || project.credential_count;
    return `${s} ${s === 1 ? "skill" : "skills"} · ${c} ${c === 1 ? "credential" : "credentials"}`;
  };
  return (
    <fieldset className="resourcePicker projectPicker">
      <legend><Folder size={14} />Projects</legend>
      <p className="fieldHint">
        {reads.length
          ? `Grants ${reads.join(" and ")} access, at the levels below, to everything in the project, including items added later.`
          : "Choose a skills or credentials level below for project grants to take effect."}
      </p>
      <div className="projectChoices">
        {projects.length ? projects.map(project => (
          <label key={project.id} className="checkOption projectChoice">
            <input type="checkbox" checked={selected.includes(project.id)} onChange={event => onChange({ ...role, project_ids: event.target.checked ? [...selected, project.id] : selected.filter(id => id !== project.id) })} />
            <span>{project.name}<small>{counts(project)}</small></span>
          </label>
        )) : <p className="mutedText">No shared projects yet.</p>}
      </div>
    </fieldset>
  );
}

function BoardPermissionPicker({ role, onChange }: { role: AccessRole; onChange: (role: AccessRole) => void }) {
  const read = role.scopes.includes("board:read");
  const write = role.scopes.includes("board:write");
  const level = write ? "write" : read ? "read" : "none";
  function setLevel(next: string) {
    const scopes = role.scopes.filter((scope) => !scope.startsWith("board:"));
    if (next !== "none") scopes.push("board:read");
    if (next === "write") scopes.push("board:write");
    onChange({ ...role, scopes });
  }
  return (
    <fieldset className="resourcePicker">
      <legend><MessageSquare size={14} />Message board</legend>
      <div className="segmented segmentedFull" role="radiogroup" aria-label="Message board permission">
        {[["none", "No access"], ["read", "Read"], ["write", "Read & post"]].map(([value, label]) => (
          <button type="button" role="radio" key={value} aria-checked={level === value} aria-pressed={level === value} onClick={() => setLevel(value)}>{label}</button>
        ))}
      </div>
      <p className="fieldHint">
        {level === "none"
          ? "Hidden from members with this role."
          : level === "read"
            ? "Members can read workspace-wide and granted-project threads and mark them read."
            : "Members can create threads, reply, claim, and resolve. Only the workspace owner can delete threads."}
      </p>
    </fieldset>
  );
}

export function AccessRoles({ state, skills, credentials, projects, onSave, onDelete }: Props) {
  const [draft, setDraft] = useState<AccessRole | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const shared = useMemo(() => projects ? grantableProjects(projects) : null, [projects]);
  // Personal items are owner-only and never grantable.
  const personalIDs = useMemo(() => new Set((projects ?? []).filter(project => project.personal).map(project => project.id)), [projects]);
  const grantableSkills = useMemo(() => skills.filter(item => !personalIDs.has(item.project_id ?? "")), [skills, personalIDs]);
  const grantableCredentials = useMemo(() => credentials.filter(item => item.visibility !== "personal" && !personalIDs.has(item.project_id ?? "")), [credentials, personalIDs]);
  const projectNames = useMemo(() => new Map((projects ?? []).map(project => [project.id, project.name])), [projects]);

  async function save(event: FormEvent) {
    event.preventDefault(); if (!draft) return;
    setBusy(true); setError("");
    const role = { ...draft, project_ids: (draft.project_ids ?? []).filter(id => !personalIDs.has(id)) };
    try { await onSave(role); setDraft(null); } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); } finally { setBusy(false); }
  }
  async function remove(role: AccessRole) {
    setBusy(true); setError("");
    try { await onDelete(role.id); } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); } finally { setBusy(false); }
  }
  const assigned = (id: string) => Object.values(state?.assignments ?? {}).filter(value => value === id).length;

  return (
    <Section
      className="accessRoles"
      title="Roles"
      description="What a teammate can see and change. Reuse a role across your team."
      actions={<Button type="button" variant="outline" size="sm" disabled={!state || busy} onClick={() => { setDraft(newRole()); setError(""); }}><Plus size={14} />New role</Button>}
    >
      <div className="rowList">
        {!state ? <p className="mutedText">Loading roles…</p> : state.roles.map(role => (
          <div className="listRow roleRow" key={role.id}>
            <span className="avatar avatarMuted" aria-hidden="true"><ShieldCheck size={13} /></span>
            <div className="listRowMain">
              <strong>{role.name}{role.id === "full" ? <span className="statusTag">Built in</span> : <span className="statusTag">{assigned(role.id)} assigned</span>}</strong>
              <span>{role.description || "Custom workspace access"}</span>
              <span className="roleGrants">
                <span><BookOpenText size={12} />{resourceSummary(role, "skills")}</span>
                <span><KeyRound size={12} />{resourceSummary(role, "credentials", state?.credential_self_service)}</span>
                <span><MessageSquare size={12} />{boardAccessSummary(role)}</span>
              </span>
            </div>
            {role.id !== "full" ? (
              <div className="rowActions">
                <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => { setDraft({ ...role, skill_ids: role.skill_ids ?? [], credential_ids: role.credential_ids ?? [], project_ids: role.project_ids ?? [] }); setError(""); }}><Pencil size={13} />Edit</Button>
                <Button type="button" variant="ghost" size="icon" className="dangerButton" aria-label={`Delete ${role.name} role`} title={assigned(role.id) ? "Reassign members before deleting this role" : "Delete unused role"} disabled={busy || assigned(role.id) > 0} onClick={() => void remove(role)}><Trash2 size={14} /></Button>
              </div>
            ) : <span className="mutedText roleNote">Cannot be changed</span>}
          </div>
        ))}
      </div>
      {error && !draft ? <p className="inlineError" role="alert">{error}</p> : null}

      <Dialog
        open={!!draft}
        wide
        title={draft?.id ? `Edit ${draft.name}` : "New role"}
        description={draft?.id ? "Changes apply to everyone assigned this role, including their API keys." : "Grant whole projects, then add individual items only where needed."}
        onClose={() => { if (!busy) setDraft(null); }}
      >
        {draft ? (
          <form className="roleForm" onSubmit={event => void save(event)}>
            <div className="roleDetails">
              <Field label="Role name"><input className="ui-input" autoFocus placeholder="e.g. Frontend developer" value={draft.name} maxLength={80} required onChange={event => setDraft({ ...draft, name: event.target.value })} /></Field>
              <Field label="Description"><input className="ui-input" placeholder="Who is this role for?" value={draft.description} maxLength={500} onChange={event => setDraft({ ...draft, description: event.target.value })} /></Field>
            </div>
            {shared ? <ProjectPicker projects={shared} role={draft} skills={grantableSkills} credentials={grantableCredentials} onChange={setDraft} /> : null}
            <div className="roleResourceGrid">
              <ResourcePicker kind="skills" resources={grantableSkills} role={draft} projectNames={projectNames} onChange={setDraft} />
              <ResourcePicker kind="credentials" resources={grantableCredentials} role={draft} projectNames={projectNames} onChange={setDraft} credentialSelfService={state?.credential_self_service} />
            </div>
            <BoardPermissionPicker role={draft} onChange={setDraft} />
            <fieldset className="resourcePicker">
              <legend><KeyRound size={14} />API key management</legend>
              <p className="fieldHint">Members can always create personal keys within their role. Also allow, on other workspace keys:</p>
              {[["keys:read", "View workspace key names and status"], ["keys:revoke", "Revoke workspace keys"]].map(([scope, label]) => (
                <label key={scope} className="checkOption"><input type="checkbox" checked={draft.scopes.includes(scope)} onChange={event => setDraft({ ...draft, scopes: event.target.checked ? [...draft.scopes, scope] : draft.scopes.filter(value => value !== scope) })} /><span>{label}</span></label>
              ))}
            </fieldset>
            {error ? <p className="inlineError" role="alert">{error}</p> : null}
            <div className="roleSaveBar">
              <div><strong>Preview</strong><span>{resourceSummary(draft, "skills")} · {resourceSummary(draft, "credentials", state?.credential_self_service)} · {boardAccessSummary(draft)}</span></div>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => setDraft(null)}>Cancel</Button>
              <Button type="submit" variant="default" disabled={busy || !draft.name.trim()}><Check size={14} />{busy ? "Saving…" : "Save role"}</Button>
            </div>
          </form>
        ) : null}
      </Dialog>
    </Section>
  );
}
