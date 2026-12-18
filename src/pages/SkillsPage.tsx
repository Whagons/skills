import { useEffect, useMemo, useRef, useState } from "react";
import { BookOpenText, FolderLock, MessageSquareWarning, Plus, Search } from "lucide-react";
import { useVault } from "../app/context";
import { Button } from "../components/ui/button";
import { EmptyState, Kbd } from "../components/common";
import { timeAgo } from "../lib/format";
import { creatableProjects, defaultCreateProject, wordCountLevel } from "../lib/projects";
import { cn } from "../lib/utils";
import { SkillDetail } from "./SkillDetail";
import { SkillEditor } from "./SkillEditor";

type StatusFilter = "all" | "review" | "feedback";

function isTyping(target: EventTarget | null) {
  const element = target as HTMLElement | null;
  return !!element && (element.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName));
}

export function SkillsPage() {
  const vault = useVault();
  const { skills, skillRows, projectFilter, projectByID, projects, selectedSkillID, selectSkill, isWorkspaceOwner, allowed } = vault;
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<StatusFilter>("all");
  const [mode, setMode] = useState<"view" | "edit" | "new">("view");
  const [mobileDetail, setMobileDetail] = useState(() => !!selectedSkillID);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const inProject = useMemo(() => projectFilter ? skills.filter((skill) => skill.project_id === projectFilter) : skills, [skills, projectFilter]);
  const filteredSkills = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return inProject.filter((skill) => {
      if (status === "review" && skill.approved) return false;
      if (status === "feedback" && !(skill.open_feedback && skill.open_feedback > 0)) return false;
      if (!needle) return true;
      return [skill.name, skill.summary].some((value) => value.toLowerCase().includes(needle));
    });
  }, [inProject, query, status]);
  const pendingCount = inProject.filter((skill) => !skill.approved).length;
  const feedbackCount = inProject.filter((skill) => (skill.open_feedback ?? 0) > 0).length;
  const hasFeedbackCounts = skills.some((skill) => skill.open_feedback !== null);

  const selectedSkill = inProject.find((skill) => skill.id === selectedSkillID || skill.name === selectedSkillID) ?? filteredSkills[0] ?? null;
  const selectedRow = selectedSkill ? skillRows.find((row) => row.id === selectedSkill.id) ?? null : null;
  const project = projectFilter ? projectByID.get(projectFilter) : undefined;
  const creatable = projects ? creatableProjects(projects, isWorkspaceOwner, (id) => allowed("skills:write", "", id)) : [];
  const canCreate = isWorkspaceOwner || (projects ? creatable.length > 0 : allowed("skills:write"));

  // Only fill an empty selection: a just-published skill may not be in the
  // list until the next refresh, and must stay selected meanwhile.
  useEffect(() => {
    if (selectedSkill && !selectedSkillID && mode === "view") selectSkill(selectedSkill.id);
  }, [selectedSkill, selectedSkillID, selectSkill, mode]);

  // j/k (or arrows while the list has focus) move through skills; "/" searches.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey || event.altKey || mode !== "view") return;
      if (document.querySelector(".dialogOverlay, .paletteOverlay")) return;
      const inList = listRef.current?.contains(document.activeElement) ?? false;
      if (event.key === "/" && !isTyping(event.target)) {
        event.preventDefault();
        searchRef.current?.focus();
        return;
      }
      if (isTyping(event.target) && !(event.target === searchRef.current && (event.key === "ArrowDown" || event.key === "ArrowUp"))) return;
      const down = event.key === "j" || (event.key === "ArrowDown" && (inList || event.target === searchRef.current));
      const up = event.key === "k" || (event.key === "ArrowUp" && inList);
      if (!down && !up) return;
      event.preventDefault();
      if (!filteredSkills.length) return;
      const index = filteredSkills.findIndex((skill) => skill.id === selectedSkill?.id);
      const next = filteredSkills[Math.min(filteredSkills.length - 1, Math.max(0, index + (down ? 1 : -1)))];
      selectSkill(next.id);
      listRef.current?.querySelector<HTMLElement>(`[data-skill-id="${CSS.escape(next.id)}"]`)?.focus();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [filteredSkills, selectedSkill, selectSkill, mode]);

  if (mode !== "view") {
    return (
      <SkillEditor
        skill={mode === "edit" ? selectedSkill : null}
        content={mode === "edit" ? selectedRow?.content ?? "" : ""}
        defaultProjectID={defaultCreateProject(creatable, projectFilter)}
        onCancel={() => setMode("view")}
        onSaved={(id) => { setMode("view"); if (id) selectSkill(id); setMobileDetail(true); }}
      />
    );
  }

  return (
    <div className="splitPage" data-mobile-view={mobileDetail && selectedSkill ? "detail" : "list"}>
      <section className="listPane" aria-label="Skill library">
        <div className="listPaneHeader">
          <div className="listPaneTitle">
            <h1>
              {project?.personal ? <FolderLock size={15} className="titleIcon" /> : null}
              {project ? project.name : "Skills"}
            </h1>
            <span className="countPill">{inProject.length}</span>
            {canCreate ? (
              <Button type="button" variant="default" size="sm" className="listNewButton" onClick={() => setMode("new")}>
                <Plus size={14} /> New
              </Button>
            ) : null}
          </div>
          {project?.personal ? <p className="listPaneNote">Private project. Only you can see these skills; they never sync to members.</p> : null}
          <div className="searchField">
            <Search size={14} />
            <input
              ref={searchRef}
              className="searchInput"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Escape") { setQuery(""); event.currentTarget.blur(); } }}
              placeholder="Filter skills"
              aria-label="Search skills"
            />
            <Kbd>/</Kbd>
          </div>
          <div className="segmented" role="tablist" aria-label="Skill status">
            <button type="button" role="tab" aria-selected={status === "all"} onClick={() => setStatus("all")}>All</button>
            <button type="button" role="tab" aria-selected={status === "review"} onClick={() => setStatus("review")}>
              Needs review{pendingCount ? <span className="segmentedCount">{pendingCount}</span> : null}
            </button>
            {hasFeedbackCounts ? (
              <button type="button" role="tab" aria-selected={status === "feedback"} onClick={() => setStatus("feedback")}>
                Feedback{feedbackCount ? <span className="segmentedCount">{feedbackCount}</span> : null}
              </button>
            ) : null}
          </div>
        </div>
        <div className="skillList" ref={listRef} role="listbox" aria-label="Skills">
          {filteredSkills.length === 0 ? (
            <EmptyState icon={<BookOpenText size={18} />} title={inProject.length ? "No matching skills" : "No skills yet"}>
              {inProject.length ? "Clear the filter to see every skill." : "Publish one here, or let an agent upload one with whagons-dev skills upload."}
            </EmptyState>
          ) : filteredSkills.map((skill) => {
            const level = wordCountLevel(skill.word_count);
            const skillProject = !projectFilter && skill.project_id ? projectByID.get(skill.project_id) : undefined;
            return (
              <button
                className={cn("skillRow", skill.id === selectedSkill?.id && "active")}
                key={skill.id}
                type="button"
                role="option"
                aria-selected={skill.id === selectedSkill?.id}
                data-skill-id={skill.id}
                tabIndex={skill.id === selectedSkill?.id ? 0 : -1}
                onClick={() => { selectSkill(skill.id); setMobileDetail(true); }}
              >
                <span className="skillRowTop">
                  <span className="skillRowName">{skill.name}</span>
                  <span className="skillRowTime">{timeAgo(skill.updated_at)}</span>
                </span>
                <span className="skillRowSummary">{skill.summary || "No description"}</span>
                <span className="skillRowMeta">
                  {!skill.approved ? <span className="statusTag statusTag--pending">Needs review</span> : null}
                  {(skill.open_feedback ?? 0) > 0 ? <span className="statusTag statusTag--feedback"><MessageSquareWarning size={11} />{skill.open_feedback}</span> : null}
                  {level !== "ok" ? <span className={`statusTag statusTag--${level}`}>{skill.word_count.toLocaleString()} words</span> : null}
                  {skillProject ? <span className="projectTag">{skillProject.personal ? <FolderLock size={10} /> : null}{skillProject.name}</span> : null}
                </span>
              </button>
            );
          })}
        </div>
      </section>
      <section className="detailPane" aria-label="Skill">
        {selectedSkill ? (
          <SkillDetail
            key={selectedSkill.id}
            skill={selectedSkill}
            row={selectedRow}
            onEdit={() => setMode("edit")}
            onBack={() => setMobileDetail(false)}
          />
        ) : (
          <EmptyState
            icon={<BookOpenText size={20} />}
            title="Your first skill belongs here"
            action={canCreate ? <Button type="button" variant="default" size="sm" onClick={() => setMode("new")}><Plus size={14} /> New skill</Button> : null}
          >
            Skills are SKILL.md files that every connected agent installs. Publish one here or upload it with the CLI.
          </EmptyState>
        )}
      </section>
    </div>
  );
}
