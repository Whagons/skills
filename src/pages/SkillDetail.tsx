import { useState } from "react";
import { ArrowLeft, Check, Clipboard, FolderLock, Link2, Pencil, ShieldCheck, Trash2 } from "lucide-react";
import { api, useMutation } from "@backend";
import { useVault } from "../app/context";
import { Button } from "../components/ui/button";
import { Dialog, Markdown, ProjectSelect, WordCountMeter } from "../components/common";
import { Tooltip, TooltipContent, TooltipTrigger } from "../components/ui/tooltip";
import { useOptionalQuery } from "../hooks/useOptionalQuery";
import { formatDate, timeAgo } from "../lib/format";
import { feedbackAPI, projectsAPI, type Feedback, type FeedbackListStatus } from "../lib/projects";
import type { SkillMeta, SkillRow } from "../lib/types";
import { FeedbackPanel } from "./FeedbackPanel";

type DetailTab = "document" | "source" | "feedback";

function shareURL(skill: SkillMeta) {
  return `${window.location.origin}${window.location.pathname}#${encodeURIComponent(skill.id)}`;
}

export function SkillDetail({ skill, row: selectedRow, onEdit, onBack }: { skill: SkillMeta; row: SkillRow | null; onEdit: () => void; onBack: () => void }) {
  const { sessionToken, isWorkspaceOwner, allowed, runGuarded, notify, copyText, projects, projectByID, reloadProjects } = useVault();
  const approveSkill = useMutation(api.skills.approve);
  const deleteSkill = useMutation(api.skills.delete);
  const moveSkill = useMutation(projectsAPI.moveSkill);
  const [tab, setTab] = useState<DetailTab>("document");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);

  const selectedContent = selectedRow?.content ?? null;
  const selectedSkillApproved = selectedRow ? selectedRow.approved_at !== null : skill.approved;
  const project = skill.project_id ? projectByID.get(skill.project_id) : undefined;
  const canWrite = allowed("skills:write", skill.id, skill.project_id);
  // One call for every status; the panel filters open, fixed and dismissed.
  const feedback = useOptionalQuery<Feedback[]>(feedbackAPI.list, { sessionToken, skill: skill.id, status: "all" satisfies FeedbackListStatus }, 30000);
  const feedbackSupported = feedback.status !== "unsupported";
  const openCount = Array.isArray(feedback.data) ? feedback.data.filter((item) => item.status === "open").length : skill.open_feedback ?? 0;

  async function approve() {
    setBusy(true);
    await runGuarded(async () => {
      await approveSkill({ sessionToken, id: skill.id });
      notify("Approved skill for agent installation");
    });
    setBusy(false);
  }

  async function remove() {
    setBusy(true);
    const ok = await runGuarded(async () => {
      await deleteSkill({ sessionToken, id: skill.id });
      notify(`Deleted ${skill.name}`);
    });
    setBusy(false);
    if (ok) setConfirmDelete(false);
  }

  async function move(projectID: string) {
    if (!projectID || projectID === skill.project_id) return;
    await runGuarded(async () => {
      await moveSkill({ sessionToken, id: skill.id, project_id: projectID });
      reloadProjects();
      notify(`Moved ${skill.name} to ${projectByID.get(projectID)?.name ?? "project"}`);
    });
  }

  return (
    <div className="skillDetail">
      <div className="detailToolbar">
        <Button type="button" variant="ghost" size="sm" className="mobileBack" onClick={onBack}><ArrowLeft size={14} /> Skills</Button>
        <div className="detailCrumbs">
          {project ? <span className="crumb">{project.personal ? <FolderLock size={12} /> : null}{project.name}</span> : null}
          {project ? <span className="crumbSep">/</span> : null}
          <span className="crumb crumbCurrent">{skill.name}</span>
        </div>
        <div className="detailActions">
          {!selectedSkillApproved && isWorkspaceOwner ? (
            <Button type="button" variant="accent" size="sm" disabled={busy} onClick={() => void approve()}>
              <ShieldCheck size={14} /> Approve
            </Button>
          ) : null}
          {canWrite && (isWorkspaceOwner || !selectedSkillApproved) ? (
            <Button type="button" variant="outline" size="sm" disabled={selectedContent === null} onClick={onEdit}>
              <Pencil size={14} /> Edit
            </Button>
          ) : null}
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Copy skill"
                disabled={selectedContent === null}
                onClick={() => selectedContent !== null && void copyText(selectedContent, "Copied skill")}
              >
                <Clipboard size={15} />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Copy the full SKILL.md</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button type="button" variant="ghost" size="icon" aria-label="Copy share link" onClick={() => void copyText(shareURL(skill), "Copied share link")}>
                <Link2 size={15} />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Copy a deep link</TooltipContent>
          </Tooltip>
          {isWorkspaceOwner ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button type="button" variant="ghost" size="icon" className="dangerButton" aria-label="Delete skill" onClick={() => setConfirmDelete(true)}>
                  <Trash2 size={15} />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Delete skill</TooltipContent>
            </Tooltip>
          ) : null}
        </div>
      </div>

      <div className="detailScroll">
        <header className="detailHeader">
          <div className="detailTitleRow">
            <h1>{skill.name}</h1>
            <span className={selectedSkillApproved ? "statusPill statusPill--ok" : "statusPill statusPill--pending"}>
              {selectedSkillApproved ? <><Check size={12} /> Approved</> : "Needs review"}
            </span>
          </div>
          <p className="detailSummary">{skill.summary || "No description."}</p>
          <dl className="metaGrid">
            <div><dt>Updated</dt><dd title={formatDate(skill.updated_at)}>{timeAgo(skill.updated_at)}</dd></div>
            <div><dt>Created</dt><dd>{formatDate(skill.created_at)}</dd></div>
            <div><dt>Revision</dt><dd className="mono" title="The revision agents report feedback against">{skill.updated_at.replace(/\.\d+Z$/, "Z")}</dd></div>
            <div><dt>Size</dt><dd><WordCountMeter words={skill.word_count} /></dd></div>
            {projects ? (
              <div>
                <dt>Project</dt>
                <dd>
                  {isWorkspaceOwner ? (
                    <ProjectSelect projects={projects} value={skill.project_id} label="Move to project" onChange={(id) => void move(id)} />
                  ) : project?.name ?? "—"}
                </dd>
              </div>
            ) : null}
          </dl>
          {!selectedSkillApproved ? (
            <p className="inlineNote">
              {isWorkspaceOwner
                ? "Agents will not install this skill until you approve it."
                : "Waiting for the workspace owner to approve it. Agents will not install it until then."}
            </p>
          ) : null}
        </header>

        <div className="tabs" role="tablist" aria-label="Skill views">
          <button type="button" role="tab" aria-selected={tab === "document"} onClick={() => setTab("document")}>Document</button>
          <button type="button" role="tab" aria-selected={tab === "source"} onClick={() => setTab("source")}>Source</button>
          {feedbackSupported ? (
            <button type="button" role="tab" aria-selected={tab === "feedback"} onClick={() => setTab("feedback")}>
              Feedback{openCount ? <span className="tabCount">{openCount}</span> : null}
            </button>
          ) : null}
        </div>

        {tab === "document" ? (
          selectedContent !== null ? <Markdown source={selectedContent} /> : <div className="skeletonDoc" aria-label="Loading"><i /><i /><i /></div>
        ) : null}
        {tab === "source" ? (
          <pre className="sourceView">{selectedContent ?? "Loading…"}</pre>
        ) : null}
        {tab === "feedback" && feedbackSupported ? (
          <FeedbackPanel skill={skill} canResolve={canWrite} query={feedback} />
        ) : null}
      </div>

      <Dialog
        open={confirmDelete}
        title={`Delete ${skill.name}?`}
        description="Agents remove it on their next sync. This cannot be undone."
        onClose={() => setConfirmDelete(false)}
        footer={<>
          <Button type="button" variant="ghost" onClick={() => setConfirmDelete(false)}>Cancel</Button>
          <Button type="button" variant="destructive" disabled={busy} onClick={() => void remove()}><Trash2 size={14} /> Delete skill</Button>
        </>}
      />
    </div>
  );
}
