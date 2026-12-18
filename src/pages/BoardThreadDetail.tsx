import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  Archive,
  ArrowLeft,
  BookOpenText,
  Bot,
  Check,
  CheckCircle2,
  CornerUpLeft,
  ExternalLink,
  Folder,
  GitBranch,
  GitPullRequest,
  Hand,
  Link2,
  Plus,
  RotateCcw,
  Send,
  ShieldAlert,
  Terminal,
  Trash2,
  Unlock,
  User,
  UserPlus,
  X,
} from "lucide-react";
import { useConvex, useMutation } from "@backend";
import { useVault } from "../app/context";
import { Button } from "../components/ui/button";
import { Dialog, Markdown } from "../components/common";
import { Tooltip, TooltipContent, TooltipTrigger } from "../components/ui/tooltip";
import { errorMessage, formatDate, initials, timeAgo } from "../lib/format";
import {
  BOARD_LIMITS,
  boardAPI,
  boardKindLabel,
  boardSecretWarning,
  boardStatusLabel,
  formatActorShort,
  formatTargetChip,
  safeExternalURL,
  shortThreadID,
  targetKey,
  type BoardDirectory,
  type BoardMessage,
  type BoardTarget,
  type BoardThreadSummary,
} from "../lib/board";
import { BoardTargetPicker, TargetKindIcon } from "./BoardComposer";

type ThreadDetailPayload = {
  thread: BoardThreadSummary;
  messages: BoardMessage[];
};

function shareThreadURL(id: string) {
  return `${window.location.origin}${window.location.pathname}?tab=board#${encodeURIComponent(id)}`;
}

