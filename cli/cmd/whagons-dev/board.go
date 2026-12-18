package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	boardMaxSubjectChars   = 200
	boardMaxBodyChars      = 16000
	boardMaxNoteChars      = 1000
	boardSummaryMaxBytes   = 4096
	boardStateMaxBytes     = 4 << 20
	boardDefaultClaimTTL   = 4 * time.Hour
	boardDefaultWatchEvery = 5 * time.Second
	boardDefaultWatchLimit = 30 * time.Minute
)

var (
	boardKinds        = []string{"handoff", "question", "request", "fyi"}
	boardPriorities   = []string{"normal", "high"}
	boardViews        = []string{"for_me", "all", "mine", "unclaimed", "archived"}
	boardListStatuses = []string{"active", "open", "claimed", "resolved", "archived", "all"}

	errBoardWatchTimeout = errors.New("timed out waiting for board activity")

	boardRepoSchemeRE = regexp.MustCompile(`(?i)^(?:https?://|ssh://|git://)`)
	boardRepoUserRE   = regexp.MustCompile(`^[^@/]+@`)
	boardRepoGitExtRE = regexp.MustCompile(`(?i)\.git$`)

	// Replaceable in tests for deterministic git detection and time handling.
	detectGitContextFn = detectGitContext
	boardNowFn         = time.Now

	boardPollBackoffMu    sync.Mutex
	boardPollBackoffUntil time.Time
	boardPollBackoffDur   = 30 * time.Minute
)

// ---------------------------------------------------------------------------
// API models mirroring shared/vault-api.ts

type BoardTarget struct {
	Kind  string `json:"kind"`
	Value string `json:"value"`
	Label string `json:"label"`
}

type BoardActor struct {
	ID      string `json:"id"`
	Email   string `json:"email"`
	Via     string `json:"via"`
	KeyID   string `json:"key_id"`
	KeyName string `json:"key_name"`
	Agent   string `json:"agent"`
}

type BoardClaim struct {
	BoardActor
	At        string  `json:"at"`
	ExpiresAt *string `json:"expires_at"`
	Stale     bool    `json:"stale"`
}

type BoardThreadSummary struct {
	ID                 string        `json:"id"`
	ProjectID          string        `json:"project_id"`
	Subject            string        `json:"subject"`
	Kind               string        `json:"kind"`
	Status             string        `json:"status"`
	Priority           string        `json:"priority"`
	Repo               string        `json:"repo"`
	Branch             string        `json:"branch"`
	PRURL              string        `json:"pr_url"`
	SkillName          string        `json:"skill_name"`
	Author             BoardActor    `json:"author"`
	Targets            []BoardTarget `json:"targets"`
	ClaimedBy          *BoardClaim   `json:"claimed_by"`
	ResolvedBy         string        `json:"resolved_by"`
	ResolvedAt         *string       `json:"resolved_at"`
	ResolutionNote     string        `json:"resolution_note"`
	MessageCount       int           `json:"message_count"`
	LastMessageID      string        `json:"last_message_id"`
	LastMessageAt      string        `json:"last_message_at"`
	LastMessageAuthor  string        `json:"last_message_author"`
	LastMessagePreview string        `json:"last_message_preview"`
	Seq                int64         `json:"seq"`
	CreatedAt          string        `json:"created_at"`
	UpdatedAt          string        `json:"updated_at"`
	Unread             bool          `json:"unread"`
	LastReadSeq        int64         `json:"last_read_seq"`
	MatchTier          *int          `json:"match_tier"`
	MatchReasons       []string      `json:"match_reasons"`
}

type BoardMessage struct {
	ID           string     `json:"id"`
	ThreadID     string     `json:"thread_id"`
	ReplyToID    string     `json:"reply_to_id"`
	Kind         string     `json:"kind"`
	Body         string     `json:"body"`
	Author       BoardActor `json:"author"`
	ReturnRepo   string     `json:"return_repo"`
	ReturnBranch string     `json:"return_branch"`
	ReturnRef    string     `json:"return_ref"`
	Seq          int64      `json:"seq"`
	CreatedAt    string     `json:"created_at"`
}

type BoardWhoami struct {
	ActorID        string   `json:"actor_id"`
	Email          string   `json:"email"`
	Name           string   `json:"name"`
	Via            string   `json:"via"`
	APIKeyID       string   `json:"api_key_id"`
	APIKeyName     string   `json:"api_key_name"`
	IsOwner        bool     `json:"is_owner"`
	RoleID         string   `json:"role_id"`
	RoleName       string   `json:"role_name"`
	Scopes         []string `json:"scopes"`
	WorkspaceID    string   `json:"workspace_id"`
	WorkspaceEmail string   `json:"workspace_email"`
}

type BoardDirectoryPerson struct {
	Email  string `json:"email"`
	Name   string `json:"name"`
	Status string `json:"status"`
}

type BoardDirectoryKey struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	OwnerEmail string `json:"owner_email"`
}

type BoardDirectoryItem struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type BoardDirectory struct {
	People   []BoardDirectoryPerson `json:"people"`
	Keys     []BoardDirectoryKey    `json:"keys"`
	Roles    []BoardDirectoryItem   `json:"roles"`
	Projects []BoardDirectoryItem   `json:"projects"`
	Channels []string               `json:"channels"`
	Repos    []string               `json:"repos"`
}

type BoardPollResult struct {
	Seq               int64                `json:"seq"`
	Changed           bool                 `json:"changed"`
	UnreadForMe       int                  `json:"unread_for_me"`
	OpenHandoffsForMe int                  `json:"open_handoffs_for_me"`
	Threads           []BoardThreadSummary `json:"threads"`
}

type BoardListResult struct {
	Seq     int64                `json:"seq"`
	Threads []BoardThreadSummary `json:"threads"`
	HasMore bool                 `json:"has_more"`
}

type BoardThreadDetail struct {
	Thread   BoardThreadSummary `json:"thread"`
	Messages []BoardMessage     `json:"messages"`
}

type BoardMessageResult struct {
	Thread  BoardThreadSummary `json:"thread"`
	Message BoardMessage       `json:"message"`
}

type BoardStatusResult struct {
	Thread        BoardThreadSummary `json:"thread"`
	SystemMessage BoardMessage       `json:"system_message"`
}

type BoardMarkReadResult struct {
	Updated     int `json:"updated"`
	UnreadForMe int `json:"unread_for_me"`
}

type BoardWatchThreadEvent struct {
	Thread   BoardThreadSummary `json:"thread"`
	Message  *BoardMessage      `json:"message,omitempty"`
	Messages []BoardMessage     `json:"messages,omitempty"`
}

type BoardInboxState struct {
	Whoami            *BoardWhoami         `json:"whoami,omitempty"`
	Seq               int64                `json:"seq"`
	SyncedAt          string               `json:"synced_at"`
	UnreadForMe       int                  `json:"unread_for_me"`
	OpenHandoffsForMe int                  `json:"open_handoffs_for_me"`
	Threads           []BoardThreadSummary `json:"threads"`
}

type BoardHookOutput struct {
	UnreadCount int                  `json:"unread_count"`
	Repo        string               `json:"repo,omitempty"`
	Branch      string               `json:"branch,omitempty"`
	Threads     []BoardThreadSummary `json:"threads"`
}

type boardGitContext struct {
	Repo   string
	Branch string
}

// ---------------------------------------------------------------------------
// Dispatch

func isLocalBoardCommand(command string, args []string) bool {
	if command == "hook" {
		return true
	}
	if command != "inbox" {
		return false
	}
	for _, arg := range args {
		if arg == "--" {
			return false
		}
		if arg == "--cached" || arg == "-cached" || arg == "--cached=true" || arg == "-cached=true" {
			return true
		}
	}
	return false
}

