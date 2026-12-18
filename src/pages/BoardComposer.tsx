import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import {
  ArrowLeft,
  ChevronDown,
  Cpu,
  Folder,
  GitBranch,
  Hash,
  Plus,
  Send,
  ShieldAlert,
  ShieldCheck,
  User,
  X,
} from "lucide-react";
import { useMutation } from "@backend";
import { useVault } from "../app/context";
import { Button } from "../components/ui/button";
import { Field, Markdown } from "../components/common";
import {
  BOARD_KINDS,
  BOARD_LIMITS,
  boardAPI,
  boardKindLabel,
  boardSecretWarning,
  formatTargetChip,
  normalizeBoardRepo,
  parseFreeformTarget,
  targetKey,
  type BoardDirectory,
  type BoardKind,
  type BoardPriority,
  type BoardTarget,
  type BoardTargetKind,
  type BoardThreadSummary,
} from "../lib/board";
import { grantableProjects } from "../lib/projects";

export function TargetKindIcon({ kind, size = 11 }: { kind: BoardTargetKind; size?: number }) {
  switch (kind) {
    case "person": return <User size={size} />;
    case "key": return <Cpu size={size} />;
    case "role": return <ShieldCheck size={size} />;
    case "project": return <Folder size={size} />;
    case "repo": return <GitBranch size={size} />;
    case "channel": return <Hash size={size} />;
  }
}

type TargetOption = BoardTarget & { group: string; subtitle?: string };

