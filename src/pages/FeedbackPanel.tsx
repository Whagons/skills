import { useState } from "react";
import { Bot, Check, CircleSlash, MessageSquareWarning } from "lucide-react";
import { useMutation } from "@backend";
import { useVault } from "../app/context";
import { Button } from "../components/ui/button";
import { EmptyState } from "../components/common";
import type { OptionalQuery } from "../hooks/useOptionalQuery";
import { formatDate, timeAgo } from "../lib/format";
import { feedbackAPI, feedbackKindLabel, type Feedback, type FeedbackStatus } from "../lib/projects";
import type { SkillMeta } from "../lib/types";

// Agents report wrong, outdated or unclear skills with
// `whagons-dev skills report`; editors resolve each report here. `query` is
// the skill's feedback.list with status "all"; the tabs filter it locally.
export function FeedbackPanel({ skill, canResolve, query }: { skill: SkillMeta; canResolve: boolean; query: OptionalQuery<Feedback[]> }) {
  const [status, setStatus] = useState<FeedbackStatus>("open");
  const all = Array.isArray(query.data) ? query.data : [];
  const rows = all.filter((item) => item.status === status);
  const openCount = all.filter((item) => item.status === "open").length;

  return (
    <div className="feedbackPanel">
      <div className="feedbackToolbar">
        <div className="segmented" role="tablist" aria-label="Feedback status">
          {(["open", "fixed", "dismissed"] as const).map((value) => (
            <button key={value} type="button" role="tab" aria-selected={status === value} onClick={() => setStatus(value)}>
              {value === "open" ? "Open" : value === "fixed" ? "Fixed" : "Dismissed"}
              {value === "open" && openCount ? <span className="segmentedCount">{openCount}</span> : null}
            </button>
          ))}
        </div>
        <span className="feedbackHint">Agents report with <code>whagons-dev skills report {skill.name}</code></span>
      </div>
      {query.status === "error" ? <p className="inlineError" role="alert">Could not load feedback: {query.error}</p> : null}
      {query.status === "loading" && !rows.length ? <p className="mutedText">Loading feedback…</p> : null}
      {query.status !== "loading" && !rows.length && query.status !== "error" ? (
        <EmptyState icon={<MessageSquareWarning size={18} />} title={status === "open" ? "No open feedback" : `No ${status} feedback`}>
          {status === "open" ? "When an agent finds this skill wrong or outdated, its report shows up here." : null}
        </EmptyState>
      ) : null}
      <ol className="feedbackList">
        {rows.map((item) => <FeedbackItem key={item.id} item={item} skill={skill} canResolve={canResolve} onResolved={query.reload} />)}
      </ol>
    </div>
  );
}

function FeedbackItem({ item, skill, canResolve, onResolved }: { item: Feedback; skill: SkillMeta; canResolve: boolean; onResolved: () => void }) {
  const { sessionToken, runGuarded, notify } = useVault();
  const resolveFeedback = useMutation(feedbackAPI.resolve);
  const [action, setAction] = useState<"fixed" | "dismissed" | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const stale = !!item.skill_revision && item.skill_revision !== skill.updated_at;

  async function resolve() {
    if (!action) return;
    setBusy(true);
    const ok = await runGuarded(async () => {
      await resolveFeedback({ sessionToken, id: item.id, status: action, note: note.trim() });
      notify(action === "fixed" ? "Marked feedback fixed" : "Dismissed feedback");
    });
    setBusy(false);
    if (ok) { setAction(null); setNote(""); onResolved(); }
  }

  return (
    <li className={`feedbackItem feedbackItem--${item.status}`}>
      <div className="feedbackMeta">
        <span className={`kindTag kindTag--${item.kind}`}>{feedbackKindLabel[item.kind] ?? item.kind}</span>
        <span className="feedbackAuthor"><Bot size={12} /> {item.author || "Unknown agent"}</span>
        <span className="feedbackTime" title={formatDate(item.created_at)}>{timeAgo(item.created_at)}</span>
        {stale ? <span className="statusTag" title={`Reported against revision ${item.skill_revision}`}>Older revision</span> : null}
      </div>
      <p className="feedbackBody">{item.body}</p>
      {item.status !== "open" ? (
        <p className="feedbackResolution">
          {item.status === "fixed" ? <Check size={12} /> : <CircleSlash size={12} />}
          {item.status === "fixed" ? "Fixed" : "Dismissed"}{item.resolved_by ? ` by ${item.resolved_by}` : ""}{item.resolved_at ? ` · ${timeAgo(item.resolved_at)}` : ""}
          {item.note ? <span className="feedbackNote">“{item.note}”</span> : null}
        </p>
      ) : canResolve ? (
        action ? (
          <form className="resolveForm" onSubmit={(event) => { event.preventDefault(); void resolve(); }}>
            <input
              className="ui-input ui-input--sm"
              autoFocus
              value={note}
              maxLength={1000}
              placeholder={action === "fixed" ? "What changed? (optional)" : "Why dismiss? (optional)"}
              aria-label="Resolution note"
              onChange={(event) => setNote(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Escape") setAction(null); }}
            />
            <Button type="button" variant="ghost" size="sm" onClick={() => setAction(null)}>Cancel</Button>
            <Button type="submit" variant={action === "fixed" ? "accent" : "outline"} size="sm" disabled={busy}>
              {action === "fixed" ? "Mark fixed" : "Dismiss"}
            </Button>
          </form>
        ) : (
          <div className="feedbackActions">
            <Button type="button" variant="outline" size="sm" onClick={() => setAction("fixed")}><Check size={13} /> Mark fixed</Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => setAction("dismissed")}><CircleSlash size={13} /> Dismiss</Button>
          </div>
        )
      ) : null}
    </li>
  );
}
