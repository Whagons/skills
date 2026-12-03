import { useEffect, useState, type FormEvent, type KeyboardEvent } from "react";
import { Folder, FolderLock, Pencil, Plus, Trash2, X } from "lucide-react";
import { useMutation } from "@backend";
import { useVault } from "../app/context";
import { Button } from "../components/ui/button";
import { Dialog, EmptyState, Field, PageHeader, Section } from "../components/common";
import { useOptionalQuery } from "../hooks/useOptionalQuery";
import { descriptionLimit, normalizeTerms, projectsAPI, settingsAPI, wordLimits, type Project, type WorkspaceSettings } from "../lib/projects";

export function SettingsPage() {
  const { sessionToken, projects, isWorkspaceOwner } = useVault();
  // settings.get is owner-only on the Worker; the tab is owner-only too.
  const settings = useOptionalQuery<WorkspaceSettings>(settingsAPI.get, isWorkspaceOwner ? { sessionToken } : "skip", 0);
  const nothing = !projects && settings.status === "unsupported";

  return (
    <div className="page">
      <PageHeader title="Settings" description="Workspace projects and the rules every published skill must pass." />
      {nothing ? (
        <EmptyState icon={<Folder size={18} />} title="Nothing to configure yet">
          Projects and publish rules appear here once the vault backend supports them.
        </EmptyState>
      ) : null}
      {projects ? <ProjectsSection projects={projects} /> : null}
      {settings.status !== "unsupported" ? <PublishRules settings={settings.data} status={settings.status} error={settings.error} reload={settings.reload} /> : null}
    </div>
  );
}

function ProjectsSection({ projects }: { projects: Project[] }) {
  const { sessionToken, runGuarded, notify, reloadProjects, skills, credentials } = useVault();
  const saveProject = useMutation(projectsAPI.save);
  const deleteProject = useMutation(projectsAPI.delete);
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Project | null>(null);
  const [busy, setBusy] = useState(false);

  const count = (project: Project, kind: "skills" | "credentials") => {
    const local = (kind === "skills" ? skills : credentials).filter((item) => item.project_id === project.id).length;
    return local || (kind === "skills" ? project.skill_count : project.credential_count) || 0;
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!editing || !editing.name.trim() || busy) return;
    setBusy(true);
    const ok = await runGuarded(async () => {
      await saveProject({ sessionToken, project: editing.id ? { id: editing.id, name: editing.name.trim() } : { name: editing.name.trim() } });
      reloadProjects();
      notify(editing.id ? "Renamed project" : `Created ${editing.name.trim()}`);
    });
    setBusy(false);
    if (ok) setEditing(null);
  }

  async function remove() {
    if (!pendingDelete) return;
    setBusy(true);
    const ok = await runGuarded(async () => {
      await deleteProject({ sessionToken, id: pendingDelete.id });
      reloadProjects();
      notify(`Deleted ${pendingDelete.name}`);
    });
    setBusy(false);
    if (ok) setPendingDelete(null);
  }

  return (
    <Section
      title="Projects"
      description="Every skill and credential belongs to one project. Roles can grant whole projects. Personal is private to you and never synced to members."
      actions={<Button type="button" variant="outline" size="sm" onClick={() => setEditing({ id: "", name: "" })}><Plus size={14} /> New project</Button>}
    >
      <div className="rowList">
        {projects.map((project) => {
          const skillCount = count(project, "skills");
          const credentialCount = count(project, "credentials");
          const empty = skillCount + credentialCount === 0;
          return (
            <div className="listRow" key={project.id}>
              <span className="avatar avatarMuted" aria-hidden="true">{project.personal ? <FolderLock size={13} /> : <Folder size={13} />}</span>
              <div className="listRowMain">
                <strong>{project.name}{project.personal ? <span className="statusTag statusTag--private">Private</span> : null}</strong>
                <span>{skillCount} {skillCount === 1 ? "skill" : "skills"} · {credentialCount} {credentialCount === 1 ? "credential" : "credentials"}</span>
              </div>
              <div className="rowActions">
                <Button type="button" variant="ghost" size="sm" onClick={() => setEditing({ id: project.id, name: project.name })}><Pencil size={13} /> Rename</Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="dangerButton"
                  aria-label={`Delete ${project.name}`}
                  title={project.personal ? "The personal project cannot be deleted" : empty ? "Delete empty project" : "Move its skills and credentials first"}
                  disabled={project.personal || !empty}
                  onClick={() => setPendingDelete(project)}
                >
                  <Trash2 size={14} />
                </Button>
              </div>
            </div>
          );
        })}
      </div>
      <p className="fieldHint">Move items from a skill's detail view or a credential's edit dialog. Only empty projects can be deleted.</p>

      <Dialog open={!!editing} title={editing?.id ? "Rename project" : "New project"} onClose={() => setEditing(null)}>
        {editing ? (
          <form className="formStack" onSubmit={(event) => void submit(event)}>
            <Field label="Name">
              <input className="ui-input" autoFocus value={editing.name} maxLength={80} required onChange={(event) => setEditing({ ...editing, name: event.target.value })} />
            </Field>
            <div className="formActions">
              <Button type="button" variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
              <Button type="submit" variant="default" disabled={busy || !editing.name.trim()}>{editing.id ? "Rename" : "Create project"}</Button>
            </div>
          </form>
        ) : null}
      </Dialog>
      <Dialog
        open={!!pendingDelete}
        title={`Delete ${pendingDelete?.name ?? "project"}?`}
        description="Roles that grant this project lose that grant."
        onClose={() => setPendingDelete(null)}
        footer={<>
          <Button type="button" variant="ghost" onClick={() => setPendingDelete(null)}>Cancel</Button>
          <Button type="button" variant="destructive" disabled={busy} onClick={() => void remove()}><Trash2 size={14} /> Delete project</Button>
        </>}
      />
    </Section>
  );
}