func runBoard(client *Client, apiKey string, config Config, command string, args []string) error {
	switch command {
	case "inbox":
		return runBoardInbox(client, apiKey, config, args)
	case "list":
		return runBoardList(client, apiKey, config, args)
	case "show":
		return runBoardShow(client, apiKey, config, args)
	case "post":
		return runBoardPost(client, apiKey, config, args)
	case "reply":
		return runBoardReply(client, apiKey, config, args)
	case "claim":
		return runBoardClaim(client, apiKey, config, args)
	case "release":
		return runBoardStatusUpdate(client, apiKey, "release", args)
	case "resolve":
		return runBoardStatusUpdate(client, apiKey, "resolve", args)
	case "reopen":
		return runBoardStatusUpdate(client, apiKey, "reopen", args)
	case "archive":
		return runBoardArchive(client, apiKey, args)
	case "ack":
		return runBoardAck(client, apiKey, config, args)
	case "watch":
		return runBoardWatch(client, apiKey, config, args)
	case "hook":
		return runBoardHook(config, args)
	case "whoami":
		return runBoardWhoami(client, apiKey, config, args)
	case "directory":
		return runBoardDirectory(client, apiKey, args)
	default:
		usage()
		return fmt.Errorf("unknown board command: %s", command)
	}
}

// ---------------------------------------------------------------------------
// Git context & normalization

// normalizeBoardRepo mirrors normalizeBoardRepo in shared/vault-api.ts:
// normalizes a git remote URL or shorthand ("git@github.com:Org/Repo.git",
// "https://github.com/Org/Repo", "Org/Repo") into lowercase "org/repo".
func normalizeBoardRepo(raw string) string {
	value := strings.TrimSpace(raw)
	if value == "" {
		return ""
	}
	value = boardRepoSchemeRE.ReplaceAllString(value, "")
	value = boardRepoUserRE.ReplaceAllString(value, "")
	if colon := strings.IndexByte(value, ':'); colon >= 0 && !strings.Contains(value[:colon], "/") {
		value = value[colon+1:]
	} else if firstSlash := strings.IndexByte(value, '/'); firstSlash >= 0 && strings.Contains(value[:firstSlash], ".") {
		value = value[firstSlash+1:]
	}
	value = strings.TrimLeft(value, "/")
	value = boardRepoGitExtRE.ReplaceAllString(value, "")
	value = strings.TrimRight(value, "/")
	var parts []string
	for _, part := range strings.Split(value, "/") {
		if part != "" {
			parts = append(parts, part)
		}
	}
	if len(parts) >= 2 {
		return strings.ToLower(parts[len(parts)-2] + "/" + parts[len(parts)-1])
	}
	return strings.ToLower(value)
}

func detectGitContext() boardGitContext {
	var out boardGitContext
	ctxRepo, cancelRepo := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancelRepo()
	if raw, err := exec.CommandContext(ctxRepo, "git", "remote", "get-url", "origin").Output(); err == nil {
		out.Repo = normalizeBoardRepo(string(raw))
	}
	ctxBranch, cancelBranch := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancelBranch()
	if raw, err := exec.CommandContext(ctxBranch, "git", "branch", "--show-current").Output(); err == nil {
		out.Branch = strings.TrimSpace(string(raw))
	}
	return out
}

func resolveBoardGitContext(noGit bool) boardGitContext {
	if noGit {
		return boardGitContext{}
	}
	return detectGitContextFn()
}

func resolveBoardAgent(flagValue string, config Config) string {
	return strings.TrimSpace(firstNonEmpty(flagValue, envValue("AGENT"), config.DefaultAgent))
}

func boardChannelsForConfig(config Config) []string {
	var out []string
	for _, ch := range config.BoardChannels {
		cleaned := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(ch), "#"))
		if cleaned != "" {
			out = addUnique(out, cleaned)
		}
	}
	if len(out) == 0 {
		return []string{"all"}
	}
	return out
}

func buildBoardContext(repo, branch string, config Config) map[string]any {
	ctx := map[string]any{
		"channels": boardChannelsForConfig(config),
	}
	if r := normalizeBoardRepo(repo); r != "" {
		ctx["repo"] = r
	}
	if b := strings.TrimSpace(branch); b != "" {
		ctx["branch"] = b
	}
	return ctx
}

// ---------------------------------------------------------------------------
// Local inbox cache & daemon sync

func boardInboxDir() string {
	if cfg := envValue("CONFIG"); cfg != "" {
		return filepath.Join(filepath.Dir(cfg), "inbox")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return filepath.Join(".whagons-dev", "inbox")
	}
	return filepath.Join(home, ".whagons-dev", "inbox")
}

func boardStatePath() string {
	return filepath.Join(boardInboxDir(), "state.json")
}

func boardSummaryPath() string {
	return filepath.Join(boardInboxDir(), "summary.txt")
}

func readBoardInboxState() (BoardInboxState, error) {
	data, err := readRegularFile(boardStatePath(), boardStateMaxBytes)
	if err != nil {
		return BoardInboxState{}, err
	}
	var state BoardInboxState
	if err := json.Unmarshal(data, &state); err != nil {
		return BoardInboxState{}, err
	}
	if state.Threads == nil {
		state.Threads = []BoardThreadSummary{}
	}
	return state, nil
}

func writeBoardInboxCache(state BoardInboxState) error {
	dir := boardInboxDir()
	if err := ensureSafeDirectory(dir, 0o700); err != nil {
		return err
	}
	if state.Threads == nil {
		state.Threads = []BoardThreadSummary{}
	}
	data, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	if err := writeRegularFile(filepath.Join(dir, "state.json"), data, 0o600); err != nil {
		return err
	}
	summary := renderBoardSummaryText(state)
	return writeRegularFile(filepath.Join(dir, "summary.txt"), []byte(summary), 0o600)
}

func renderBoardSummaryText(state BoardInboxState) string {
	if len(state.Threads) == 0 {
		return ""
	}
	var b strings.Builder
	for _, t := range state.Threads {
		unreadMark := " "
		if t.Unread {
			unreadMark = "*"
		}
		meta := t.Kind + "/" + t.Status
		if t.Priority == "high" {
			meta += "/high"
		}
		line := fmt.Sprintf("%s %s [%s] %s — from %s", unreadMark, t.ID, meta, singleLine(t.Subject), formatBoardActorShort(t.Author))
		if t.Repo != "" {
			line += " (" + t.Repo
			if t.Branch != "" {
				line += "@" + t.Branch
			}
			line += ")"
		}
		if len(t.MatchReasons) > 0 {
			line += " [" + strings.Join(t.MatchReasons, ",") + "]"
		}
		line += "\n"
		if b.Len()+len(line) > boardSummaryMaxBytes {
			break
		}
		b.WriteString(line)
	}
	return b.String()
}

func resetBoardPollBackoff() {
	boardPollBackoffMu.Lock()
	boardPollBackoffUntil = time.Time{}
	boardPollBackoffMu.Unlock()
}

func isBoardPollBackoffError(err error) bool {
	if err == nil {
		return false
	}
	var apiErr *apiError
	if errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusForbidden {
		return true
	}
	lower := strings.ToLower(err.Error())
	return strings.Contains(lower, "unknown function") ||
		strings.Contains(lower, "board:read") ||
		strings.Contains(lower, "forbidden")
}

// syncBoardInbox polls board.poll for the daemon and persists state.json and
// summary.txt under ~/.whagons-dev/inbox/. Older servers or keys lacking
// board:read trigger a silent 30-minute backoff without failing skill sync.
func syncBoardInbox(client *Client, apiKey string, config Config) error {
	if config.BoardPollDisabled {
		return nil
	}
	now := boardNowFn()
	boardPollBackoffMu.Lock()
	backedOff := now.Before(boardPollBackoffUntil)
	boardPollBackoffMu.Unlock()
	if backedOff {
		return nil
	}

	existing, readErr := readBoardInboxState()
	cacheMissing := readErr != nil
	var sinceSeq int64
	if !cacheMissing {
		sinceSeq = existing.Seq
	}

	var poll BoardPollResult
	err := client.Query("board.poll", map[string]any{
		"apiKey":    apiKey,
		"since_seq": sinceSeq,
		"context": map[string]any{
			"channels": boardChannelsForConfig(config),
		},
	}, &poll)
	if err != nil {
		if isBoardPollBackoffError(err) {
			boardPollBackoffMu.Lock()
			boardPollBackoffUntil = boardNowFn().Add(boardPollBackoffDur)
			boardPollBackoffMu.Unlock()
			return nil
		}
		return err
	}
	if !poll.Changed && !cacheMissing {
		return nil
	}

	whoami := existing.Whoami
	if whoami == nil {
		var w BoardWhoami
		if wErr := client.Query("board.whoami", map[string]any{"apiKey": apiKey}, &w); wErr == nil {
			whoami = &w
		}
	}
	threads := poll.Threads
	if threads == nil {
		threads = []BoardThreadSummary{}
	}
	next := BoardInboxState{
		Whoami:            whoami,
		Seq:               poll.Seq,
		SyncedAt:          boardNowFn().UTC().Format(time.RFC3339),
		UnreadForMe:       poll.UnreadForMe,
		OpenHandoffsForMe: poll.OpenHandoffsForMe,
		Threads:           threads,
	}
	return writeBoardInboxCache(next)
}

