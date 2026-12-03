import { useMemo, useState, type FormEvent } from "react";
import { AlertTriangle, ArrowLeft, Send } from "lucide-react";
import { api, useMutation } from "@backend";
import { useVault } from "../app/context";
import { Button } from "../components/ui/button";
import { Field, Markdown, ProjectSelect, WordCountMeter } from "../components/common";
import { useOptionalQuery } from "../hooks/useOptionalQuery";
import { errorMessage } from "../lib/format";
import {
  countWords, descriptionLimit, feedbackAPI, feedbackKindLabel, projectsAPI, settingsAPI, wordCountLevel, wordLimits,
  type Feedback, type WorkspaceSettings,
} from "../lib/projects";
import type { SavedSkill, SkillMeta } from "../lib/types";
import { isInvalidSessionError } from "../app/session";

const template = `---
name: my-skill
description: One sentence that tells an agent when to use this skill.
---

# My skill

## When to use

## Steps
`;

function bannedTermsIn(text: string, terms: string[]) {
  return terms.filter((term) => {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^\\p{L}\\p{N}_])${escaped}($|[^\\p{L}\\p{N}_])`, "iu").test(text);
  });
}

export function SkillEditor({ skill, content, defaultProjectID, onCancel, onSaved }: {
  skill: SkillMeta | null;
  content: string;
  defaultProjectID: string;
  onCancel: () => void;
  onSaved: (id: string) => void;
}) {
  const { sessionToken, isWorkspaceOwner, projects, projectByID, notify, reloadProjects, reloadAccess } = useVault();
  const saveSkill = useMutation(api.skills.save);
  const moveSkill = useMutation(projectsAPI.moveSkill);
  const [name, setName] = useState(skill?.name ?? "");
  const [summary, setSummary] = useState(skill?.summary ?? "");
  const [body, setBody] = useState(skill ? content : template);
  const [projectID, setProjectID] = useState(skill?.project_id || defaultProjectID);
  const [view, setView] = useState<"write" | "preview">("write");
  const [resolves, setResolves] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const openFeedback = useOptionalQuery<Feedback[]>(feedbackAPI.list, skill ? { sessionToken, skill: skill.id, status: "open" } : "skip", 0);
  const settings = useOptionalQuery<WorkspaceSettings>(settingsAPI.get, isWorkspaceOwner ? { sessionToken } : "skip", 0);
  const words = countWords(body);
  const level = wordCountLevel(words);
  const project = projectByID.get(projectID);
  const banned = useMemo(() => {
    if (project?.personal) return [];
    const terms = settings.data?.banned_terms ?? [];
    return terms.length ? bannedTermsIn(`${name}\n${summary}\n${body}`, terms) : [];
  }, [project?.personal, settings.data, name, summary, body]);
  const summaryTooLong = summary.length > descriptionLimit;
  const blocked = level === "fail" || summaryTooLong || !name.trim() || !body.trim();

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (blocked || busy) return;
    setBusy(true);
    setError("");
    try {
      const saved = await saveSkill({
        sessionToken,
        ...(skill ? { id: skill.id } : {}),
        name: name.trim(),
        summary: summary.trim(),
        content: body,
        ...(projects && projectID ? { project_id: projectID } : {}),
        ...(resolves.length ? { resolves } : {}),
      }) as SavedSkill & { project_id?: string };
      if (projects && isWorkspaceOwner && projectID && saved?.id && (saved.project_id ?? skill?.project_id ?? "") !== projectID) {
        await moveSkill({ sessionToken, id: saved.id, project_id: projectID });
      }
      reloadProjects();
      reloadAccess();
      const warnings = [saved?.warning, ...(saved?.warnings ?? [])].filter(Boolean) as string[];
      notify(warnings.length ? `Saved with a warning: ${warnings.join(" ")}` : saved?.approved === false ? "Submitted for review" : skill ? "Published changes" : "Published skill");
      onSaved(saved?.id ?? skill?.id ?? "");
    } catch (failure) {
      if (isInvalidSessionError(failure)) { window.location.reload(); return; }
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  const openItems = Array.isArray(openFeedback.data) ? openFeedback.data : [];

  return (
    <form className="editorPage" onSubmit={(event) => void submit(event)}>
      <div className="detailToolbar">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}><ArrowLeft size={14} /> Back</Button>
        <div className="detailCrumbs"><span className="crumb crumbCurrent">{skill ? `Edit ${skill.name}` : "New skill"}</span></div>
        <div className="detailActions">
          <Button type="button" variant="ghost" size="sm" onClick={onCancel}>Cancel</Button>
          <Button type="submit" variant="accent" size="sm" disabled={blocked || busy}>
            <Send size={14} />
            {busy ? "Saving…" : isWorkspaceOwner ? "Publish" : "Submit for review"}
          </Button>
        </div>
      </div>
      <div className="editorScroll">
        <div className="editorGrid">
          <div className="editorMain">
            <div className="editorFields">
              <Field label="Name" hint="Lowercase with dashes, e.g. whagons-deploy.">
                <input className="ui-input mono" value={name} required maxLength={120} autoFocus={!skill} onChange={(event) => setName(event.target.value)} placeholder="my-skill" />
              </Field>
              {projects && isWorkspaceOwner ? (
                <Field label="Project">
                  <ProjectSelect projects={projects} value={projectID} onChange={setProjectID} />
                </Field>
              ) : null}
            </div>
            <Field
              label={<>Description <span className={summaryTooLong ? "counter counterBad" : "counter"}>{summary.length}/{descriptionLimit}</span></>}
              hint="Agents read this to decide when to load the skill."
            >
              <textarea className="ui-input ui-textarea" rows={2} value={summary} onChange={(event) => setSummary(event.target.value)} placeholder="Use when…" />
            </Field>
            <div className="editorBodyHeader">
              <div className="segmented" role="tablist" aria-label="Editor view">
                <button type="button" role="tab" aria-selected={view === "write"} onClick={() => setView("write")}>Write</button>
                <button type="button" role="tab" aria-selected={view === "preview"} onClick={() => setView("preview")}>Preview</button>
              </div>
              <WordCountMeter words={words} />
            </div>
            {view === "write" ? (
              <textarea
                className="ui-input ui-textarea editorBody"
                aria-label="SKILL.md content"
                value={body}
                spellCheck={false}
                onChange={(event) => setBody(event.target.value)}
              />
            ) : (
              <div className="editorPreview"><Markdown source={body} /></div>
            )}
          </div>

          <aside className="editorSide">
            <div className="checkList">
              <h2>Publish checks</h2>
              <Check ok={level === "ok"} warn={level === "warn"}>
                {level === "fail"
                  ? `${words.toLocaleString()} words. Over ${wordLimits.fail.toLocaleString()} fails; split it into smaller skills.`
                  : level === "warn"
                    ? `${words.toLocaleString()} words. Over ${wordLimits.warn.toLocaleString()} publishes with a warning.`
                    : `${words.toLocaleString()} words, within ${wordLimits.warn.toLocaleString()}.`}
              </Check>
              <Check ok={!summaryTooLong}>{summaryTooLong ? `Description is ${summary.length} characters; the limit is ${descriptionLimit}.` : "Description within 300 characters."}</Check>
              {settings.status === "ready" ? (
                <Check ok={banned.length === 0}>
                  {project?.personal
                    ? "Personal project: banned terms are not checked."
                    : banned.length
                      ? <>Contains {banned.map((term) => <code key={term}>{term}</code>)}. Write “the Whagons developer” or “the operator” instead.</>
                      : "No banned terms."}
                </Check>
              ) : null}
              {!isWorkspaceOwner ? <p className="fieldHint">Your changes wait for the workspace owner's approval before agents install them.</p> : null}
            </div>
            {openItems.length ? (
              <div className="checkList">
                <h2>Resolves feedback</h2>
                <p className="fieldHint">Selected reports are marked fixed when this version publishes.</p>
                {openItems.map((item) => (
                  <label className="resolveOption" key={item.id}>
                    <input
                      type="checkbox"
                      checked={resolves.includes(item.id)}
                      onChange={(event) => setResolves((current) => event.target.checked ? [...current, item.id] : current.filter((id) => id !== item.id))}
                    />
                    <span>
                      <strong>{feedbackKindLabel[item.kind] ?? item.kind}</strong>
                      <small>{item.body}</small>
                    </span>
                  </label>
                ))}
              </div>
            ) : null}
            {error ? <div className="inlineError" role="alert"><AlertTriangle size={14} /> <span>{error}</span></div> : null}
          </aside>
        </div>
      </div>
    </form>
  );
}

function Check({ ok, warn, children }: { ok: boolean; warn?: boolean; children: React.ReactNode }) {
  const state = ok ? "ok" : warn ? "warn" : "fail";
  return (
    <div className={`check check--${state}`}>
      <span className="checkDot" aria-hidden="true" />
      <span>{children}</span>
      <span className="srOnly">{state === "ok" ? "passes" : state === "warn" ? "warning" : "fails"}</span>
    </div>
  );
}