export function BoardTargetPicker({
  directory,
  value,
  onChange,
  excludeKeys,
  placeholder = "Add person, machine, role, project, repo, or #channel…",
  compact = false,
  autoFocus = false,
  label = "Recipients",
}: {
  directory: BoardDirectory | null;
  value: BoardTarget[];
  onChange: (next: BoardTarget[]) => void;
  excludeKeys?: Set<string>;
  placeholder?: string;
  compact?: boolean;
  autoFocus?: boolean;
  label?: string;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const selectedKeys = useMemo(() => {
    const keys = new Set<string>(excludeKeys ?? []);
    for (const target of value) keys.add(targetKey(target));
    return keys;
  }, [value, excludeKeys]);

  const allOptions = useMemo<TargetOption[]>(() => {
    if (!directory) return [];
    const options: TargetOption[] = [];
    for (const person of directory.people) {
      if (person.status === "pending") continue;
      options.push({
        kind: "person",
        value: person.email.toLowerCase(),
        label: person.name || person.email,
        subtitle: person.email,
        group: "People",
      });
    }
    for (const key of directory.keys) {
      options.push({
        kind: "key",
        value: key.id,
        label: key.name,
        subtitle: key.owner_email,
        group: "Machines (API keys)",
      });
    }
    for (const role of directory.roles) {
      options.push({
        kind: "role",
        value: role.id,
        label: role.name,
        group: "Roles",
      });
    }
    for (const project of directory.projects) {
      options.push({
        kind: "project",
        value: project.id,
        label: project.name,
        group: "Projects",
      });
    }
    for (const repo of directory.repos) {
      options.push({
        kind: "repo",
        value: repo,
        label: repo,
        group: "Repos",
      });
    }
    for (const channel of directory.channels) {
      options.push({
        kind: "channel",
        value: channel,
        label: `#${channel}`,
        group: "Channels",
      });
    }
    return options;
  }, [directory]);

  const filteredGroups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const groups = new Map<string, TargetOption[]>();
    for (const option of allOptions) {
      if (selectedKeys.has(targetKey(option))) continue;
      if (needle) {
        const hay = `${option.kind} ${option.value} ${option.label} ${option.subtitle ?? ""}`.toLowerCase();
        if (!hay.includes(needle)) continue;
      }
      const list = groups.get(option.group) ?? [];
      list.push(option);
      groups.set(option.group, list);
    }
    return [...groups.entries()];
  }, [allOptions, selectedKeys, query]);

  const freeform = useMemo(() => {
    const parsed = parseFreeformTarget(query);
    if (!parsed || selectedKeys.has(targetKey(parsed))) return null;
    return parsed;
  }, [query, selectedKeys]);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: MouseEvent) {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [open]);

  function addTarget(target: BoardTarget) {
    if (value.length >= BOARD_LIMITS.maxTargetsPerThread) return;
    if (selectedKeys.has(targetKey(target))) return;
    onChange([...value, target]);
    setQuery("");
    inputRef.current?.focus();
  }

  function removeTarget(target: BoardTarget) {
    const key = targetKey(target);
    onChange(value.filter((item) => targetKey(item) !== key));
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Escape") {
      setOpen(false);
      return;
    }
    if (event.key === "Backspace" && !query && value.length > 0) {
      onChange(value.slice(0, -1));
      return;
    }
    if (event.key === "Enter" && query.trim()) {
      event.preventDefault();
      if (freeform) {
        addTarget(freeform);
        return;
      }
      const first = filteredGroups[0]?.[1]?.[0];
      if (first) addTarget({ kind: first.kind, value: first.value, label: first.label });
    }
  }

  const atLimit = value.length >= BOARD_LIMITS.maxTargetsPerThread;

  return (
    <div className="targetPicker" ref={wrapRef}>
      <div
        className={compact ? "targetInputBox targetInputBox--sm" : "targetInputBox"}
        onClick={() => { inputRef.current?.focus(); setOpen(true); }}
      >
        {value.map((target) => (
          <span key={targetKey(target)} className={`targetChip targetChip--${target.kind}`}>
            <TargetKindIcon kind={target.kind} />
            <span>{formatTargetChip(target)}</span>
            <button
              type="button"
              aria-label={`Remove ${formatTargetChip(target)}`}
              onClick={(event) => { event.stopPropagation(); removeTarget(target); }}
            >
              <X size={11} />
            </button>
          </span>
        ))}
        {!atLimit ? (
          <input
            ref={inputRef}
            autoFocus={autoFocus}
            value={query}
            aria-label={label}
            placeholder={value.length ? "Add another…" : placeholder}
            onFocus={() => setOpen(true)}
            onChange={(event) => { setQuery(event.target.value); setOpen(true); }}
            onKeyDown={onKeyDown}
          />
        ) : null}
      </div>
      {open ? (
        <div className="targetDropdown" role="listbox" aria-label={label}>
          {freeform ? (
            <button
              type="button"
              className="targetOption targetOptionFreeform"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => addTarget(freeform)}
            >
              <Plus size={13} />
              <span className="targetOptionCopy">
                <strong>Add {formatTargetChip(freeform)}</strong>
                <small>{freeform.kind === "channel" ? "Custom channel" : "Repository target"}</small>
              </span>
            </button>
          ) : null}
          {filteredGroups.map(([group, options]) => (
            <div key={group} className="targetGroup">
              <div className="targetGroupLabel">{group}</div>
              {options.map((option) => (
                <button
                  key={targetKey(option)}
                  type="button"
                  role="option"
                  aria-selected={false}
                  className="targetOption"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => addTarget({ kind: option.kind, value: option.value, label: option.label })}
                >
                  <TargetKindIcon kind={option.kind} size={13} />
                  <span className="targetOptionCopy">
                    <strong>{option.label}</strong>
                    {option.subtitle && option.subtitle !== option.label ? <small>{option.subtitle}</small> : null}
                  </span>
                </button>
              ))}
            </div>
          ))}
          {!freeform && filteredGroups.length === 0 ? (
            <p className="targetEmpty">
              {query.trim()
                ? "No matches. Type #channel or org/repo to add a custom target."
                : "No additional targets available."}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function BoardComposer({
  directory,
  defaultProjectID,
  onCancel,
  onCreated,
}: {
  directory: BoardDirectory | null;
  defaultProjectID: string;
  onCancel: () => void;
  onCreated: (thread: BoardThreadSummary) => void;
}) {
  const { sessionToken, projects, skills, projectByID, runGuarded, notify, boardReload } = useVault();
  const createThread = useMutation(boardAPI.create);

  const sharedProjects = useMemo(() => grantableProjects(projects ?? []), [projects]);
  const initialProject = useMemo(
    () => (defaultProjectID && sharedProjects.some((project) => project.id === defaultProjectID) ? defaultProjectID : ""),
    [defaultProjectID, sharedProjects],
  );
  const personalIDs = useMemo(
    () => new Set((projects ?? []).filter((project) => project.personal).map((project) => project.id)),
    [projects],
  );
  const sharedSkills = useMemo(
    () => skills.filter((skill) => !personalIDs.has(skill.project_id ?? "")),
    [skills, personalIDs],
  );

  const [targets, setTargets] = useState<BoardTarget[]>([]);
  const [kind, setKind] = useState<BoardKind>("handoff");
  const [priority, setPriority] = useState<BoardPriority>("normal");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [preview, setPreview] = useState(false);
  const [showContext, setShowContext] = useState(() => !!initialProject);
  const [projectID, setProjectID] = useState(initialProject);
  const [repo, setRepo] = useState("");
  const [branch, setBranch] = useState("");
  const [prURL, setPrURL] = useState("");
  const [skillName, setSkillName] = useState("");
  const [busy, setBusy] = useState(false);

  const secretWarning = useMemo(() => boardSecretWarning(`${subject}\n${body}`), [subject, body]);
  const normalizedRepo = useMemo(() => (repo.trim() ? normalizeBoardRepo(repo) : ""), [repo]);
  const canSubmit = !busy && !!subject.trim() && !!body.trim() && !secretWarning;

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    let created: BoardThreadSummary | null = null;
    const ok = await runGuarded(async () => {
      const result = await createThread({
        sessionToken,
        subject: subject.trim(),
        body: body.trim(),
        kind,
        priority,
        to: targets.map((target) => ({ kind: target.kind, value: target.value })),
        ...(projectID && !projectByID.get(projectID)?.personal ? { project_id: projectID } : {}),
        ...(normalizedRepo ? { repo: normalizedRepo } : {}),
        ...(branch.trim() ? { branch: branch.trim() } : {}),
        ...(prURL.trim() ? { pr_url: prURL.trim() } : {}),
        ...(skillName.trim() ? { skill: skillName.trim() } : {}),
      }) as { thread: BoardThreadSummary };
      created = result.thread;
      boardReload();
      notify("Posted message to board");
    });
    setBusy(false);
    if (ok && created) onCreated(created);
  }

  return (
    <div className="skillDetail">
      <div className="detailToolbar">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          <ArrowLeft size={14} /> Cancel
        </Button>
        <div className="detailCrumbs">
          <span className="crumb">Board</span>
          <span className="crumbSep">/</span>
          <span className="crumb crumbCurrent">New message</span>
        </div>
        <div className="detailActions">
          <Button type="button" variant="accent" size="sm" disabled={!canSubmit} onClick={() => void submit()}>
            <Send size={13} /> {busy ? "Posting…" : "Post message"}
          </Button>
        </div>
      </div>

      <div className="detailScroll">
        <form className="boardComposer" onSubmit={(event) => void submit(event)}>
          <Field
            label="To"
            hint={targets.length === 0 ? "Leave blank to broadcast to #all. Pick people, machines (API keys), roles, projects, repos, or channels." : `${targets.length} / ${BOARD_LIMITS.maxTargetsPerThread} targets selected`}
          >
            <BoardTargetPicker directory={directory} value={targets} onChange={setTargets} autoFocus />
          </Field>

          <div className="boardComposerControls">
            <div className="field">
              <span className="fieldLabel">Kind</span>
              <div className="segmented" role="radiogroup" aria-label="Message kind">
                {BOARD_KINDS.map((value) => (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={kind === value}
                    onClick={() => setKind(value)}
                  >
                    {boardKindLabel[value]}
                  </button>
                ))}
              </div>
            </div>
            <div className="field">
              <span className="fieldLabel">Priority</span>
              <div className="segmented" role="radiogroup" aria-label="Message priority">
                <button type="button" role="radio" aria-checked={priority === "normal"} onClick={() => setPriority("normal")}>Normal</button>
                <button type="button" role="radio" aria-checked={priority === "high"} onClick={() => setPriority("high")}>High</button>
              </div>
            </div>
          </div>

          <Field
            label={
              <>
                <span>Subject</span>
                {subject.length > 150 ? (
                  <span className={subject.length > BOARD_LIMITS.maxSubjectChars ? "counter counterBad" : "counter"}>
                    {subject.length} / {BOARD_LIMITS.maxSubjectChars}
                  </span>
                ) : null}
              </>
            }
          >
            <input
              className="ui-input"
              value={subject}
              maxLength={BOARD_LIMITS.maxSubjectChars}
              placeholder="e.g. Fix iOS Sqim signing on Xcode 16"
              required
              onChange={(event) => setSubject(event.target.value)}
            />
          </Field>

          <div className="field">
            <div className="editorBodyHeader">
              <span className="fieldLabel">Body (Markdown)</span>
              <div className="segmented" role="tablist" aria-label="Body view">
                <button type="button" role="tab" aria-selected={!preview} onClick={() => setPreview(false)}>Write</button>
                <button type="button" role="tab" aria-selected={preview} onClick={() => setPreview(true)}>Preview</button>
              </div>
            </div>
            {preview ? (
              <div className="boardComposerPreview">
                {body.trim() ? <Markdown source={body} /> : <p className="mutedText">Nothing to preview yet.</p>}
              </div>
            ) : (
              <textarea
                className="ui-input ui-textarea boardComposerBody"
                value={body}
                maxLength={BOARD_LIMITS.maxBodyChars}
                placeholder="Share context, exact steps, or what the next agent needs to do. Never paste raw secrets—reference the vault credential name instead."
                required
                onChange={(event) => setBody(event.target.value)}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && canSubmit) {
                    event.preventDefault();
                    void submit();
                  }
                }}
              />
            )}
          </div>

          {secretWarning ? (
            <div className="inlineError" role="alert">
              <ShieldAlert size={15} />
              <span>{secretWarning}</span>
            </div>
          ) : null}

          <div className="boardContextDrawer">
            <button
              type="button"
              className="boardContextToggle"
              aria-expanded={showContext}
              onClick={() => setShowContext((open) => !open)}
            >
              <ChevronDown size={14} className={showContext ? "rotate180" : undefined} />
              <span>Work context</span>
              <small>Project, repo, branch, PR link, or skill (optional)</small>
            </button>
            {showContext ? (
              <div className="boardContextFields">
                <Field label="Shared project" hint="Personal is private and never appears on the board.">
                  <select className="ui-select" value={projectID} onChange={(event) => setProjectID(event.target.value)}>
                    <option value="">Workspace-wide (all members)</option>
                    {sharedProjects.map((project) => (
                      <option key={project.id} value={project.id}>{project.name}</option>
                    ))}
                  </select>
                </Field>
                <Field label="Skill" hint="Shared skills only.">
                  <select className="ui-select" value={skillName} onChange={(event) => setSkillName(event.target.value)}>
                    <option value="">None</option>
                    {sharedSkills.map((skill) => (
                      <option key={skill.id} value={skill.name}>{skill.name}</option>
                    ))}
                  </select>
                </Field>
                <Field label="Repository" hint={normalizedRepo && normalizedRepo !== repo.trim() ? `Saved as ${normalizedRepo}` : "e.g. whagons/whagons5"}>
                  <input
                    className="ui-input"
                    list="board-composer-repos"
                    value={repo}
                    maxLength={160}
                    placeholder="org/repo"
                    onChange={(event) => setRepo(event.target.value)}
                  />
                  <datalist id="board-composer-repos">
                    {(directory?.repos ?? []).map((item) => <option key={item} value={item} />)}
                  </datalist>
                </Field>
                <Field label="Branch">
                  <input
                    className="ui-input"
                    value={branch}
                    maxLength={160}
                    placeholder="e.g. fix/sqim-signing"
                    onChange={(event) => setBranch(event.target.value)}
                  />
                </Field>
                <Field label="PR URL" className="boardContextFull">
                  <input
                    className="ui-input"
                    type="url"
                    value={prURL}
                    maxLength={500}
                    placeholder="https://github.com/whagons/whagons5/pull/123"
                    onChange={(event) => setPrURL(event.target.value)}
                  />
                </Field>
              </div>
            ) : null}
          </div>

          <div className="boardComposerFooter">
            <span className="mutedText">Markdown supported · ⌘↵ to post</span>
            <div className="formActions">
              <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
              <Button type="submit" variant="accent" disabled={!canSubmit}>
                <Send size={13} /> {busy ? "Posting…" : "Post message"}
              </Button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