// applyLocalGitMatching enriches cached threads with local git repo/branch
// Tier-2 matching so `board inbox --cached` and `board hook` stay accurate
// across repositories without a network call.
func applyLocalGitMatching(threads []BoardThreadSummary, gitCtx boardGitContext) []BoardThreadSummary {
	out := make([]BoardThreadSummary, len(threads))
	repo := normalizeBoardRepo(gitCtx.Repo)
	branch := strings.TrimSpace(gitCtx.Branch)
	for i, t := range threads {
		cloned := t
		cloned.MatchReasons = append([]string(nil), t.MatchReasons...)
		if t.MatchTier != nil {
			tier := *t.MatchTier
			cloned.MatchTier = &tier
		}
		if repo != "" {
			threadRepo := normalizeBoardRepo(cloned.Repo)
			repoMatches := threadRepo == repo
			if !repoMatches {
				for _, target := range cloned.Targets {
					if target.Kind == "repo" && normalizeBoardRepo(target.Value) == repo {
						repoMatches = true
						break
					}
				}
			}
			if branch != "" && threadRepo == repo && cloned.Branch == branch {
				cloned.MatchReasons = addUnique(cloned.MatchReasons, "context:branch")
				cloned.MatchTier = minTierPtr(cloned.MatchTier, 2)
			}
			if repoMatches {
				cloned.MatchReasons = addUnique(cloned.MatchReasons, "context:repo")
				cloned.MatchTier = minTierPtr(cloned.MatchTier, 2)
			}
		}
		out[i] = cloned
	}
	return out
}

func minTierPtr(current *int, candidate int) *int {
	if current == nil || candidate < *current {
		v := candidate
		return &v
	}
	return current
}

func sortBoardThreadsForMe(threads []BoardThreadSummary) {
	sort.SliceStable(threads, func(i, j int) bool {
		ti, tj := 99, 99
		if threads[i].MatchTier != nil {
			ti = *threads[i].MatchTier
		}
		if threads[j].MatchTier != nil {
			tj = *threads[j].MatchTier
		}
		if ti != tj {
			return ti < tj
		}
		hi := threads[i].Priority == "high"
		hj := threads[j].Priority == "high"
		if hi != hj {
			return hi
		}
		if threads[i].Unread != threads[j].Unread {
			return threads[i].Unread
		}
		return threads[i].LastMessageAt > threads[j].LastMessageAt
	})
}

func isBoardThreadActive(status string) bool {
	return status == "open" || status == "claimed"
}

// ---------------------------------------------------------------------------
// Subcommands

func runBoardInbox(client *Client, apiKey string, config Config, args []string) error {
	fs := flag.NewFlagSet("board inbox", flag.ContinueOnError)
	unreadOnly := fs.Bool("unread", false, "only show unread threads")
	allThreads := fs.Bool("all", false, "show all active workspace threads")
	kind := fs.String("kind", "", "filter by kind (handoff|question|request|fyi)")
	repo := fs.String("repo", "", "filter by repo (org/repo or git URL)")
	branch := fs.String("branch", "", "filter by branch")
	project := fs.String("project", "", "filter by project name or id")
	cached := fs.Bool("cached", false, "read from local daemon cache without network calls")
	noGit := fs.Bool("no-git", false, "do not auto-detect git repo/branch")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := parseInterspersed(fs, args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return errors.New("usage: whagons-dev board inbox [--unread] [--all] [--kind KIND] [--repo REPO] [--branch BRANCH] [--project NAME] [--cached] [--no-git] [--json]")
	}
	cleanKind, err := validateOptionalEnum("--kind", *kind, boardKinds)
	if err != nil {
		return err
	}

	gitCtx := resolveBoardGitContext(*noGit)
	filterRepo := normalizeBoardRepo(*repo)
	filterBranch := strings.TrimSpace(*branch)
	ctxRepo := firstNonEmpty(filterRepo, gitCtx.Repo)
	ctxBranch := firstNonEmpty(filterBranch, gitCtx.Branch)

	if *cached {
		state, readErr := readBoardInboxState()
		if readErr != nil {
			res := BoardListResult{Threads: []BoardThreadSummary{}}
			if *asJSON {
				fmt.Println(prettyJSON(res))
				return nil
			}
			fmt.Println("No cached inbox yet. Run 'whagons-dev board inbox' or start 'whagons-dev daemon'.")
			return nil
		}
		matched := applyLocalGitMatching(state.Threads, boardGitContext{Repo: ctxRepo, Branch: ctxBranch})
		filtered := make([]BoardThreadSummary, 0, len(matched))
		projectWant := strings.TrimSpace(*project)
		for _, t := range matched {
			if !isBoardThreadActive(t.Status) {
				continue
			}
			if !*allThreads {
				if t.MatchTier == nil {
					continue
				}
				if *t.MatchTier == 3 && !t.Unread {
					continue
				}
			}
			if *unreadOnly && !t.Unread {
				continue
			}
			if cleanKind != "" && t.Kind != cleanKind {
				continue
			}
			if filterRepo != "" && !threadMatchesRepo(t, filterRepo) {
				continue
			}
			if filterBranch != "" && t.Branch != filterBranch {
				continue
			}
			if projectWant != "" && !strings.EqualFold(t.ProjectID, projectWant) {
				continue
			}
			filtered = append(filtered, t)
		}
		sortBoardThreadsForMe(filtered)
		res := BoardListResult{Seq: state.Seq, Threads: filtered}
		if *asJSON {
			fmt.Println(prettyJSON(res))
			return nil
		}
		printBoardInboxText(res.Threads, *allThreads, *unreadOnly)
		return nil
	}

	view := "for_me"
	if *allThreads {
		view = "all"
	}
	req := map[string]any{
		"apiKey":  apiKey,
		"view":    view,
		"status":  "active",
		"context": buildBoardContext(ctxRepo, ctxBranch, config),
	}
	if *unreadOnly {
		req["unread_only"] = true
	}
	if cleanKind != "" {
		req["kind"] = cleanKind
	}
	if filterRepo != "" {
		req["repo"] = filterRepo
	}
	if filterBranch != "" {
		req["branch"] = filterBranch
	}
	if projectID := resolveBoardProjectFilter(client, apiKey, *project); projectID != "" {
		req["project_id"] = projectID
	}

	var res BoardListResult
	if err := client.Query("board.list", req, &res); err != nil {
		return err
	}
	if res.Threads == nil {
		res.Threads = []BoardThreadSummary{}
	}
	if *asJSON {
		fmt.Println(prettyJSON(res))
		return nil
	}
	printBoardInboxText(res.Threads, *allThreads, *unreadOnly)
	return nil
}

