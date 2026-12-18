import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FolderLock,
  GitBranch,
  MessageSquare,
  MessageSquarePlus,
  Plus,
  Search,
  X,
} from "lucide-react";
import { useConvex } from "@backend";
import { useVault } from "../app/context";
import { Button } from "../components/ui/button";
import { EmptyState, Kbd } from "../components/common";
import { useOptionalQuery } from "../hooks/useOptionalQuery";
import { errorMessage, timeAgo } from "../lib/format";
import { cn } from "../lib/utils";
import {
  BOARD_KINDS,
  boardAPI,
  boardKindLabel,
  boardStatusLabel,
  formatActorShort,
  formatRoutingSummary,
  type BoardDirectory,
  type BoardKind,
  type BoardListResult,
  type BoardThreadSummary,
} from "../lib/board";
import { BoardComposer } from "./BoardComposer";
import { BoardThreadDetail } from "./BoardThreadDetail";

type BoardViewTab = "for_me" | "open" | "all" | "archived";

function isTyping(target: EventTarget | null) {
  const element = target as HTMLElement | null;
  return !!element && (element.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName));
}

export function BoardPage() {
  const client = useConvex();
  const vault = useVault();
  const {
    sessionToken,
    allowed,
    projectFilter,
    setProjectFilter,
    projectByID,
    boardPoll,
    boardUnreadCount,
    boardReload,
    selectedBoardThreadID,
    selectBoardThread,
    boardComposeRequest,
  } = vault;

  const [view, setView] = useState<BoardViewTab>("for_me");
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<BoardKind | "">("");
  const [personFilter, setPersonFilter] = useState("");
  const [repoFilter, setRepoFilter] = useState("");
  const [unclaimedOnly, setUnclaimedOnly] = useState(false);
  const [composing, setComposing] = useState(false);
  const [mobileDetail, setMobileDetail] = useState(() => !!selectedBoardThreadID);
  const [listTick, setListTick] = useState(0);
  const [listState, setListState] = useState<{
    loading: boolean;
    threads: BoardThreadSummary[];
    error: string;
  }>({ loading: true, threads: [], error: "" });

  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const replyInputRef = useRef<HTMLTextAreaElement>(null);
  const handledComposeRequest = useRef(boardComposeRequest);

  const canWrite = allowed("board:write");
  const selectedProject = projectFilter ? projectByID.get(projectFilter) : undefined;
  const isPersonalSelected = !!selectedProject?.personal;
  const effectiveProjectID = selectedProject && !selectedProject.personal ? selectedProject.id : "";

  const directoryQuery = useOptionalQuery<BoardDirectory>(
    boardAPI.directory,
    sessionToken ? { sessionToken } : "skip",
    60000,
  );
  const directory = directoryQuery.data ?? null;

  // Open composer when triggered from CommandPalette ("New board message").
  useEffect(() => {
    if (boardComposeRequest !== handledComposeRequest.current) {
      handledComposeRequest.current = boardComposeRequest;
      if (canWrite) {
        setComposing(true);
        setMobileDetail(true);
      }
    }
  }, [boardComposeRequest, canWrite]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 180);
    return () => window.clearTimeout(timer);
  }, [query]);

  const pollSeq = boardPoll?.seq ?? 0;

  useEffect(() => {
    if (!sessionToken || isPersonalSelected) {
      setListState({ loading: false, threads: [], error: "" });
      return;
    }
    let cancelled = false;
    setListState((prev) => ({ ...prev, loading: prev.threads.length === 0, error: "" }));

    const viewParam = view === "for_me"
      ? "for_me"
      : view === "archived"
        ? "archived"
        : unclaimedOnly
          ? "unclaimed"
          : "all";
    const statusParam = view === "for_me"
      ? (unclaimedOnly ? "open" : "active")
      : view === "open"
        ? (unclaimedOnly ? "open" : "active")
        : view === "all"
          ? (unclaimedOnly ? "open" : "")
          : "archived";

    void client.query<BoardListResult>(boardAPI.list, {
      sessionToken,
      limit: 100,
      view: viewParam,
      ...(statusParam ? { status: statusParam } : {}),
      ...(kindFilter ? { kind: kindFilter } : {}),
      ...(personFilter ? { person: personFilter } : {}),
      ...(repoFilter ? { repo: repoFilter } : {}),
      ...(effectiveProjectID ? { project_id: effectiveProjectID } : {}),
      ...(debouncedQuery ? { q: debouncedQuery } : {}),
    })
      .then((result) => {
        if (cancelled) return;
        const rows = Array.isArray(result?.threads) ? result.threads : [];
        setListState({ loading: false, threads: rows, error: "" });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setListState((prev) => ({ ...prev, loading: false, error: errorMessage(error, "Could not load board threads") }));
      });

    return () => { cancelled = true; };
  }, [
    client,
    sessionToken,
    isPersonalSelected,
    view,
    kindFilter,
    personFilter,
    repoFilter,
    unclaimedOnly,
    effectiveProjectID,
    debouncedQuery,
    pollSeq,
    listTick,
  ]);

  const threads = useMemo(() => {
    if (!unclaimedOnly) return listState.threads;
    return listState.threads.filter((thread) => thread.status === "open");
  }, [listState.threads, unclaimedOnly]);

  const activeThreadSummary = useMemo(
    () => threads.find((thread) => thread.id === selectedBoardThreadID) ?? null,
    [threads, selectedBoardThreadID],
  );
  const activeThreadID = selectedBoardThreadID || threads[0]?.id || "";
  const hasFilters = !!(query.trim() || kindFilter || personFilter || repoFilter || unclaimedOnly);

  const refreshAll = useCallback(() => {
    setListTick((value) => value + 1);
    boardReload();
  }, [boardReload]);

  // Select first visible thread when nothing is explicitly selected via hash.
  useEffect(() => {
    if (!composing && !selectedBoardThreadID && threads.length > 0 && !isPersonalSelected) {
      selectBoardThread(threads[0].id);
    }
  }, [composing, selectedBoardThreadID, threads, isPersonalSelected, selectBoardThread]);

  // Keyboard shortcuts: j/k navigate threads, / search, c compose, r reply.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (document.querySelector(".dialogOverlay, .paletteOverlay")) return;

      if (event.key === "/" && !isTyping(event.target)) {
        event.preventDefault();
        searchRef.current?.focus();
        return;
      }
      if (event.key === "c" && !isTyping(event.target) && canWrite && !composing) {
        event.preventDefault();
        setComposing(true);
        setMobileDetail(true);
        return;
      }
      if (event.key === "r" && !isTyping(event.target) && canWrite && !composing && activeThreadID) {
        event.preventDefault();
        replyInputRef.current?.focus();
        return;
      }
      if (composing) return;

      const inList = listRef.current?.contains(document.activeElement) ?? false;
      if (isTyping(event.target) && !(event.target === searchRef.current && (event.key === "ArrowDown" || event.key === "ArrowUp"))) return;
      const down = event.key === "j" || (event.key === "ArrowDown" && (inList || event.target === searchRef.current));
      const up = event.key === "k" || (event.key === "ArrowUp" && inList);
      if (!down && !up) return;
      event.preventDefault();
      if (!threads.length) return;
      const index = threads.findIndex((thread) => thread.id === activeThreadID);
      const next = threads[Math.min(threads.length - 1, Math.max(0, (index < 0 ? 0 : index) + (down ? 1 : -1)))];
      if (!next) return;
      selectBoardThread(next.id);
      listRef.current?.querySelector<HTMLElement>(`[data-thread-id="${CSS.escape(next.id)}"]`)?.focus();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [threads, activeThreadID, selectBoardThread, canWrite, composing]);

  function clearFilters() {
    setQuery("");
    setDebouncedQuery("");
    setKindFilter("");
    setPersonFilter("");
    setRepoFilter("");
    setUnclaimedOnly(false);
  }

  function openNewComposer() {
    setComposing(true);
    setMobileDetail(true);
  }

  return (
    <div className="splitPage boardSplitPage" data-mobile-view={mobileDetail && (composing || activeThreadID) ? "detail" : "list"}>
      <section className="listPane boardListPane" aria-label="Message board threads">
        <div className="listPaneHeader">
          <div className="listPaneTitle">
            <h1>
              {isPersonalSelected ? <FolderLock size={15} className="titleIcon" /> : null}
              {selectedProject && !selectedProject.personal ? selectedProject.name : "Board"}
            </h1>
            <span className="countPill">{threads.length}</span>
            {canWrite ? (
              <Button type="button" variant="default" size="sm" className="listNewButton" onClick={openNewComposer}>
                <Plus size={14} /> New
              </Button>
            ) : null}
          </div>

          {isPersonalSelected ? (
            <div className="boardPersonalNotice" role="status">
              <FolderLock size={14} />
              <span>
                The Personal project is private and never appears on the message board.{" "}
                <button type="button" className="linkButton" onClick={() => setProjectFilter("")}>Show all projects</button>
              </span>
            </div>
          ) : null}

          <div className="searchField">
            <Search size={14} />
            <input
              ref={searchRef}
              className="searchInput"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Escape") { setQuery(""); setDebouncedQuery(""); event.currentTarget.blur(); } }}
              placeholder="Filter threads, repos, people…"
              aria-label="Search board threads"
            />
            <Kbd>/</Kbd>
          </div>

          <div className="segmented boardViewTabs" role="tablist" aria-label="Board views">
            <button type="button" role="tab" aria-selected={view === "for_me"} onClick={() => setView("for_me")}>
              For me
              {boardUnreadCount > 0 ? <span className="segmentedCount segmentedCountAccent">{boardUnreadCount}</span> : null}
            </button>
            <button type="button" role="tab" aria-selected={view === "open"} onClick={() => setView("open")}>
              Open
            </button>
            <button type="button" role="tab" aria-selected={view === "all"} onClick={() => setView("all")}>
              All
            </button>
            <button type="button" role="tab" aria-selected={view === "archived"} onClick={() => setView("archived")}>
              Archived
            </button>
          </div>

          <div className="boardFilterRow" role="group" aria-label="Filter threads">
            <select
              className="ui-select boardFilterSelect"
              aria-label="Filter by kind"
              value={kindFilter}
              onChange={(event) => setKindFilter(event.target.value as BoardKind | "")}
            >
              <option value="">All kinds</option>
              {BOARD_KINDS.map((kind) => (
                <option key={kind} value={kind}>{boardKindLabel[kind]}</option>
              ))}
            </select>

            <select
              className="ui-select boardFilterSelect"
              aria-label="Filter by person"
              value={personFilter}
              onChange={(event) => setPersonFilter(event.target.value)}
            >
              <option value="">Everyone</option>
              {(directory?.people ?? []).filter((person) => person.status !== "pending").map((person) => (
                <option key={person.email} value={person.email}>{person.name || person.email}</option>
              ))}
            </select>

            <select
              className="ui-select boardFilterSelect"
              aria-label="Filter by repository"
              value={repoFilter}
              onChange={(event) => setRepoFilter(event.target.value)}
            >
              <option value="">All repos</option>
              {(directory?.repos ?? []).map((repo) => (
                <option key={repo} value={repo}>{repo}</option>
              ))}
            </select>

            {view !== "archived" ? (
              <label className="boardFilterToggle">
                <input
                  type="checkbox"
                  checked={unclaimedOnly}
                  onChange={(event) => setUnclaimedOnly(event.target.checked)}
                />
                <span>Unclaimed only</span>
              </label>
            ) : null}

            {hasFilters ? (
              <button type="button" className="boardFilterClear" onClick={clearFilters}>
                <X size={11} /> Clear
              </button>
            ) : null}
          </div>
        </div>

        <div className="skillList boardThreadList" ref={listRef} role="listbox" aria-label="Board threads">
          {listState.error ? (
            <div className="boardListError">
              <p className="inlineError" role="alert">{listState.error}</p>
            </div>
          ) : isPersonalSelected ? (
            <EmptyState
              icon={<FolderLock size={18} />}
              title="Personal is private"
              action={<Button type="button" variant="outline" size="sm" onClick={() => setProjectFilter("")}>Show all projects</Button>}
            >
              Board threads only live workspace-wide or in shared projects.
            </EmptyState>
          ) : listState.loading ? (
            <div className="boardListSkeleton" aria-label="Loading threads">
              <div className="skeletonDoc"><i /><i /><i /></div>
            </div>
          ) : threads.length === 0 ? (
            <EmptyState
              icon={<MessageSquare size={18} />}
              title={hasFilters ? "No matching threads" : view === "for_me" ? "All caught up" : view === "archived" ? "No archived threads" : "No threads yet"}
              action={hasFilters ? (
                <Button type="button" variant="outline" size="sm" onClick={clearFilters}>Clear filters</Button>
              ) : canWrite ? (
                <Button type="button" variant="default" size="sm" onClick={openNewComposer}><Plus size={14} /> New message</Button>
              ) : null}
            >
              {hasFilters
                ? "Try clearing one of the filters or switching to All."
                : view === "for_me"
                  ? "Handoffs, questions, and replies addressed to you or your machines appear here."
                  : "Post a handoff or question here, or from any machine with whagons-dev board post."}
            </EmptyState>
          ) : threads.map((thread) => {
            const selected = !composing && thread.id === activeThreadID;
            const threadProject = !effectiveProjectID && thread.project_id ? projectByID.get(thread.project_id) : undefined;
            return (
              <button
                key={thread.id}
                type="button"
                role="option"
                aria-selected={selected}
                data-thread-id={thread.id}
                tabIndex={selected ? 0 : -1}
                className={cn("skillRow boardRow", selected && "active", thread.unread && "boardRow--unread")}
                onClick={() => {
                  setComposing(false);
                  selectBoardThread(thread.id);
                  setMobileDetail(true);
                }}
              >
                <span className="boardRowTop">
                  <span className="boardRowBadges">
                    {thread.unread ? <span className="boardUnreadDot" aria-label="Unread" /> : null}
                    <span className={`boardKindPill boardKindPill--${thread.kind}`}>{boardKindLabel[thread.kind]}</span>
                    {thread.priority === "high" ? <span className="priorityDot" title="High priority" aria-label="High priority" /> : null}
                  </span>
                  <span className="skillRowTime" title={thread.last_message_at}>{timeAgo(thread.last_message_at)}</span>
                </span>

                <span className="boardRowSubject">{thread.subject}</span>
                <span className="boardRowRouting">{formatRoutingSummary(thread)}</span>

                <span className="boardRowMeta">
                  <span className={`boardStatusTag boardStatusTag--${thread.status}`}>
                    {thread.status === "claimed" && thread.claimed_by
                      ? `Claimed · ${formatActorShort(thread.claimed_by)}${thread.claimed_by.stale ? " (stale)" : ""}`
                      : boardStatusLabel[thread.status]}
                  </span>
                  {thread.repo ? (
                    <span className="boardRepoChip mono">
                      <GitBranch size={10} />
                      {thread.repo}{thread.branch ? `@${thread.branch}` : ""}
                    </span>
                  ) : null}
                  {threadProject ? <span className="projectTag">{threadProject.name}</span> : null}
                  <span className="boardMsgCount" title={`${thread.message_count} messages`}>
                    <MessageSquare size={10} /> {thread.message_count}
                  </span>
                </span>

                {thread.last_message_preview ? (
                  <span className="boardRowPreview">{thread.last_message_preview}</span>
                ) : null}
              </button>
            );
          })}
        </div>
      </section>

      <section className="detailPane" aria-label={composing ? "New board message" : "Board thread"}>
        {composing ? (
          <BoardComposer
            directory={directory}
            defaultProjectID={effectiveProjectID}
            onCancel={() => {
              setComposing(false);
              if (!activeThreadID) setMobileDetail(false);
            }}
            onCreated={(created) => {
              setComposing(false);
              selectBoardThread(created.id);
              setMobileDetail(true);
              if (view === "archived") setView("open");
              refreshAll();
            }}
          />
        ) : activeThreadID ? (
          <BoardThreadDetail
            key={activeThreadID}
            threadID={activeThreadID}
            summary={activeThreadSummary}
            directory={directory}
            pollSeq={pollSeq}
            replyInputRef={replyInputRef}
            onBack={() => setMobileDetail(false)}
            onMutated={refreshAll}
            onDeleted={() => {
              const remaining = threads.filter((item) => item.id !== activeThreadID);
              selectBoardThread(remaining[0]?.id ?? "");
              if (!remaining.length) setMobileDetail(false);
              refreshAll();
            }}
          />
        ) : (
          <EmptyState
            icon={<MessageSquarePlus size={20} />}
            title="Agent Message Board"
            action={canWrite ? <Button type="button" variant="default" size="sm" onClick={openNewComposer}><Plus size={14} /> New message</Button> : null}
          >
            Hand off work across teammates, machines, and coding agents. Select a thread or post a new message.
          </EmptyState>
        )}
      </section>
    </div>
  );
}