function PublishRules({ settings, status, error, reload }: { settings: WorkspaceSettings | undefined; status: string; error: string; reload: () => void }) {
  const { sessionToken, runGuarded, notify } = useVault();
  const saveSettings = useMutation(settingsAPI.save);
  const [terms, setTerms] = useState<string[]>([]);
  const [input, setInput] = useState("");
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (settings && !dirty) setTerms(settings.banned_terms ?? []);
  }, [settings, dirty]);

  function add(raw: string) {
    const next = normalizeTerms([...terms, raw]);
    if (next.length !== terms.length) { setTerms(next); setDirty(true); }
    setInput("");
  }

  function onKey(event: KeyboardEvent<HTMLInputElement>) {
    if ((event.key === "Enter" || event.key === ",") && input.trim()) {
      event.preventDefault();
      add(input);
    } else if (event.key === "Backspace" && !input && terms.length) {
      setTerms(terms.slice(0, -1));
      setDirty(true);
    }
  }

  async function save() {
    setBusy(true);
    const pending = input.trim() ? normalizeTerms([...terms, input]) : terms;
    const ok = await runGuarded(async () => {
      await saveSettings({ sessionToken, banned_terms: pending });
      notify("Saved banned terms");
    });
    setBusy(false);
    if (ok) { setInput(""); setDirty(false); reload(); }
  }

  return (
    <Section title="Publish rules" description="Checked on the server for every publish, by the owner and members alike.">
      <div className="ruleGrid">
        <div className="rule">
          <strong>Size</strong>
          <span>Over {wordLimits.warn.toLocaleString()} words publishes with a warning; over {wordLimits.fail.toLocaleString()} fails. Descriptions are limited to {descriptionLimit} characters.</span>
        </div>
        <div className="rule">
          <strong>Banned terms</strong>
          <span>Whole-word, case-insensitive. Skills in shared projects that contain one fail to publish; Personal is exempt. Use it for names and private details that should not reach agents.</span>
        </div>
      </div>
      {status === "error" ? <p className="inlineError" role="alert">Could not load settings: {error}</p> : null}
      <div className="termEditor" onClick={(event) => (event.currentTarget.querySelector("input") as HTMLInputElement | null)?.focus()}>
        {terms.map((term) => (
          <span className="termChip" key={term.toLowerCase()}>
            {term}
            <button type="button" aria-label={`Remove ${term}`} onClick={() => { setTerms(terms.filter((item) => item !== term)); setDirty(true); }}><X size={11} /></button>
          </span>
        ))}
        <input
          value={input}
          disabled={status === "loading"}
          aria-label="Add a banned term"
          placeholder={terms.length ? "Add term…" : "Type a term and press Enter"}
          onChange={(event) => { setInput(event.target.value); if (event.target.value) setDirty(true); }}
          onKeyDown={onKey}
          onPaste={(event) => {
            const text = event.clipboardData.getData("text");
            if (/[,\n]/.test(text)) { event.preventDefault(); add(text); }
          }}
        />
      </div>
      <div className="formActions">
        {dirty ? <Button type="button" variant="ghost" size="sm" onClick={() => { setTerms(settings?.banned_terms ?? []); setInput(""); setDirty(false); }}>Discard</Button> : null}
        <Button type="button" variant="default" size="sm" disabled={!dirty || busy} onClick={() => void save()}>{busy ? "Saving…" : "Save terms"}</Button>
      </div>
    </Section>
  );
}