func runBoardList(client *Client, apiKey string, config Config, args []string) error {
	fs := flag.NewFlagSet("board list", flag.ContinueOnError)
	view := fs.String("view", "", "view: for_me|all|mine|unclaimed|archived")
	status := fs.String("status", "", "status: active|open|claimed|resolved|archived|all")
	kind := fs.String("kind", "", "kind: handoff|question|request|fyi")
	person := fs.String("person", "", "filter by person email")
	key := fs.String("key", "", "filter by API key name or id")
	repo := fs.String("repo", "", "filter by repo (org/repo or git URL)")
	project := fs.String("project", "", "filter by project name or id")
	channel := fs.String("channel", "", "filter by channel name")
	query := fs.String("q", "", "substring search in subject and message bodies")
	limit := fs.Int("limit", 0, "maximum threads to return")
	noGit := fs.Bool("no-git", false, "do not auto-detect git repo/branch")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := parseInterspersed(fs, args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return errors.New("usage: whagons-dev board list [--view for_me|all|mine|unclaimed|archived] [--status STATUS] [--kind KIND] [--person EMAIL] [--key NAME] [--repo REPO] [--project NAME] [--channel NAME] [--q TEXT] [--limit N] [--json]")
	}
	cleanView, err := validateOptionalEnum("--view", *view, boardViews)
	if err != nil {
		return err
	}
	cleanStatus, err := validateOptionalEnum("--status", *status, boardListStatuses)
	if err != nil {
		return err
	}
	cleanKind, err := validateOptionalEnum("--kind", *kind, boardKinds)
	if err != nil {
		return err
	}
	if *limit < 0 {
		return errors.New("--limit must be non-negative")
	}

	gitCtx := resolveBoardGitContext(*noGit)
	filterRepo := normalizeBoardRepo(*repo)
	ctxRepo := firstNonEmpty(filterRepo, gitCtx.Repo)

	req := map[string]any{
		"apiKey":  apiKey,
		"context": buildBoardContext(ctxRepo, gitCtx.Branch, config),
	}
	if cleanView != "" {
		req["view"] = cleanView
	}
	if cleanStatus != "" {
		req["status"] = cleanStatus
	}
	if cleanKind != "" {
		req["kind"] = cleanKind
	}
	if p := strings.TrimSpace(*person); p != "" {
		req["person"] = p
	}
	if k := resolveBoardKeyFilter(client, apiKey, *key); k != "" {
		req["key_id"] = k
	}
	if filterRepo != "" {
		req["repo"] = filterRepo
	}
	if projID := resolveBoardProjectFilter(client, apiKey, *project); projID != "" {
		req["project_id"] = projID
	}
	if ch := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(*channel), "#")); ch != "" {
		req["channel"] = ch
	}
	if q := strings.TrimSpace(*query); q != "" {
		req["q"] = q
	}
	if *limit > 0 {
		req["limit"] = *limit
	}

	var res BoardListResult
	if err := client.Query("board.list", req, &res); err != nil {
		return err
	}
	if res.Threads == nil {
		res.Threads = []BoardThreadSummary{}
	}
	if *asJSON {
		fmt.Println(prettyJSON(res))
		return nil
	}
	if len(res.Threads) == 0 {
		fmt.Println("No board threads matched.")
		return nil
	}
	label := "THREADS"
	if cleanView != "" {
		label = strings.ToUpper(strings.ReplaceAll(cleanView, "_", " "))
	}
	fmt.Printf("%s (%d)\n", label, len(res.Threads))
	for _, t := range res.Threads {
		printBoardThreadItem(t)
	}
	if res.HasMore {
		fmt.Println("More threads available; refine filters or increase --limit.")
	}
	return nil
}

func runBoardShow(client *Client, apiKey string, config Config, args []string) error {
	fs := flag.NewFlagSet("board show", flag.ContinueOnError)
	markRead := fs.Bool("mark-read", false, "advance your read watermark for this thread")
	noGit := fs.Bool("no-git", false, "do not auto-detect git repo/branch")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := parseInterspersed(fs, args); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return errors.New("usage: whagons-dev board show <thread-id> [--mark-read] [--json]")
	}
	id := strings.TrimSpace(fs.Arg(0))
	if id == "" {
		return errors.New("thread id is required")
	}
	gitCtx := resolveBoardGitContext(*noGit)
	var detail BoardThreadDetail
	if err := client.Query("board.get", map[string]any{
		"apiKey":  apiKey,
		"id":      id,
		"context": buildBoardContext(gitCtx.Repo, gitCtx.Branch, config),
	}, &detail); err != nil {
		return err
	}
	if *markRead {
		var mr BoardMarkReadResult
		if err := client.Mutation("board.markRead", map[string]any{
			"apiKey":    apiKey,
			"thread_id": detail.Thread.ID,
			"up_to_seq": detail.Thread.Seq,
		}, &mr); err != nil {
			return err
		}
		detail.Thread.Unread = false
		detail.Thread.LastReadSeq = detail.Thread.Seq
	}
	if *asJSON {
		fmt.Println(prettyJSON(detail))
		return nil
	}
	printBoardThreadDetail(detail)
	return nil
}

func runBoardPost(client *Client, apiKey string, config Config, args []string) error {
	fs := flag.NewFlagSet("board post", flag.ContinueOnError)
	var toTargets multiFlag
	fs.Var(&toTargets, "to", "target recipient (repeatable or comma-separated)")
	kind := fs.String("kind", "handoff", "kind: handoff|question|request|fyi")
	priority := fs.String("priority", "normal", "priority: normal|high")
	project := fs.String("project", "", "shared project name or id")
	repo := fs.String("repo", "", "git repo (org/repo or remote URL)")
	branch := fs.String("branch", "", "git branch")
	prURL := fs.String("pr", "", "pull request URL")
	skill := fs.String("skill", "", "related vault skill name")
	agent := fs.String("agent", "", "agent session label")
	returnRef := fs.String("return-ref", "", "optional sender callback reference")
	noGit := fs.Bool("no-git", false, "do not auto-detect git repo/branch")
	bodyFlag := fs.String("body", "", "message body Markdown (or - to read stdin)")
	bodyFile := fs.String("body-file", "", "read message body from file")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := parseInterspersed(fs, args); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return errors.New("usage: whagons-dev board post <subject> [--to TARGET,...] [--kind handoff|question|request|fyi] [--priority normal|high] [--project NAME] [--repo REPO] [--branch BRANCH] [--pr URL] [--skill NAME] [--agent LABEL] [--return-ref REF] [--no-git] [--body TEXT | --body-file FILE | -] [--json]")
	}
	subject := strings.TrimSpace(fs.Arg(0))
	if subject == "" {
		return errors.New("subject is required")
	}
	if len([]rune(subject)) > boardMaxSubjectChars {
		return fmt.Errorf("subject is limited to %d characters", boardMaxSubjectChars)
	}
	cleanKind, err := validateOptionalEnum("--kind", *kind, boardKinds)
	if err != nil {
		return err
	}
	cleanPriority, err := validateOptionalEnum("--priority", *priority, boardPriorities)
	if err != nil {
		return err
	}
	body, err := resolveBoardBody(*bodyFlag, *bodyFile, fs.Args()[1:])
	if err != nil {
		return err
	}

	gitCtx := resolveBoardGitContext(*noGit)
	finalRepo := firstNonEmpty(normalizeBoardRepo(*repo), gitCtx.Repo)
	finalBranch := firstNonEmpty(strings.TrimSpace(*branch), gitCtx.Branch)
	finalAgent := resolveBoardAgent(*agent, config)

	req := map[string]any{
		"apiKey":   apiKey,
		"subject":  subject,
		"body":     body,
		"kind":     cleanKind,
		"priority": cleanPriority,
	}
	if len(toTargets) > 0 {
		req["to"] = []string(toTargets)
	}
	if p := strings.TrimSpace(*project); p != "" {
		req["project"] = p
	}
	if finalRepo != "" {
		req["repo"] = finalRepo
	}
	if finalBranch != "" {
		req["branch"] = finalBranch
	}
	if pr := strings.TrimSpace(*prURL); pr != "" {
		req["pr_url"] = pr
	}
	if sk := strings.TrimSpace(*skill); sk != "" {
		req["skill"] = sk
	}
	if finalAgent != "" {
		req["agent"] = finalAgent
	}
	if ref := strings.TrimSpace(*returnRef); ref != "" {
		req["return_ref"] = ref
	}

	var res BoardMessageResult
	if err := client.Mutation("board.create", req, &res); err != nil {
		return err
	}
	if *asJSON {
		fmt.Println(prettyJSON(res))
		return nil
	}
	fmt.Printf("Posted %s [%s · %s] %s\n", res.Thread.ID, res.Thread.Kind, res.Thread.Priority, res.Thread.Subject)
	if len(res.Thread.Targets) > 0 {
		fmt.Printf("  to: %s\n", formatBoardTargets(res.Thread.Targets))
	}
	return nil
}

