import { useEffect, useId, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Button } from "./ui/button";
import { cn } from "../lib/utils";
import { displayMarkdown } from "../lib/format";
import { wordCountLevel, wordLimits, type Project } from "../lib/projects";

export function PageHeader({ title, description, actions, eyebrow }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; eyebrow?: ReactNode }) {
  return (
    <header className="pageHeader">
      <div className="pageHeaderCopy">
        {eyebrow ? <p className="pageEyebrow">{eyebrow}</p> : null}
        <h1>{title}</h1>
        {description ? <p className="pageDescription">{description}</p> : null}
      </div>
      {actions ? <div className="pageActions">{actions}</div> : null}
    </header>
  );
}

export function Section({ title, description, actions, children, className }: { title?: ReactNode; description?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn("panel", className)}>
      {title || actions ? (
        <div className="panelHeader">
          <div>
            {title ? <h2>{title}</h2> : null}
            {description ? <p>{description}</p> : null}
          </div>
          {actions ? <div className="panelActions">{actions}</div> : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

export function EmptyState({ icon, title, children, action }: { icon?: ReactNode; title: ReactNode; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="emptyState">
      {icon ? <div className="emptyStateIcon">{icon}</div> : null}
      <strong>{title}</strong>
      {children ? <span>{children}</span> : null}
      {action}
    </div>
  );
}

export function Field({ label, hint, children, className }: { label: ReactNode; hint?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <label className={cn("field", className)}>
      <span className="fieldLabel">{label}</span>
      {children}
      {hint ? <span className="fieldHint">{hint}</span> : null}
    </label>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="kbd">{children}</kbd>;
}

export function Dialog({ open, title, description, onClose, children, footer, wide }: {
  open: boolean; title: ReactNode; description?: ReactNode; onClose: () => void; children?: ReactNode; footer?: ReactNode; wide?: boolean;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const titleID = useId();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    const first = panel.current?.querySelector<HTMLElement>("[autofocus], input, textarea, select, button:not(.dialogClose)");
    (first ?? panel.current)?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.stopPropagation(); closeRef.current(); }
      if (event.key === "Tab" && panel.current) {
        const focusable = [...panel.current.querySelectorAll<HTMLElement>("a[href], button:not(:disabled), input:not(:disabled), textarea, select, [tabindex]:not([tabindex='-1'])")];
        if (!focusable.length) return;
        const firstEl = focusable[0];
        const lastEl = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === firstEl) { event.preventDefault(); lastEl.focus(); }
        else if (!event.shiftKey && document.activeElement === lastEl) { event.preventDefault(); firstEl.focus(); }
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => { document.removeEventListener("keydown", onKey, true); previous?.focus?.(); };
  }, [open]);
  if (!open) return null;
  return (
    <div className="dialogOverlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className={cn("dialog", wide && "dialogWide")} role="dialog" aria-modal="true" aria-labelledby={titleID} ref={panel} tabIndex={-1}>
        <div className="dialogHeader">
          <div>
            <h2 id={titleID}>{title}</h2>
            {description ? <p>{description}</p> : null}
          </div>
          <Button type="button" variant="ghost" size="icon" className="dialogClose" aria-label="Close" onClick={onClose}><X size={16} /></Button>
        </div>
        {children ? <div className="dialogBody">{children}</div> : null}
        {footer ? <div className="dialogFooter">{footer}</div> : null}
      </div>
    </div>
  );
}

export function Markdown({ source }: { source: string }) {
  return (
    <article className="markdownDoc">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          img: ({ alt }) => <span className="mutedText">[Remote image blocked{alt ? `: ${alt}` : ""}]</span>,
          a: ({ href, children }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>,
        }}
      >
        {displayMarkdown(source)}
      </ReactMarkdown>
    </article>
  );
}

// Word count against the publish gate: warn above 1,000 words, fail above 2,000.
export function WordCountMeter({ words, compact }: { words: number; compact?: boolean }) {
  const level = wordCountLevel(words);
  const scale = wordLimits.fail * 1.2;
  const fill = Math.min(100, (words / scale) * 100);
  const label = level === "fail"
    ? `Over the ${wordLimits.fail.toLocaleString()}-word limit; publishing fails`
    : level === "warn"
      ? `Over ${wordLimits.warn.toLocaleString()} words; publishing warns`
      : `Within the ${wordLimits.warn.toLocaleString()}-word guideline`;
  return (
    <span className={cn("wordMeter", `wordMeter--${level}`, compact && "wordMeterCompact")} title={label}>
      <span className="wordMeterText">{words.toLocaleString()} words</span>
      <span className="wordMeterTrack" aria-hidden="true">
        <span className="wordMeterFill" style={{ width: `${fill}%` }} />
        <span className="wordMeterTick" style={{ left: `${(wordLimits.warn / scale) * 100}%` }} />
        <span className="wordMeterTick" style={{ left: `${(wordLimits.fail / scale) * 100}%` }} />
      </span>
      {!compact ? <span className="wordMeterLabel">{level === "ok" ? "" : level === "warn" ? "Long" : "Too long"}</span> : null}
      <span className="srOnly">{label}</span>
    </span>
  );
}

export function ProjectSelect({ projects, value, onChange, disabled, label = "Project", includePersonal = true, id }: {
  projects: Project[]; value: string; onChange: (id: string) => void; disabled?: boolean; label?: string; includePersonal?: boolean; id?: string;
}) {
  const options = includePersonal ? projects : projects.filter((project) => !project.personal);
  return (
    <select id={id} className="ui-select" aria-label={label} value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)}>
      {!options.some((project) => project.id === value) ? <option value={value}>{value ? "Unknown project" : "No project"}</option> : null}
      {options.map((project) => <option key={project.id} value={project.id}>{project.name}{project.personal ? " (private)" : ""}</option>)}
    </select>
  );
}