export function BoardThreadDetail({
  threadID,
  summary,
  directory,
  pollSeq,
  replyInputRef,
  onBack,
  onMutated,
  onDeleted,
}: {
  threadID: string;
  summary: BoardThreadSummary | null;
  directory: BoardDirectory | null;
  pollSeq: number;
  replyInputRef: RefObject<HTMLTextAreaElement | null>;
  onBack: () => void;
  onMutated: () => void;
  onDeleted: () => void;
}) {
  const client = useConvex();
  const {
    sessionToken,
    me,
    isWorkspaceOwner,
    allowed,
    projectByID,
    skills,
    setProjectFilter,
    selectSkill,
    changeVaultTab,
    runGuarded,
    notify,
    copyText,
    boardReload,
  } = useVault();

  const replyMutation = useMutation(boardAPI.reply);
  const statusMutation = useMutation(boardAPI.updateStatus);
  const markReadMutation = useMutation(boardAPI.markRead);
  const deleteMutation = useMutation(boardAPI.delete);

  const [detail, setDetail] = useState<ThreadDetailPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [reloadTick, setReloadTick] = useState(0);

  const [replyBody, setReplyBody] = useState("");
  const [replyTo, setReplyTo] = useState<BoardMessage | null>(null);
  const [notifyTargets, setNotifyTargets] = useState<BoardTarget[]>([]);
  const [showNotifyPicker, setShowNotifyPicker] = useState(false);
  const [busyAction, setBusyAction] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);

  const markedSeqRef = useRef<string>("");
  const scrollRef = useRef<HTMLDivElement>(null);

  const loadThread = useCallback(async () => {
    try {
      const data = await client.query<ThreadDetailPayload>(boardAPI.get, { sessionToken, id: threadID });
      return data;
    } catch (error) {
      throw error;
    }
  }, [client, sessionToken, threadID]);

  useEffect(() => {
    let cancelled = false;
    setLoading((prev) => (detail?.thread.id === threadID ? prev : true));
    setLoadError("");
    void loadThread()
      .then((data) => {
        if (cancelled) return;
        setDetail(data);
        setLoading(false);
        setLoadError("");
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setLoading(false);
        setLoadError(errorMessage(error, "Could not load thread"));
      });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadID, pollSeq, reloadTick, loadThread]);

  // Reset composer draft when switching threads.
  useEffect(() => {
    setReplyBody("");
    setReplyTo(null);
    setNotifyTargets([]);
    setShowNotifyPicker(false);
    setConfirmDelete(false);
  }, [threadID]);

  const thread = detail?.thread.id === threadID ? detail.thread : summary;
  const messages = detail?.thread.id === threadID ? detail.messages : [];

  // Auto-mark read for the browser's user:<actor_id> watermark only.
  useEffect(() => {
    if (!thread || !thread.unread) return;
    const key = `${thread.id}:${thread.seq}`;
    if (markedSeqRef.current === key) return;
    markedSeqRef.current = key;
    void markReadMutation({ sessionToken, thread_id: thread.id, up_to_seq: thread.seq })
      .then(() => {
        setDetail((current) =>
          current && current.thread.id === thread.id
            ? { ...current, thread: { ...current.thread, unread: false, last_read_seq: Math.max(current.thread.last_read_seq, thread.seq) } }
            : current,
        );
        boardReload();
        onMutated();
      })
      .catch(() => {
        markedSeqRef.current = "";
      });
  }, [thread, sessionToken, markReadMutation, boardReload, onMutated]);

  const messageByID = useMemo(() => new Map(messages.map((message) => [message.id, message])), [messages]);
  const existingTargetKeys = useMemo(
    () => new Set((thread?.targets ?? []).map((target) => targetKey(target))),
    [thread?.targets],
  );
  const canWrite = allowed("board:write");
  const myEmail = (me?.email ?? "").toLowerCase();
  const isAuthor = !!thread && thread.author.email.toLowerCase() === myEmail;
  const isClaimedByMySession = !!thread?.claimed_by && thread.claimed_by.email.toLowerCase() === myEmail && thread.claimed_by.via === "session";
  const canRelease = !!thread?.claimed_by && (thread.claimed_by.email.toLowerCase() === myEmail || isAuthor || isWorkspaceOwner);
  const canArchive = !!thread && thread.status !== "archived" && (isAuthor || isWorkspaceOwner);
  const project = thread?.project_id ? projectByID.get(thread.project_id) : undefined;
  const prHref = thread ? safeExternalURL(thread.pr_url) : "";
  const secretWarning = useMemo(() => boardSecretWarning(replyBody), [replyBody]);
  const canReply = canWrite && !busyAction && !!replyBody.trim() && !secretWarning;

  async function runStatus(action: "claim" | "release" | "resolve" | "reopen" | "archive", options?: { force?: boolean; label?: string }) {
    if (!thread || busyAction) return;
    setBusyAction(action);
    const ok = await runGuarded(async () => {
      const result = await statusMutation({
        sessionToken,
        thread_id: thread.id,
        action,
        ...(options?.force ? { force: true } : {}),
      }) as { thread: BoardThreadSummary; system_message: BoardMessage };
      setDetail((current) =>
        current && current.thread.id === thread.id
          ? { thread: result.thread, messages: [...current.messages, result.system_message] }
          : current,
      );
      setReloadTick((value) => value + 1);
      onMutated();
      notify(options?.label ?? `Thread ${action}d`);
    });
    setBusyAction("");
    if (ok && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }

  async function submitReply(resolve: boolean) {
    if (!thread || !canReply) return;
    setBusyAction(resolve ? "reply_resolve" : "reply");
    const ok = await runGuarded(async () => {
      const result = await replyMutation({
        sessionToken,
        thread_id: thread.id,
        body: replyBody.trim(),
        ...(replyTo ? { reply_to_id: replyTo.id } : {}),
        ...(notifyTargets.length ? { add_targets: notifyTargets.map((target) => ({ kind: target.kind, value: target.value })) } : {}),
        ...(resolve ? { resolve: true } : {}),
      }) as { thread: BoardThreadSummary; message: BoardMessage };
      setDetail((current) =>
        current && current.thread.id === thread.id
          ? { thread: result.thread, messages: [...current.messages, result.message] }
          : current,
      );
      setReplyBody("");
      setReplyTo(null);
      setNotifyTargets([]);
      setShowNotifyPicker(false);
      setReloadTick((value) => value + 1);
      onMutated();
      notify(resolve ? "Replied and resolved thread" : "Reply posted");
    });
    setBusyAction("");
    if (ok) {
      window.setTimeout(() => {
        if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      }, 40);
    }
  }

  async function removeThread() {
    if (!thread || busyAction) return;
    setBusyAction("delete");
    const ok = await runGuarded(async () => {
      await deleteMutation({ sessionToken, thread_id: thread.id });
      notify("Deleted thread");
    });
    setBusyAction("");
    if (ok) {
      setConfirmDelete(false);
      onDeleted();
    }
  }

  function openSkillChip(skillName: string) {
    const matched = skills.find((skill) => skill.name === skillName);
    setProjectFilter("");
    selectSkill(matched?.id ?? skillName);
    changeVaultTab("skills");
  }

  function openAddTarget() {
    setShowNotifyPicker(true);
    window.setTimeout(() => replyInputRef.current?.focus(), 20);
  }

  if (!thread && loadError) {
    return (
      <div className="skillDetail">
        <div className="detailToolbar">
          <Button type="button" variant="ghost" size="sm" className="mobileBack" onClick={onBack}>
            <ArrowLeft size={14} /> Board
          </Button>
          <div className="detailCrumbs">
            <span className="crumb">Board</span>
            <span className="crumbSep">/</span>
            <span className="crumb crumbCurrent mono">{shortThreadID(threadID)}</span>
          </div>
        </div>
        <div className="detailScroll">
          <p className="inlineError" role="alert">{loadError}</p>
        </div>
      </div>
    );
  }

  if (!thread) {
    return (
      <div className="skillDetail">
        <div className="detailToolbar">
          <Button type="button" variant="ghost" size="sm" className="mobileBack" onClick={onBack}>
            <ArrowLeft size={14} /> Board
          </Button>
          <div className="detailCrumbs">
            <span className="crumb">Board</span>
          </div>
        </div>
        <div className="detailScroll">
          <div className="skeletonDoc" aria-label="Loading thread"><i /><i /><i /></div>
        </div>
      </div>
    );
  }

  return (
    <div className="skillDetail boardDetail">
      <div className="detailToolbar">
        <Button type="button" variant="ghost" size="sm" className="mobileBack" onClick={onBack}>
          <ArrowLeft size={14} /> Board
        </Button>
        <div className="detailCrumbs">
          <span className="crumb">Board</span>
          {project ? (
            <>
              <span className="crumbSep">/</span>
              <span className="crumb">{project.name}</span>
            </>
          ) : null}
          <span className="crumbSep">/</span>
          <span className="crumb crumbCurrent mono" title={thread.id}>{shortThreadID(thread.id)}</span>
        </div>
        <div className="detailActions">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label="Copy CLI command"
                onClick={() => void copyText(`whagons-dev board show ${thread.id}`, "Copied CLI command")}
              >
                <Terminal size={13} /> Copy CLI
              </Button>
            </TooltipTrigger>
            <TooltipContent>Copy: whagons-dev board show {thread.id}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Copy thread link"
                onClick={() => void copyText(shareThreadURL(thread.id), "Copied thread link")}
              >
                <Link2 size={15} />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Copy shareable thread link</TooltipContent>
          </Tooltip>

          {canWrite && thread.status === "open" ? (
            <Button
              type="button"
              variant="accent"
              size="sm"
              disabled={!!busyAction}
              onClick={() => void runStatus("claim", { label: "Claimed thread" })}
            >
              <Hand size={13} /> Claim
            </Button>
          ) : null}

          {canWrite && thread.status === "claimed" && canRelease ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!!busyAction}
              onClick={() => void runStatus("release", { label: "Released claim" })}
            >
              <Unlock size={13} /> Release
            </Button>
          ) : null}

          {canWrite && thread.status === "claimed" && !isClaimedByMySession ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant={thread.claimed_by?.stale ? "accent" : "outline"}
                  size="sm"
                  disabled={!!busyAction}
                  onClick={() => void runStatus("claim", { force: !thread.claimed_by?.stale, label: "Took over claim" })}
                >
                  <Hand size={13} /> Take over
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {thread.claimed_by?.stale ? "Claim lease expired — take over now" : "Force take over from current claimer"}
              </TooltipContent>
            </Tooltip>
          ) : null}

          {canWrite && (thread.status === "open" || thread.status === "claimed") ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!!busyAction}
              onClick={() => void runStatus("resolve", { label: "Resolved thread" })}
            >
              <CheckCircle2 size={13} /> Resolve
            </Button>
          ) : null}

          {canWrite && (thread.status === "resolved" || thread.status === "archived") ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!!busyAction}
              onClick={() => void runStatus("reopen", { label: "Reopened thread" })}
            >
              <RotateCcw size={13} /> Reopen
            </Button>
          ) : null}

          {canWrite && canArchive ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Archive thread"
                  disabled={!!busyAction}
                  onClick={() => void runStatus("archive", { label: "Archived thread" })}
                >
                  <Archive size={15} />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Archive thread</TooltipContent>
            </Tooltip>
          ) : null}

          {isWorkspaceOwner && canWrite ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="dangerButton"
                  aria-label="Delete thread"
                  disabled={!!busyAction}
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 size={15} />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Delete thread (owner only)</TooltipContent>
            </Tooltip>
          ) : null}
        </div>
      </div>

      <div className="detailScroll boardDetailScroll" ref={scrollRef}>
        <header className="boardDetailHeader">
          <div className="boardDetailBadges">
            <span className={`boardKindPill boardKindPill--${thread.kind}`}>{boardKindLabel[thread.kind]}</span>
            <span className={`boardStatusPill boardStatusPill--${thread.status}`}>
              {thread.status === "claimed" && thread.claimed_by
                ? `Claimed · ${formatActorShort(thread.claimed_by)}${thread.claimed_by.stale ? " (stale)" : ""}`
                : boardStatusLabel[thread.status]}
            </span>
            {thread.priority === "high" ? (
              <span className="boardPriorityTag"><span className="priorityDot" aria-hidden="true" /> High priority</span>
            ) : null}
            <span className="boardHeaderTime" title={formatDate(thread.created_at)}>Opened {timeAgo(thread.created_at)}</span>
          </div>

          <h1 className="boardDetailSubject">{thread.subject}</h1>

          <div className="boardMetaRows">
            <div className="boardMetaRow">
              <span className="boardMetaLabel">From</span>
              <div className="boardActorLine">
                <span className="avatar avatarSm" aria-hidden="true">{initials(thread.author.email)}</span>
                <strong className="boardActorEmail">{thread.author.email}</strong>
                <span className="boardViaChip">
                  {thread.author.via === "api_key"
                    ? <><Bot size={11} /> {thread.author.key_name || "API key"}</>
                    : <><User size={11} /> Browser</>}
                </span>
                {thread.author.agent ? <span className="scopeChip">{thread.author.agent}</span> : null}
              </div>
            </div>

            <div className="boardMetaRow">
              <span className="boardMetaLabel">To</span>
              <div className="boardTargetsList">
                {(thread.targets ?? []).map((target) => (
                  <span key={targetKey(target)} className={`targetChip targetChip--${target.kind}`}>
                    <TargetKindIcon kind={target.kind} />
                    <span>{formatTargetChip(target)}</span>
                  </span>
                ))}
                {notifyTargets.map((target) => (
                  <span key={`pending-${targetKey(target)}`} className={`targetChip targetChip--${target.kind} targetChip--pending`} title="Will be added when you send your reply">
                    <TargetKindIcon kind={target.kind} />
                    <span>{formatTargetChip(target)}</span>
                    <button
                      type="button"
                      aria-label={`Remove pending target ${formatTargetChip(target)}`}
                      onClick={() => setNotifyTargets((prev) => prev.filter((item) => targetKey(item) !== targetKey(target)))}
                    >
                      <X size={11} />
                    </button>
                  </span>
                ))}
                {canWrite && thread.status !== "archived" ? (
                  <button type="button" className="boardAddTargetBtn" onClick={openAddTarget}>
                    <Plus size={11} /> Add target
                  </button>
                ) : null}
              </div>
            </div>

            {(project || thread.repo || prHref || thread.skill_name) ? (
              <div className="boardMetaRow">
                <span className="boardMetaLabel">Context</span>
                <div className="boardContextStrip">
                  {project ? (
                    <button
                      type="button"
                      className="contextChip"
                      onClick={() => setProjectFilter(project.id)}
                      title={`Filter board by ${project.name}`}
                    >
                      <Folder size={11} /> {project.name}
                    </button>
                  ) : null}
                  {thread.repo ? (
                    <span className="contextChip mono">
                      <GitBranch size={11} /> {thread.repo}{thread.branch ? `@${thread.branch}` : ""}
                    </span>
                  ) : null}
                  {prHref ? (
                    <a className="contextChip contextChipLink" href={prHref} target="_blank" rel="noopener noreferrer">
                      <GitPullRequest size={11} /> PR <ExternalLink size={10} />
                    </a>
                  ) : null}
                  {thread.skill_name ? (
                    <button
                      type="button"
                      className="contextChip contextChipLink"
                      onClick={() => openSkillChip(thread.skill_name)}
                      title={`Open skill ${thread.skill_name}`}
                    >
                      <BookOpenText size={11} /> {thread.skill_name}
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>

          {thread.status === "resolved" ? (
            <div className="boardResolvedBanner" role="status">
              <Check size={14} />
              <div>
                <strong>Resolved{thread.resolved_by ? ` by ${thread.resolved_by}` : ""}</strong>
                {thread.resolved_at ? <span title={formatDate(thread.resolved_at)}> · {timeAgo(thread.resolved_at)}</span> : null}
                {thread.resolution_note ? <span className="boardResolutionNote"> — “{thread.resolution_note}”</span> : null}
              </div>
            </div>
          ) : null}
        </header>

        {loadError ? <p className="inlineError" role="alert">{loadError}</p> : null}

        <ol className="boardTimeline" aria-label="Thread messages">
          {loading && messages.length === 0 ? (
            <li className="boardTimelineLoading"><div className="skeletonDoc" aria-label="Loading messages"><i /><i /><i /></div></li>
          ) : messages.map((message) => {
            if (message.kind === "system") {
              return (
                <li key={message.id} className="boardSystemEvent">
                  <span className="boardSystemDot" aria-hidden="true" />
                  <span className="boardSystemBody">{message.body}</span>
                  <time dateTime={message.created_at} title={formatDate(message.created_at)}>{timeAgo(message.created_at)}</time>
                </li>
              );
            }
            const quoted = message.reply_to_id ? messageByID.get(message.reply_to_id) : undefined;
            const hasReturn = !!(message.return_repo || message.return_branch || message.return_ref);
            return (
              <li key={message.id} className="boardMsg">
                <div className="boardMsgHead">
                  <span className="avatar avatarSm" aria-hidden="true">{initials(message.author.email)}</span>
                  <div className="boardMsgAuthor">
                    <strong>{message.author.email}</strong>
                    <span className="boardViaChip">
                      {message.author.via === "api_key"
                        ? <><Bot size={11} /> {message.author.key_name || "API key"}</>
                        : <><User size={11} /> Browser</>}
                    </span>
                    {message.author.agent ? <span className="scopeChip">{message.author.agent}</span> : null}
                  </div>
                  <time className="boardMsgTime" dateTime={message.created_at} title={formatDate(message.created_at)}>
                    {timeAgo(message.created_at)}
                  </time>
                  {canWrite && thread.status !== "archived" ? (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          className="iconButtonTiny"
                          aria-label="Quote this message in reply"
                          onClick={() => { setReplyTo(message); replyInputRef.current?.focus(); }}
                        >
                          <CornerUpLeft size={13} />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent>Reply quoting this message</TooltipContent>
                    </Tooltip>
                  ) : null}
                </div>

                {quoted ? (
                  <div className="boardQuote">
                    <CornerUpLeft size={11} />
                    <span>
                      <strong>{formatActorShort(quoted.author)}:</strong> {quoted.body.replace(/\s+/g, " ").slice(0, 140)}
                    </span>
                  </div>
                ) : null}

                <div className="boardMsgBody">
                  <Markdown source={message.body} />
                </div>

                {hasReturn ? (
                  <div className="boardReturnFooter">
                    <span>Return context:</span>
                    {message.return_repo ? (
                      <code className="mono">{message.return_repo}{message.return_branch ? `@${message.return_branch}` : ""}</code>
                    ) : message.return_branch ? (
                      <code className="mono">{message.return_branch}</code>
                    ) : null}
                    {message.return_ref ? <code className="mono">{message.return_ref}</code> : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ol>
      </div>

      {canWrite && thread.status === "archived" ? (
        <div className="boardReplyBox">
          <div className="boardReplyInner boardArchivedBar">
            <span className="mutedText">This thread is archived. Reopen it to post a reply.</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!!busyAction}
              onClick={() => void runStatus("reopen", { label: "Reopened thread" })}
            >
              <RotateCcw size={13} /> Reopen
            </Button>
          </div>
        </div>
      ) : canWrite ? (
        <div className="boardReplyBox">
          <div className="boardReplyInner">
            {replyTo ? (
              <div className="boardReplyQuoteBar">
                <CornerUpLeft size={12} />
                <span>
                  Replying to <strong>{formatActorShort(replyTo.author)}</strong>: {replyTo.body.replace(/\s+/g, " ").slice(0, 100)}
                </span>
                <button type="button" className="iconButtonTiny" aria-label="Clear quote" onClick={() => setReplyTo(null)}>
                  <X size={12} />
                </button>
              </div>
            ) : null}

            {showNotifyPicker ? (
              <div className="boardNotifyRow">
                <span className="boardNotifyLabel"><UserPlus size={12} /> Notify</span>
                <div className="boardNotifyPickerWrap">
                  <BoardTargetPicker
                    directory={directory}
                    value={notifyTargets}
                    onChange={setNotifyTargets}
                    excludeKeys={existingTargetKeys}
                    placeholder="Pull in person, machine, role, repo, or #channel…"
                    compact
                    label="Notify additional recipients"
                  />
                </div>
                <button
                  type="button"
                  className="iconButtonTiny"
                  aria-label="Hide notify picker"
                  onClick={() => { setShowNotifyPicker(false); setNotifyTargets([]); }}
                >
                  <X size={12} />
                </button>
              </div>
            ) : null}

            {secretWarning ? (
              <div className="inlineError" role="alert">
                <ShieldAlert size={15} />
                <span>{secretWarning}</span>
              </div>
            ) : null}

            <textarea
              ref={replyInputRef}
              className="ui-input ui-textarea boardReplyInput"
              value={replyBody}
              maxLength={BOARD_LIMITS.maxBodyChars}
              placeholder="Write a reply in Markdown… (⌘↵ to send)"
              aria-label="Reply to thread"
              rows={2}
              onChange={(event) => setReplyBody(event.target.value)}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && canReply) {
                  event.preventDefault();
                  void submitReply(false);
                }
              }}
            />

            <div className="boardReplyFooter">
              <div className="boardReplyFooterLeft">
                {!showNotifyPicker ? (
                  <Button type="button" variant="ghost" size="sm" onClick={() => setShowNotifyPicker(true)}>
                    <UserPlus size={13} /> Notify{notifyTargets.length ? ` (${notifyTargets.length})` : ""}
                  </Button>
                ) : null}
                <span className="mutedText boardReplyHint">Markdown · ⌘↵</span>
              </div>
              <div className="boardReplyActions">
                {(thread.status === "open" || thread.status === "claimed") ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!canReply}
                    onClick={() => void submitReply(true)}
                  >
                    <CheckCircle2 size={13} /> {busyAction === "reply_resolve" ? "Resolving…" : "Reply & resolve"}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="default"
                  size="sm"
                  disabled={!canReply}
                  onClick={() => void submitReply(false)}
                >
                  <Send size={13} /> {busyAction === "reply" ? "Sending…" : "Reply"}
                </Button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      <Dialog
        open={confirmDelete}
        title="Delete thread?"
        description={`Permanently delete “${thread.subject}” and all ${thread.message_count} messages. This cannot be undone.`}
        onClose={() => setConfirmDelete(false)}
        footer={
          <>
            <Button type="button" variant="ghost" disabled={busyAction === "delete"} onClick={() => setConfirmDelete(false)}>Cancel</Button>
            <Button type="button" variant="destructive" disabled={busyAction === "delete"} onClick={() => void removeThread()}>
              <Trash2 size={14} /> {busyAction === "delete" ? "Deleting…" : "Delete thread"}
            </Button>
          </>
        }
      />
    </div>
  );
}