func runBoardReply(client *Client, apiKey string, config Config, args []string) error {
	fs := flag.NewFlagSet("board reply", flag.ContinueOnError)
	replyTo := fs.String("reply-to", "", "parent message id to quote/reply to")
	var toTargets multiFlag
	fs.Var(&toTargets, "to", "additional recipient targets to notify (repeatable or comma-separated)")
	agent := fs.String("agent", "", "agent session label")
	returnRef := fs.String("return-ref", "", "optional callback reference")
	noGit := fs.Bool("no-git", false, "do not auto-detect git repo/branch")
	resolve := fs.Bool("resolve", false, "resolve the thread atomically with this reply")
	note := fs.String("note", "", "optional resolution note (used with --resolve)")
	bodyFlag := fs.String("body", "", "reply body Markdown (or - to read stdin)")
	bodyFile := fs.String("body-file", "", "read reply body from file")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := parseInterspersed(fs, args); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return errors.New("usage: whagons-dev board reply <thread-id> [--reply-to MSG_ID] [--to TARGET,...] [--agent LABEL] [--return-ref REF] [--no-git] [--resolve] [--note TEXT] [--json] <text... | ->")
	}
	threadID := strings.TrimSpace(fs.Arg(0))
	if threadID == "" {
		return errors.New("thread id is required")
	}
	if len([]rune(strings.TrimSpace(*note))) > boardMaxNoteChars {
		return fmt.Errorf("--note is limited to %d characters", boardMaxNoteChars)
	}
	body, err := resolveBoardBody(*bodyFlag, *bodyFile, fs.Args()[1:])
	if err != nil {
		return err
	}

	gitCtx := resolveBoardGitContext(*noGit)
	finalAgent := resolveBoardAgent(*agent, config)

	req := map[string]any{
		"apiKey":    apiKey,
		"thread_id": threadID,
		"body":      body,
	}
	if r := strings.TrimSpace(*replyTo); r != "" {
		req["reply_to_id"] = r
	}
	if len(toTargets) > 0 {
		req["add_targets"] = []string(toTargets)
	}
	if finalAgent != "" {
		req["agent"] = finalAgent
	}
	if gitCtx.Repo != "" {
		req["return_repo"] = gitCtx.Repo
	}
	if gitCtx.Branch != "" {
		req["return_branch"] = gitCtx.Branch
	}
	if ref := strings.TrimSpace(*returnRef); ref != "" {
		req["return_ref"] = ref
	}
	if *resolve {
		req["resolve"] = true
	}
	if n := strings.TrimSpace(*note); n != "" {
		req["resolution_note"] = n
	}

	var res BoardMessageResult
	if err := client.Mutation("board.reply", req, &res); err != nil {
		return err
	}
	if *asJSON {
		fmt.Println(prettyJSON(res))
		return nil
	}
	if *resolve || res.Thread.Status == "resolved" {
		fmt.Printf("Replied to %s (%s) and resolved.\n", res.Thread.ID, res.Message.ID)
	} else {
		fmt.Printf("Replied to %s (%s).\n", res.Thread.ID, res.Message.ID)
	}
	return nil
}

func runBoardClaim(client *Client, apiKey string, config Config, args []string) error {
	fs := flag.NewFlagSet("board claim", flag.ContinueOnError)
	agent := fs.String("agent", "", "agent session label")
	ttl := fs.Duration("ttl", boardDefaultClaimTTL, "claim lease duration (e.g. 4h, or 0 for no expiry)")
	force := fs.Bool("force", false, "take over an active claim held by another actor")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := parseInterspersed(fs, args); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return errors.New("usage: whagons-dev board claim <thread-id> [--agent LABEL] [--ttl 4h] [--force] [--json]")
	}
	threadID := strings.TrimSpace(fs.Arg(0))
	if threadID == "" {
		return errors.New("thread id is required")
	}
	if *ttl < 0 {
		return errors.New("--ttl must be non-negative")
	}
	ttlMinutes := 0
	if *ttl > 0 {
		ttlMinutes = int(*ttl / time.Minute)
		if ttlMinutes < 1 {
			return errors.New("--ttl must be 0 or at least 1m")
		}
	}

	req := map[string]any{
		"apiKey":            apiKey,
		"thread_id":         threadID,
		"action":            "claim",
		"claim_ttl_minutes": ttlMinutes,
	}
	if finalAgent := resolveBoardAgent(*agent, config); finalAgent != "" {
		req["agent"] = finalAgent
	}
	if *force {
		req["force"] = true
	}

	var res BoardStatusResult
	if err := client.Mutation("board.updateStatus", req, &res); err != nil {
		return err
	}
	if *asJSON {
		fmt.Println(prettyJSON(res))
		return nil
	}
	if res.Thread.ClaimedBy != nil && res.Thread.ClaimedBy.ExpiresAt != nil && *res.Thread.ClaimedBy.ExpiresAt != "" {
		fmt.Printf("Claimed %s — %s (expires %s)\n", res.Thread.ID, res.Thread.Subject, *res.Thread.ClaimedBy.ExpiresAt)
	} else {
		fmt.Printf("Claimed %s — %s\n", res.Thread.ID, res.Thread.Subject)
	}
	return nil
}

func runBoardStatusUpdate(client *Client, apiKey, action string, args []string) error {
	fs := flag.NewFlagSet("board "+action, flag.ContinueOnError)
	note := fs.String("note", "", "optional note")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := parseInterspersed(fs, args); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return fmt.Errorf("usage: whagons-dev board %s <thread-id> [--note TEXT] [--json]", action)
	}
	threadID := strings.TrimSpace(fs.Arg(0))
	if threadID == "" {
		return errors.New("thread id is required")
	}
	if len([]rune(strings.TrimSpace(*note))) > boardMaxNoteChars {
		return fmt.Errorf("--note is limited to %d characters", boardMaxNoteChars)
	}
	req := map[string]any{
		"apiKey":    apiKey,
		"thread_id": threadID,
		"action":    action,
	}
	if n := strings.TrimSpace(*note); n != "" {
		req["note"] = n
	}

	var res BoardStatusResult
	if err := client.Mutation("board.updateStatus", req, &res); err != nil {
		return err
	}
	if *asJSON {
		fmt.Println(prettyJSON(res))
		return nil
	}
	past := map[string]string{
		"release": "Released",
		"resolve": "Resolved",
		"reopen":  "Reopened",
	}[action]
	fmt.Printf("%s %s — %s\n", past, res.Thread.ID, res.Thread.Subject)
	return nil
}

func runBoardArchive(client *Client, apiKey string, args []string) error {
	fs := flag.NewFlagSet("board archive", flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "output JSON")
	if err := parseInterspersed(fs, args); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return errors.New("usage: whagons-dev board archive <thread-id> [--json]")
	}
	threadID := strings.TrimSpace(fs.Arg(0))
	if threadID == "" {
		return errors.New("thread id is required")
	}
	var res BoardStatusResult
	if err := client.Mutation("board.updateStatus", map[string]any{
		"apiKey":    apiKey,
		"thread_id": threadID,
		"action":    "archive",
	}, &res); err != nil {
		return err
	}
	if *asJSON {
		fmt.Println(prettyJSON(res))
		return nil
	}
	fmt.Printf("Archived %s — %s\n", res.Thread.ID, res.Thread.Subject)
	return nil
}

func runBoardAck(client *Client, apiKey string, config Config, args []string) error {
	fs := flag.NewFlagSet("board ack", flag.ContinueOnError)
	allForMe := fs.Bool("all-for-me", false, "mark every unread thread for you as read")
	noGit := fs.Bool("no-git", false, "do not auto-detect git repo/branch")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := parseInterspersed(fs, args); err != nil {
		return err
	}
	ids := make([]string, 0, fs.NArg())
	for _, raw := range fs.Args() {
		if trimmed := strings.TrimSpace(raw); trimmed != "" {
			ids = append(ids, trimmed)
		}
	}
	if *allForMe && len(ids) > 0 {
		return errors.New("cannot combine --all-for-me with explicit thread IDs")
	}
	if !*allForMe && len(ids) == 0 {
		return errors.New("usage: whagons-dev board ack <thread-id>... | --all-for-me [--json]")
	}

	req := map[string]any{"apiKey": apiKey}
	if *allForMe {
		gitCtx := resolveBoardGitContext(*noGit)
		req["all_for_me"] = true
		req["context"] = buildBoardContext(gitCtx.Repo, gitCtx.Branch, config)
	} else if len(ids) == 1 {
		req["thread_id"] = ids[0]
	} else {
		req["thread_ids"] = ids
	}

	var res BoardMarkReadResult
	if err := client.Mutation("board.markRead", req, &res); err != nil {
		return err
	}
	if *asJSON {
		fmt.Println(prettyJSON(res))
		return nil
	}
	fmt.Printf("Marked %d thread(s) read (%d unread remaining).\n", res.Updated, res.UnreadForMe)
	return nil
}

func runBoardWatch(client *Client, apiKey string, config Config, args []string) error {
	fs := flag.NewFlagSet("board watch", flag.ContinueOnError)
	threadID := fs.String("thread", "", "watch a single thread for replies or status changes")
	forMe := fs.Bool("for-me", false, "watch incoming threads addressed to you")
	kind := fs.String("kind", "", "filter incoming threads by kind (handoff|question|request|fyi)")
	interval := fs.Duration("interval", boardDefaultWatchEvery, "polling interval")
	timeout := fs.Duration("timeout", boardDefaultWatchLimit, "maximum wait duration before exiting 124")
	once := fs.Bool("once", false, "exit 0 after the first matching event")
	noGit := fs.Bool("no-git", false, "do not auto-detect git repo/branch")
	asJSON := fs.Bool("json", false, "output JSON / NDJSON")
	if err := parseInterspersed(fs, args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return errors.New("usage: whagons-dev board watch [--thread ID | --for-me] [--kind KIND] [--interval 5s] [--timeout 30m] [--once] [--json]")
	}
	cleanThread := strings.TrimSpace(*threadID)
	if cleanThread != "" && *forMe {
		return errors.New("specify either --thread or --for-me, not both")
	}
	cleanKind, err := validateOptionalEnum("--kind", *kind, boardKinds)
	if err != nil {
		return err
	}
	if *interval <= 0 {
		return errors.New("--interval must be positive")
	}
	if *timeout < 0 {
		return errors.New("--timeout must be non-negative")
	}

	gitCtx := resolveBoardGitContext(*noGit)
	ctxPayload := buildBoardContext(gitCtx.Repo, gitCtx.Branch, config)

	var deadline time.Time
	if *timeout > 0 {
		deadline = boardNowFn().Add(*timeout)
	}

	if cleanThread != "" {
		return watchBoardThread(client, apiKey, cleanThread, ctxPayload, *interval, deadline, *asJSON)
	}
	return watchBoardForMe(client, apiKey, cleanKind, ctxPayload, *interval, deadline, *once, *asJSON)
}

func watchBoardThread(client *Client, apiKey, threadID string, ctxPayload map[string]any, interval time.Duration, deadline time.Time, asJSON bool) error {
	var baseline BoardThreadDetail
	if err := client.Query("board.get", map[string]any{
		"apiKey":  apiKey,
		"id":      threadID,
		"context": ctxPayload,
	}, &baseline); err != nil {
		return err
	}
	canonicalID := baseline.Thread.ID
	baselineSeq := baseline.Thread.Seq
	baselineStatus := baseline.Thread.Status
	seenMsgs := map[string]bool{}
	for _, m := range baseline.Messages {
		seenMsgs[m.ID] = true
	}
	pollSeq := baselineSeq

	for {
		var poll BoardPollResult
		if err := client.Query("board.poll", map[string]any{
			"apiKey":    apiKey,
			"since_seq": pollSeq,
			"context":   ctxPayload,
		}, &poll); err != nil {
			return err
		}
		if poll.Changed || poll.Seq > pollSeq {
			pollSeq = poll.Seq
			var current BoardThreadDetail
			if err := client.Query("board.get", map[string]any{
				"apiKey":  apiKey,
				"id":      canonicalID,
				"context": ctxPayload,
			}, &current); err != nil {
				return err
			}
			var fresh []BoardMessage
			for _, m := range current.Messages {
				if !seenMsgs[m.ID] || m.Seq > baselineSeq {
					fresh = append(fresh, m)
				}
			}
			if len(fresh) > 0 || current.Thread.Status != baselineStatus {
				event := BoardWatchThreadEvent{
					Thread:   current.Thread,
					Messages: fresh,
				}
				if len(fresh) > 0 {
					latest := fresh[len(fresh)-1]
					event.Message = &latest
				}
				if asJSON {
					fmt.Println(prettyJSON(event))
				} else {
					fmt.Printf("Update on %s [%s]: %s\n", current.Thread.ID, current.Thread.Status, current.Thread.Subject)
					for _, m := range fresh {
						fmt.Printf("  %s (%s): %s\n", m.ID, formatBoardActorShort(m.Author), singleLine(m.Body))
					}
				}
				return nil
			}
		}

		if !deadline.IsZero() {
			remaining := time.Until(deadline)
			if remaining <= 0 {
				return &exitCodeError{code: 124, err: errBoardWatchTimeout}
			}
			wait := interval
			if remaining < wait {
				wait = remaining
			}
			time.Sleep(wait)
		} else {
			time.Sleep(interval)
		}
	}
}

func watchBoardForMe(client *Client, apiKey, kind string, ctxPayload map[string]any, interval time.Duration, deadline time.Time, once, asJSON bool) error {
	var pollSeq int64
	emitted := map[string]int64{}

	for {
		var poll BoardPollResult
		if err := client.Query("board.poll", map[string]any{
			"apiKey":    apiKey,
			"since_seq": pollSeq,
			"context":   ctxPayload,
		}, &poll); err != nil {
			return err
		}
		if poll.Seq > pollSeq {
			pollSeq = poll.Seq
		}
		if poll.Changed || len(poll.Threads) > 0 {
			emittedAny := false
			for _, t := range poll.Threads {
				if !t.Unread || !isBoardThreadActive(t.Status) {
					continue
				}
				if kind != "" && t.Kind != kind {
					continue
				}
				if prevSeq, ok := emitted[t.ID]; ok && prevSeq >= t.Seq {
					continue
				}
				emitted[t.ID] = t.Seq
				emittedAny = true
				if asJSON {
					line, err := json.Marshal(t)
					if err != nil {
						return err
					}
					fmt.Println(string(line))
				} else {
					printBoardThreadItem(t)
				}
				if once {
					return nil
				}
			}
			if once && emittedAny {
				return nil
			}
		}

		if !deadline.IsZero() {
			remaining := time.Until(deadline)
			if remaining <= 0 {
				return &exitCodeError{code: 124, err: errBoardWatchTimeout}
			}
			wait := interval
			if remaining < wait {
				wait = remaining
			}
			time.Sleep(wait)
		} else {
			time.Sleep(interval)
		}
	}
}

func runBoardHook(config Config, args []string) error {
	_ = config
	fs := flag.NewFlagSet("board hook", flag.ContinueOnError)
	format := fs.String("format", "text", "output format: text|json")
	noGit := fs.Bool("no-git", false, "do not auto-detect git repo/branch")
	if err := parseInterspersed(fs, args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return errors.New("usage: whagons-dev board hook [--format text|json] [--no-git]")
	}
	cleanFormat := strings.ToLower(strings.TrimSpace(*format))
	if cleanFormat != "text" && cleanFormat != "json" {
		return errors.New("--format must be text or json")
	}

	state, err := readBoardInboxState()
	if err != nil {
		return nil
	}
	gitCtx := resolveBoardGitContext(*noGit)
	matched := applyLocalGitMatching(state.Threads, gitCtx)
	var items []BoardThreadSummary
	for _, t := range matched {
		if !t.Unread || !isBoardThreadActive(t.Status) {
			continue
		}
		if t.MatchTier == nil || *t.MatchTier > 2 {
			continue
		}
		items = append(items, t)
	}
	if len(items) == 0 {
		return nil
	}
	sortBoardThreadsForMe(items)

	if cleanFormat == "json" {
		out := BoardHookOutput{
			UnreadCount: len(items),
			Repo:        gitCtx.Repo,
			Branch:      gitCtx.Branch,
			Threads:     items,
		}
		fmt.Println(prettyJSON(out))
		return nil
	}

	plural := "messages"
	if len(items) == 1 {
		plural = "message"
	}
	fmt.Printf("[whagons-dev board] %d unread %s for you:\n", len(items), plural)
	limit := len(items)
	if limit > 3 {
		limit = 3
	}
	for _, t := range items[:limit] {
		tags := t.Kind
		if t.Priority == "high" {
			tags += " · high"
		}
		reason := ""
		if len(t.MatchReasons) > 0 {
			reason = " · " + strings.Join(t.MatchReasons, ", ")
		}
		fmt.Printf("- %s [%s] %s (from %s%s)\n", t.ID, tags, singleLine(t.Subject), formatBoardActorShort(t.Author), reason)
	}
	if len(items) > limit {
		fmt.Printf("... and %d more — run: whagons-dev board inbox\n", len(items)-limit)
	} else {
		fmt.Println("Run: whagons-dev board inbox")
	}
	return nil
}

func runBoardWhoami(client *Client, apiKey string, config Config, args []string) error {
	fs := flag.NewFlagSet("board whoami", flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "output JSON")
	if err := parseInterspersed(fs, args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return errors.New("usage: whagons-dev board whoami [--json]")
	}
	var who BoardWhoami
	if err := client.Query("board.whoami", map[string]any{"apiKey": apiKey}, &who); err != nil {
		return err
	}
	if *asJSON {
		fmt.Println(prettyJSON(who))
		return nil
	}
	actorLabel := who.Email
	if who.Name != "" {
		actorLabel = fmt.Sprintf("%s (%s)", who.Email, who.Name)
	}
	fmt.Printf("Actor:     %s\n", actorLabel)
	viaLabel := who.Via
	if who.APIKeyName != "" || who.APIKeyID != "" {
		viaLabel = fmt.Sprintf("%s (%s · %s)", who.Via, firstNonEmpty(who.APIKeyName, "unnamed"), who.APIKeyID)
	}
	fmt.Printf("Via:       %s\n", viaLabel)
	roleLabel := firstNonEmpty(who.RoleName, who.RoleID, "-")
	if who.RoleName != "" && who.RoleID != "" {
		roleLabel = fmt.Sprintf("%s (%s)", who.RoleName, who.RoleID)
	}
	if who.IsOwner {
		roleLabel += " [owner]"
	}
	fmt.Printf("Role:      %s\n", roleLabel)
	fmt.Printf("Workspace: %s (%s)\n", firstNonEmpty(who.WorkspaceEmail, "-"), who.WorkspaceID)
	if len(who.Scopes) > 0 {
		fmt.Printf("Scopes:    %s\n", strings.Join(who.Scopes, ", "))
	} else {
		fmt.Println("Scopes:    none")
	}
	if agent := resolveBoardAgent("", config); agent != "" {
		fmt.Printf("Agent:     %s\n", agent)
	}
	return nil
}

func runBoardDirectory(client *Client, apiKey string, args []string) error {
	fs := flag.NewFlagSet("board directory", flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "output JSON")
	if err := parseInterspersed(fs, args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return errors.New("usage: whagons-dev board directory [--json]")
	}
	var dir BoardDirectory
	if err := client.Query("board.directory", map[string]any{"apiKey": apiKey}, &dir); err != nil {
		return err
	}
	if *asJSON {
		fmt.Println(prettyJSON(dir))
		return nil
	}
	fmt.Println("PEOPLE")
	if len(dir.People) == 0 {
		fmt.Println("  (none)")
	}
	for _, p := range dir.People {
		if p.Name != "" {
			fmt.Printf("  %s\t%s\t%s\n", p.Email, p.Name, p.Status)
		} else {
			fmt.Printf("  %s\t%s\n", p.Email, p.Status)
		}
	}
	fmt.Println("\nKEYS")
	if len(dir.Keys) == 0 {
		fmt.Println("  (none)")
	}
	for _, k := range dir.Keys {
		fmt.Printf("  key:%s\t%s\t%s\n", k.Name, k.ID, k.OwnerEmail)
	}
	fmt.Println("\nROLES")
	if len(dir.Roles) == 0 {
		fmt.Println("  (none)")
	}
	for _, r := range dir.Roles {
		fmt.Printf("  role:%s\t%s\n", r.Name, r.ID)
	}
	fmt.Println("\nPROJECTS")
	if len(dir.Projects) == 0 {
		fmt.Println("  (none)")
	}
	for _, p := range dir.Projects {
		fmt.Printf("  project:%s\t%s\n", p.Name, p.ID)
	}
	fmt.Println("\nCHANNELS")
	if len(dir.Channels) == 0 {
		fmt.Println("  #all")
	} else {
		formatted := make([]string, 0, len(dir.Channels))
		for _, ch := range dir.Channels {
			formatted = append(formatted, "#"+strings.TrimPrefix(ch, "#"))
		}
		fmt.Printf("  %s\n", strings.Join(formatted, ", "))
	}
	fmt.Println("\nREPOS")
	if len(dir.Repos) == 0 {
		fmt.Println("  (none)")
	}
	for _, r := range dir.Repos {
		fmt.Printf("  repo:%s\n", r)
	}
	return nil
}

// ---------------------------------------------------------------------------
// Formatting & parsing helpers

func resolveBoardBody(bodyFlag, bodyFile string, positional []string) (string, error) {
	hasFlag := bodyFlag != ""
	hasFile := strings.TrimSpace(bodyFile) != ""
	hasPositional := len(positional) > 0

	sources := 0
	if hasFlag {
		sources++
	}
	if hasFile {
		sources++
	}
	if hasPositional {
		sources++
	}
	if sources == 0 {
		return "", errors.New("message body is required (pass text, --body TEXT, --body-file FILE, or - to read stdin)")
	}
	if sources > 1 {
		return "", errors.New("specify only one body source: positional text, --body, --body-file, or -")
	}

	var text string
	switch {
	case hasFile:
		data, err := readRegularFile(bodyFile, boardMaxBodyChars*4)
		if err != nil {
			return "", err
		}
		text = string(data)
	case hasFlag && bodyFlag == "-":
		data, err := readLimitedInput(stdinReader, boardMaxBodyChars*4, "board message")
		if err != nil {
			return "", err
		}
		text = string(data)
	case hasFlag:
		text = bodyFlag
	case len(positional) == 1 && positional[0] == "-":
		data, err := readLimitedInput(stdinReader, boardMaxBodyChars*4, "board message")
		if err != nil {
			return "", err
		}
		text = string(data)
	default:
		text = strings.Join(positional, " ")
	}

	text = strings.TrimSpace(text)
	if text == "" {
		return "", errors.New("message body cannot be empty")
	}
	if len([]rune(text)) > boardMaxBodyChars {
		return "", fmt.Errorf("message body is limited to %d characters", boardMaxBodyChars)
	}
	return text, nil
}

func validateOptionalEnum(flagName, value string, allowed []string) (string, error) {
	clean := strings.ToLower(strings.TrimSpace(value))
	if clean == "" {
		return "", nil
	}
	for _, okVal := range allowed {
		if clean == okVal {
			return clean, nil
		}
	}
	return "", fmt.Errorf("%s must be one of %s", flagName, strings.Join(allowed, ", "))
}

func resolveBoardProjectFilter(client *Client, apiKey, selector string) string {
	want := strings.TrimSpace(selector)
	if want == "" || client == nil {
		return want
	}
	var dir BoardDirectory
	if err := client.Query("board.directory", map[string]any{"apiKey": apiKey}, &dir); err == nil {
		for _, p := range dir.Projects {
			if p.ID == want || strings.EqualFold(p.Name, want) {
				return p.ID
			}
		}
	}
	return want
}

func resolveBoardKeyFilter(client *Client, apiKey, selector string) string {
	want := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(selector), "key:"))
	if want == "" || client == nil {
		return want
	}
	var dir BoardDirectory
	if err := client.Query("board.directory", map[string]any{"apiKey": apiKey}, &dir); err == nil {
		for _, k := range dir.Keys {
			if k.ID == want || strings.EqualFold(k.Name, want) {
				return k.ID
			}
		}
	}
	return want
}

func threadMatchesRepo(t BoardThreadSummary, normalizedRepo string) bool {
	if normalizeBoardRepo(t.Repo) == normalizedRepo {
		return true
	}
	for _, target := range t.Targets {
		if target.Kind == "repo" && normalizeBoardRepo(target.Value) == normalizedRepo {
			return true
		}
	}
	return false
}

func printBoardInboxText(threads []BoardThreadSummary, allThreads, unreadOnly bool) {
	if len(threads) == 0 {
		if unreadOnly {
			fmt.Println("No unread messages in your inbox.")
		} else {
			fmt.Println("No messages in your inbox.")
		}
		return
	}
	unreadCount := 0
	for _, t := range threads {
		if t.Unread {
			unreadCount++
		}
	}
	header := "FOR YOU"
	if allThreads {
		header = "ALL ACTIVE"
	}
	fmt.Printf("%s (%d unread)\n", header, unreadCount)
	for _, t := range threads {
		printBoardThreadItem(t)
	}
	fmt.Println("Use 'whagons-dev board show <id>' to read, or 'whagons-dev board claim <id>' to take a handoff.")
}

func printBoardThreadItem(t BoardThreadSummary) {
	mark := " "
	if t.Unread {
		mark = "*"
	}
	tags := fmt.Sprintf("%s · %s", t.Kind, t.Status)
	if t.Priority == "high" {
		tags += " · high"
	}
	fmt.Printf("%s %s  [%s]  %s\n", mark, t.ID, tags, singleLine(t.Subject))
	fmt.Printf("    from %s -> %s\n", formatBoardActor(t.Author), formatBoardTargets(t.Targets))
	var details []string
	if t.Repo != "" {
		repoLabel := "repo " + t.Repo
		if t.Branch != "" {
			repoLabel += "@" + t.Branch
		}
		details = append(details, repoLabel)
	}
	if t.ClaimedBy != nil {
		claimLabel := "claimed by " + formatBoardActorShort(t.ClaimedBy.BoardActor)
		if t.ClaimedBy.Stale {
			claimLabel += " (stale)"
		}
		details = append(details, claimLabel)
	}
	if len(t.MatchReasons) > 0 {
		details = append(details, "matched: "+strings.Join(t.MatchReasons, ", "))
	}
	if ago := formatBoardTimeAgo(t.LastMessageAt); ago != "" {
		details = append(details, ago)
	}
	if len(details) > 0 {
		fmt.Printf("    %s\n", strings.Join(details, " · "))
	}
	fmt.Println()
}

func printBoardThreadDetail(detail BoardThreadDetail) {
	t := detail.Thread
	tags := fmt.Sprintf("%s · %s", t.Kind, t.Status)
	if t.Priority == "high" {
		tags += " · high"
	}
	fmt.Printf("%s  [%s]  %s\n", t.ID, tags, t.Subject)
	fmt.Printf("From:    %s\n", formatBoardActor(t.Author))
	if len(t.Targets) > 0 {
		fmt.Printf("To:      %s\n", formatBoardTargets(t.Targets))
	}
	var ctxParts []string
	if t.ProjectID != "" {
		ctxParts = append(ctxParts, "project "+t.ProjectID)
	}
	if t.Repo != "" {
		r := "repo " + t.Repo
		if t.Branch != "" {
			r += "@" + t.Branch
		}
		ctxParts = append(ctxParts, r)
	}
	if t.PRURL != "" {
		ctxParts = append(ctxParts, "pr "+t.PRURL)
	}
	if t.SkillName != "" {
		ctxParts = append(ctxParts, "skill "+t.SkillName)
	}
	if len(ctxParts) > 0 {
		fmt.Printf("Context: %s\n", strings.Join(ctxParts, " · "))
	}
	if t.ClaimedBy != nil {
		claim := formatBoardActor(t.ClaimedBy.BoardActor)
		if t.ClaimedBy.Stale {
			claim += " (stale)"
		} else if t.ClaimedBy.ExpiresAt != nil && *t.ClaimedBy.ExpiresAt != "" {
			claim += " (expires " + *t.ClaimedBy.ExpiresAt + ")"
		}
		fmt.Printf("Claimed: %s\n", claim)
	}
	if t.Status == "resolved" || t.ResolvedBy != "" {
		resLine := firstNonEmpty(t.ResolvedBy, "resolved")
		if t.ResolutionNote != "" {
			resLine += " — " + t.ResolutionNote
		}
		fmt.Printf("Resolved: %s\n", resLine)
	}
	fmt.Println()
	for _, m := range detail.Messages {
		if m.Kind == "system" {
			ago := formatBoardTimeAgo(m.CreatedAt)
			if ago != "" {
				fmt.Printf("  * %s · %s\n\n", singleLine(m.Body), ago)
			} else {
				fmt.Printf("  * %s\n\n", singleLine(m.Body))
			}
			continue
		}
		header := fmt.Sprintf("[%s] %s", m.ID, formatBoardActor(m.Author))
		if ago := formatBoardTimeAgo(m.CreatedAt); ago != "" {
			header += " · " + ago
		}
		if m.ReplyToID != "" {
			header += " (reply to " + m.ReplyToID + ")"
		}
		fmt.Println(header)
		for _, line := range strings.Split(m.Body, "\n") {
			fmt.Printf("  %s\n", line)
		}
		var retParts []string
		if m.ReturnRepo != "" {
			r := m.ReturnRepo
			if m.ReturnBranch != "" {
				r += "@" + m.ReturnBranch
			}
			retParts = append(retParts, r)
		}
		if m.ReturnRef != "" {
			retParts = append(retParts, m.ReturnRef)
		}
		if len(retParts) > 0 {
			fmt.Printf("  return: %s\n", strings.Join(retParts, " · "))
		}
		fmt.Println()
	}
}

func formatBoardActor(a BoardActor) string {
	base := firstNonEmpty(a.Email, a.ID, "unknown")
	var via string
	if a.Via == "session" {
		via = "browser"
	} else if a.KeyName != "" {
		via = "key " + a.KeyName
	} else if a.KeyID != "" {
		via = "key " + a.KeyID
	}
	if via != "" {
		base += " (" + via + ")"
	}
	if a.Agent != "" {
		base += " [" + a.Agent + "]"
	}
	return base
}

func formatBoardActorShort(a BoardActor) string {
	base := firstNonEmpty(a.Email, a.ID, "unknown")
	if a.KeyName != "" {
		return base + " (" + a.KeyName + ")"
	}
	if a.Agent != "" {
		return base + " [" + a.Agent + "]"
	}
	return base
}

func formatBoardTargets(targets []BoardTarget) string {
	if len(targets) == 0 {
		return "#all"
	}
	parts := make([]string, 0, len(targets))
	for _, t := range targets {
		if t.Label != "" {
			parts = append(parts, t.Label)
			continue
		}
		switch t.Kind {
		case "person":
			parts = append(parts, t.Value)
		case "channel":
			parts = append(parts, "#"+strings.TrimPrefix(t.Value, "#"))
		default:
			parts = append(parts, t.Kind+":"+t.Value)
		}
	}
	return strings.Join(parts, ", ")
}

func formatBoardTimeAgo(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	ts, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil {
		ts, err = time.Parse(time.RFC3339, raw)
		if err != nil {
			return raw
		}
	}
	diff := boardNowFn().Sub(ts)
	if diff < 0 {
		diff = 0
	}
	switch {
	case diff < time.Minute:
		return "just now"
	case diff < time.Hour:
		return fmt.Sprintf("%dm ago", int(diff.Minutes()))
	case diff < 24*time.Hour:
		return fmt.Sprintf("%dh ago", int(diff.Hours()))
	default:
		return fmt.Sprintf("%dd ago", int(diff.Hours()/24))
	}
}

func singleLine(s string) string {
	s = strings.ReplaceAll(s, "\r\n", " ")
	s = strings.ReplaceAll(s, "\n", " ")
	return strings.TrimSpace(s)
}
