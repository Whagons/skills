package main

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

func intPtr(v int) *int       { return &v }
func strPtr(v string) *string { return &v }

func stubGitContext(t *testing.T, repo, branch string) {
	t.Helper()
	prev := detectGitContextFn
	detectGitContextFn = func() boardGitContext {
		return boardGitContext{Repo: repo, Branch: branch}
	}
	t.Cleanup(func() { detectGitContextFn = prev })
}

func stubBoardNow(t *testing.T, now time.Time) {
	t.Helper()
	prev := boardNowFn
	boardNowFn = func() time.Time { return now }
	t.Cleanup(func() { boardNowFn = prev })
}

type boardRecordedCall struct {
	Path string
	Auth string
	Body map[string]any
}

type mockBoardServer struct {
	mu      sync.Mutex
	calls   []boardRecordedCall
	handler func(path string, body map[string]any) (int, any, string)
}

func (m *mockBoardServer) serve(t *testing.T) *Client {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := strings.TrimPrefix(r.URL.Path, "/api/")
		body := map[string]any{}
		_ = json.NewDecoder(r.Body).Decode(&body)
		m.mu.Lock()
		m.calls = append(m.calls, boardRecordedCall{
			Path: path,
			Auth: r.Header.Get("Authorization"),
			Body: body,
		})
		fn := m.handler
		m.mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		status, result, errMsg := fn(path, body)
		if status == 0 {
			status = http.StatusOK
		}
		w.WriteHeader(status)
		if errMsg != "" {
			_ = json.NewEncoder(w).Encode(map[string]any{"error": errMsg})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"result": result})
	}))
	t.Cleanup(srv.Close)
	client, err := NewClient(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func (m *mockBoardServer) lastCall(t *testing.T, path string) boardRecordedCall {
	t.Helper()
	m.mu.Lock()
	defer m.mu.Unlock()
	for i := len(m.calls) - 1; i >= 0; i-- {
		if m.calls[i].Path == path {
			return m.calls[i]
		}
	}
	t.Fatalf("expected call to %s; got %+v", path, m.calls)
	return boardRecordedCall{}
}

func (m *mockBoardServer) countCalls(path string) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	n := 0
	for _, c := range m.calls {
		if c.Path == path {
			n++
		}
	}
	return n
}

func sampleBoardThread(id, subject string) BoardThreadSummary {
	return BoardThreadSummary{
		ID:        id,
		ProjectID: "proj_whagons",
		Subject:   subject,
		Kind:      "handoff",
		Status:    "open",
		Priority:  "high",
		Repo:      "whagons/whagons5_app",
		Branch:    "fix/sqim",
		Author: BoardActor{
			ID:      "usr_gabriel",
			Email:   "gabriel@whagons.com",
			Via:     "api_key",
			KeyID:   "key_arch3",
			KeyName: "Arch3",
			Agent:   "t3:coach",
		},
		Targets: []BoardTarget{
			{Kind: "person", Value: "matthias@whagons.com", Label: "matthias@whagons.com"},
		},
		MessageCount:       1,
		LastMessageID:      "msg_1",
		LastMessageAt:      "2026-12-18T18:00:00Z",
		LastMessageAuthor:  "gabriel@whagons.com",
		LastMessagePreview: "Please verify Xcode 16 signing.",
		Seq:                12,
		CreatedAt:          "2026-12-18T18:00:00Z",
		UpdatedAt:          "2026-12-18T18:00:00Z",
		Unread:             true,
		LastReadSeq:        0,
		MatchTier:          intPtr(1),
		MatchReasons:       []string{"direct:person", "context:repo"},
	}
}

func TestNormalizeBoardRepo(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"git@github.com:Whagons/Whagons5_app.git", "whagons/whagons5_app"},
		{"https://github.com/Whagons/Whagons5.git", "whagons/whagons5"},
		{"https://github.com/Whagons/Whagons5/", "whagons/whagons5"},
		{"http://gitlab.example.com/group/sub/MyRepo.git", "sub/myrepo"},
		{"ssh://git@github.com:22/Whagons/Skills.git", "whagons/skills"},
		{"git://github.com/Whagons/Skills.git", "whagons/skills"},
		{"https://user@github.com/Whagons/Skills.git", "whagons/skills"},
		{"Whagons/Whagons5", "whagons/whagons5"},
		{"  whagons/whagons5.git  ", "whagons/whagons5"},
		{"", ""},
		{"   ", ""},
	}
	for _, tc := range cases {
		if got := normalizeBoardRepo(tc.in); got != tc.want {
			t.Errorf("normalizeBoardRepo(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestBoardInboxAndListHumanAndJSON(t *testing.T) {
	stubGitContext(t, "whagons/whagons5_app", "fix/sqim")
	stubBoardNow(t, time.Date(2026, 12, 18, 18, 6, 0, 0, time.UTC))

	thread := sampleBoardThread("thr_9f2a1c40", "Fix iOS Sqim signing on Xcode 16")
	mock := &mockBoardServer{
		handler: func(path string, body map[string]any) (int, any, string) {
			switch path {
			case "board.directory":
				return 200, BoardDirectory{
					Keys:     []BoardDirectoryKey{{ID: "key_arch3", Name: "Arch3", OwnerEmail: "gabriel@whagons.com"}},
					Projects: []BoardDirectoryItem{{ID: "proj_whagons", Name: "Whagons"}},
				}, ""
			case "board.list":
				return 200, BoardListResult{Seq: 12, Threads: []BoardThreadSummary{thread}, HasMore: true}, ""
			default:
				return 404, nil, "unknown function: " + path
			}
		},
	}
	client := mock.serve(t)
	cfg := Config{BoardChannels: []string{"all", "ios"}}

	// Inbox human output
	out, err := captureStdout(t, func() error {
		return runBoard(client, "skv_test", cfg, "inbox", []string{"--unread"})
	})
	if err != nil {
		t.Fatal(err)
	}
	requireHelpText(t, out,
		"FOR YOU (1 unread)",
		"* thr_9f2a1c40  [handoff · open · high]  Fix iOS Sqim signing on Xcode 16",
		"from gabriel@whagons.com (key Arch3) [t3:coach] -> matthias@whagons.com",
		"repo whagons/whagons5_app@fix/sqim · matched: direct:person, context:repo · 6m ago",
	)
	call := mock.lastCall(t, "board.list")
	if call.Auth != "Bearer skv_test" {
		t.Fatalf("auth = %q", call.Auth)
	}
	if call.Body["view"] != "for_me" || call.Body["unread_only"] != true {
		t.Fatalf("unexpected inbox body: %+v", call.Body)
	}
	ctxMap, _ := call.Body["context"].(map[string]any)
	if ctxMap["repo"] != "whagons/whagons5_app" || ctxMap["branch"] != "fix/sqim" {
		t.Fatalf("unexpected context: %+v", ctxMap)
	}

	// Inbox --json --no-git --all
	out, err = captureStdout(t, func() error {
		return runBoard(client, "skv_test", cfg, "inbox", []string{"--all", "--no-git", "--json"})
	})
	if err != nil {
		t.Fatal(err)
	}
	var listRes BoardListResult
	if err := json.Unmarshal([]byte(out), &listRes); err != nil {
		t.Fatalf("invalid json: %v\n%s", err, out)
	}
	if len(listRes.Threads) != 1 || listRes.Threads[0].ID != "thr_9f2a1c40" {
		t.Fatalf("unexpected listRes: %+v", listRes)
	}
	call = mock.lastCall(t, "board.list")
	if call.Body["view"] != "all" {
		t.Fatalf("expected view=all, got %+v", call.Body)
	}
	ctxMap, _ = call.Body["context"].(map[string]any)
	if _, hasRepo := ctxMap["repo"]; hasRepo {
		t.Fatalf("--no-git should omit detected repo: %+v", ctxMap)
	}

	// Board list resolves --project and --key names via directory
	out, err = captureStdout(t, func() error {
		return runBoard(client, "skv_test", cfg, "list", []string{
			"--view", "unclaimed",
			"--status", "open",
			"--kind", "handoff",
			"--person", "matthias@whagons.com",
			"--key", "Arch3",
			"--repo", "git@github.com:Whagons/Whagons5_app.git",
			"--project", "Whagons",
			"--channel", "#ios",
			"--q", "signing",
			"--limit", "25",
		})
	})
	if err != nil {
		t.Fatal(err)
	}
	requireHelpText(t, out, "UNCLAIMED (1)", "thr_9f2a1c40", "More threads available")
	call = mock.lastCall(t, "board.list")
	if call.Body["key_id"] != "key_arch3" || call.Body["project_id"] != "proj_whagons" ||
		call.Body["repo"] != "whagons/whagons5_app" || call.Body["channel"] != "ios" ||
		call.Body["q"] != "signing" || call.Body["limit"] != float64(25) {
		t.Fatalf("unexpected list args: %+v", call.Body)
	}

	// Board list --json
	out, err = captureStdout(t, func() error {
		return runBoard(client, "skv_test", cfg, "list", []string{"--json"})
	})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, `"thr_9f2a1c40"`) {
		t.Fatalf("expected thread id in json:\n%s", out)
	}
}

func TestBoardShowReadOnlyAndMarkRead(t *testing.T) {
	stubGitContext(t, "whagons/skills", "main")
	stubBoardNow(t, time.Date(2026, 12, 18, 18, 10, 0, 0, time.UTC))

	thread := sampleBoardThread("thr_9f2a1c40", "Fix iOS Sqim signing")
	detail := BoardThreadDetail{
		Thread: thread,
		Messages: []BoardMessage{
			{
				ID:           "msg_1",
				ThreadID:     "thr_9f2a1c40",
				Kind:         "message",
				Body:         "Line one\nLine two",
				Author:       thread.Author,
				ReturnRepo:   "whagons/skills",
				ReturnBranch: "main",
				ReturnRef:    "t3:42",
				Seq:          10,
				CreatedAt:    "2026-12-18T18:00:00Z",
			},
			{
				ID:        "msg_2",
				ThreadID:  "thr_9f2a1c40",
				Kind:      "system",
				Body:      "Claimed by matthias@whagons.com",
				Seq:       12,
				CreatedAt: "2026-12-18T18:05:00Z",
			},
		},
	}

	mock := &mockBoardServer{
		handler: func(path string, body map[string]any) (int, any, string) {
			switch path {
			case "board.get":
				return 200, detail, ""
			case "board.markRead":
				return 200, BoardMarkReadResult{Updated: 1, UnreadForMe: 0}, ""
			default:
				return 404, nil, "unknown function: " + path
			}
		},
	}
	client := mock.serve(t)

	// Default show is read-only (does not call board.markRead)
	out, err := captureStdout(t, func() error {
		return runBoard(client, "skv_test", Config{}, "show", []string{"thr_9f2a1c40"})
	})
	if err != nil {
		t.Fatal(err)
	}
	requireHelpText(t, out, "thr_9f2a1c40", "Line one", "Line two", "* Claimed by matthias@whagons.com", "return: whagons/skills@main · t3:42")
	if mock.countCalls("board.markRead") != 0 {
		t.Fatalf("board show without --mark-read should not call markRead")
	}

	// Show with --mark-read --json
	out, err = captureStdout(t, func() error {
		return runBoard(client, "skv_test", Config{}, "show", []string{"thr_9f2a1c40", "--mark-read", "--json"})
	})
	if err != nil {
		t.Fatal(err)
	}
	if mock.countCalls("board.markRead") != 1 {
		t.Fatalf("expected board.markRead to be called once")
	}
	mrCall := mock.lastCall(t, "board.markRead")
	if mrCall.Body["thread_id"] != "thr_9f2a1c40" || mrCall.Body["up_to_seq"] != float64(12) {
		t.Fatalf("unexpected markRead call: %+v", mrCall.Body)
	}
	var parsed BoardThreadDetail
	if err := json.Unmarshal([]byte(out), &parsed); err != nil {
		t.Fatal(err)
	}
	if parsed.Thread.Unread {
		t.Fatalf("expected thread.unread=false after --mark-read")
	}
}

func TestBoardPostWithBodyFileStdinAndFlags(t *testing.T) {
	stubGitContext(t, "whagons/whagons5", "feat/board")

	mock := &mockBoardServer{
		handler: func(path string, body map[string]any) (int, any, string) {
			if path != "board.create" {
				return 404, nil, "unexpected " + path
			}
			th := sampleBoardThread("thr_new1", body["subject"].(string))
			th.Kind = body["kind"].(string)
			th.Priority = body["priority"].(string)
			return 200, BoardMessageResult{
				Thread:  th,
				Message: BoardMessage{ID: "msg_new1", ThreadID: th.ID, Body: body["body"].(string)},
			}, ""
		},
	}
	client := mock.serve(t)
	cfg := Config{DefaultAgent: "cfg-agent"}

	// 1. --to + --body + auto git + DefaultAgent
	out, err := captureStdout(t, func() error {
		return runBoard(client, "skv_test", cfg, "post", []string{
			"Fix build",
			"--to", "matthias@whagons.com,key:Arch3",
			"--kind", "request",
			"--priority", "high",
			"--project", "Whagons",
			"--pr", "https://github.com/whagons/whagons5/pull/88",
			"--skill", "whagons-sqim",
			"--return-ref", "session-9",
			"--body", "Please run fastlane.",
		})
	})
	if err != nil {
		t.Fatal(err)
	}
	requireHelpText(t, out, "Posted thr_new1 [request · high] Fix build", "to: matthias@whagons.com")
	call := mock.lastCall(t, "board.create")
	if call.Body["repo"] != "whagons/whagons5" || call.Body["branch"] != "feat/board" ||
		call.Body["agent"] != "cfg-agent" || call.Body["pr_url"] != "https://github.com/whagons/whagons5/pull/88" ||
		call.Body["skill"] != "whagons-sqim" || call.Body["return_ref"] != "session-9" {
		t.Fatalf("unexpected board.create body: %+v", call.Body)
	}
	toSlice, _ := call.Body["to"].([]any)
	if len(toSlice) != 2 || toSlice[0] != "matthias@whagons.com" || toSlice[1] != "key:Arch3" {
		t.Fatalf("unexpected to targets: %+v", call.Body["to"])
	}

	// 2. stdin "-" + WHAGONS_DEV_AGENT override + --json
	t.Setenv("WHAGONS_DEV_AGENT", "env-agent")
	prevStdin := stdinReader
	t.Cleanup(func() { stdinReader = prevStdin })
	stdinReader = strings.NewReader("Body from stdin\nsecond line\n")
	out, err = captureStdout(t, func() error {
		return runBoard(client, "skv_test", cfg, "post", []string{"Stdin post", "-", "--no-git", "--json"})
	})
	if err != nil {
		t.Fatal(err)
	}
	call = mock.lastCall(t, "board.create")
	if call.Body["body"] != "Body from stdin\nsecond line" || call.Body["agent"] != "env-agent" {
		t.Fatalf("unexpected stdin post body: %+v", call.Body)
	}
	if _, hasRepo := call.Body["repo"]; hasRepo {
		t.Fatalf("--no-git should not attach repo: %+v", call.Body)
	}
	var created BoardMessageResult
	if err := json.Unmarshal([]byte(out), &created); err != nil {
		t.Fatal(err)
	}
	if created.Message.ID != "msg_new1" {
		t.Fatalf("unexpected json result: %+v", created)
	}

	// 3. --body-file + --agent flag beats env
	bodyPath := filepath.Join(t.TempDir(), "body.md")
	if err := os.WriteFile(bodyPath, []byte("From file content\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err = captureStdout(t, func() error {
		return runBoard(client, "skv_test", cfg, "post", []string{"File post", "--body-file", bodyPath, "--agent", "flag-agent"})
	})
	if err != nil {
		t.Fatal(err)
	}
	call = mock.lastCall(t, "board.create")
	if call.Body["body"] != "From file content" || call.Body["agent"] != "flag-agent" {
		t.Fatalf("unexpected file post body: %+v", call.Body)
	}
}

func TestBoardReplyClaimLifecycleAndAck(t *testing.T) {
	stubGitContext(t, "whagons/whagons5", "fix/signing")
	expires := "2026-12-18T22:00:00Z"

	mock := &mockBoardServer{
		handler: func(path string, body map[string]any) (int, any, string) {
			th := sampleBoardThread("thr_1234", "Fix signing")
			switch path {
			case "board.reply":
				if body["resolve"] == true {
					th.Status = "resolved"
				}
				return 200, BoardMessageResult{
					Thread:  th,
					Message: BoardMessage{ID: "msg_r1", ThreadID: th.ID, Body: body["body"].(string)},
				}, ""
			case "board.updateStatus":
				action := body["action"].(string)
				switch action {
				case "claim":
					th.Status = "claimed"
					th.ClaimedBy = &BoardClaim{BoardActor: th.Author, At: "2026-12-18T18:00:00Z", ExpiresAt: &expires}
				case "release", "reopen":
					th.Status = "open"
				case "resolve":
					th.Status = "resolved"
				case "archive":
					th.Status = "archived"
				}
				return 200, BoardStatusResult{Thread: th, SystemMessage: BoardMessage{ID: "msg_sys", Kind: "system"}}, ""
			case "board.markRead":
				return 200, BoardMarkReadResult{Updated: 2, UnreadForMe: 1}, ""
			default:
				return 404, nil, "unexpected " + path
			}
		},
	}
	client := mock.serve(t)

	// Reply with --resolve, --note, --reply-to, --to, --return-ref
	out, err := captureStdout(t, func() error {
		return runBoard(client, "skv_test", Config{DefaultAgent: "codex"}, "reply", []string{
			"thr_1234",
			"--reply-to", "msg_1",
			"--to", "gabriel@whagons.com",
			"--return-ref", "pr#88",
			"--resolve",
			"--note", "Merged PR #88",
			"Fixed", "signing", "in", "PR", "#88",
		})
	})
	if err != nil {
		t.Fatal(err)
	}
	requireHelpText(t, out, "Replied to thr_1234 (msg_r1) and resolved.")
	rCall := mock.lastCall(t, "board.reply")
	if rCall.Body["thread_id"] != "thr_1234" || rCall.Body["reply_to_id"] != "msg_1" ||
		rCall.Body["body"] != "Fixed signing in PR #88" || rCall.Body["resolve"] != true ||
		rCall.Body["resolution_note"] != "Merged PR #88" || rCall.Body["return_repo"] != "whagons/whagons5" ||
		rCall.Body["return_branch"] != "fix/signing" || rCall.Body["return_ref"] != "pr#88" ||
		rCall.Body["agent"] != "codex" {
		t.Fatalf("unexpected reply payload: %+v", rCall.Body)
	}

	// Claim with --ttl --force --agent
	out, err = captureStdout(t, func() error {
		return runBoard(client, "skv_test", Config{}, "claim", []string{"thr_1234", "--agent", "claude", "--ttl", "2h", "--force"})
	})
	if err != nil {
		t.Fatal(err)
	}
	requireHelpText(t, out, "Claimed thr_1234 — Fix signing", "expires 2026-12-18T22:00:00Z")
	cCall := mock.lastCall(t, "board.updateStatus")
	if cCall.Body["action"] != "claim" || cCall.Body["claim_ttl_minutes"] != float64(120) || cCall.Body["force"] != true || cCall.Body["agent"] != "claude" {
		t.Fatalf("unexpected claim payload: %+v", cCall.Body)
	}

	// Release, Resolve, Reopen, Archive (mixing human and --json)
	for _, tc := range []struct {
		cmd  string
		args []string
		want string
	}{
		{"release", []string{"thr_1234", "--note", "handing back"}, "Released thr_1234"},
		{"resolve", []string{"thr_1234", "--note", "done"}, "Resolved thr_1234"},
		{"reopen", []string{"thr_1234", "--note", "reproduced"}, "Reopened thr_1234"},
		{"archive", []string{"thr_1234"}, "Archived thr_1234"},
		{"archive", []string{"thr_1234", "--json"}, `"status": "archived"`},
	} {
		out, err = captureStdout(t, func() error {
			return runBoard(client, "skv_test", Config{}, tc.cmd, tc.args)
		})
		if err != nil {
			t.Fatalf("%s failed: %v", tc.cmd, err)
		}
		requireHelpText(t, out, tc.want)
	}

	// Ack multiple IDs
	out, err = captureStdout(t, func() error {
		return runBoard(client, "skv_test", Config{}, "ack", []string{"thr_1", "thr_2"})
	})
	if err != nil {
		t.Fatal(err)
	}
	requireHelpText(t, out, "Marked 2 thread(s) read (1 unread remaining).")
	aCall := mock.lastCall(t, "board.markRead")
	ids, _ := aCall.Body["thread_ids"].([]any)
	if len(ids) != 2 || ids[0] != "thr_1" || ids[1] != "thr_2" {
		t.Fatalf("unexpected ack payload: %+v", aCall.Body)
	}

	// Ack --all-for-me --json
	out, err = captureStdout(t, func() error {
		return runBoard(client, "skv_test", Config{}, "ack", []string{"--all-for-me", "--json"})
	})
	if err != nil {
		t.Fatal(err)
	}
	requireHelpText(t, out, `"updated": 2`, `"unread_for_me": 1`)
	aCall = mock.lastCall(t, "board.markRead")
	if aCall.Body["all_for_me"] != true {
		t.Fatalf("expected all_for_me=true: %+v", aCall.Body)
	}
}

func TestBoardWhoamiAndDirectory(t *testing.T) {
	mock := &mockBoardServer{
		handler: func(path string, body map[string]any) (int, any, string) {
			switch path {
			case "board.whoami":
				return 200, BoardWhoami{
					ActorID:        "usr_1",
					Email:          "gabriel@whagons.com",
					Name:           "Gabriel",
					Via:            "api_key",
					APIKeyID:       "key_arch3",
					APIKeyName:     "Arch3",
					IsOwner:        true,
					RoleID:         "full",
					RoleName:       "Full access",
					Scopes:         []string{"skills:read", "board:read", "board:write"},
					WorkspaceID:    "ws_1",
					WorkspaceEmail: "gabriel@whagons.com",
				}, ""
			case "board.directory":
				return 200, BoardDirectory{
					People:   []BoardDirectoryPerson{{Email: "matthias@whagons.com", Name: "Matthias", Status: "active"}},
					Keys:     []BoardDirectoryKey{{ID: "key_arch3", Name: "Arch3", OwnerEmail: "gabriel@whagons.com"}},
					Roles:    []BoardDirectoryItem{{ID: "role_ios", Name: "iOS"}},
					Projects: []BoardDirectoryItem{{ID: "proj_whagons", Name: "Whagons"}},
					Channels: []string{"all", "ios"},
					Repos:    []string{"whagons/whagons5"},
				}, ""
			default:
				return 404, nil, "unexpected " + path
			}
		},
	}
	client := mock.serve(t)

	out, err := captureStdout(t, func() error {
		return runBoard(client, "skv_test", Config{DefaultAgent: "claude"}, "whoami", nil)
	})
	if err != nil {
		t.Fatal(err)
	}
	requireHelpText(t, out, "gabriel@whagons.com (Gabriel)", "api_key (Arch3 · key_arch3)", "Full access (full) [owner]", "Agent:     claude")

	out, err = captureStdout(t, func() error {
		return runBoard(client, "skv_test", Config{}, "whoami", []string{"--json"})
	})
	if err != nil {
		t.Fatal(err)
	}
	requireHelpText(t, out, `"api_key_name": "Arch3"`)

	out, err = captureStdout(t, func() error {
		return runBoard(client, "skv_test", Config{}, "directory", nil)
	})
	if err != nil {
		t.Fatal(err)
	}
	requireHelpText(t, out, "matthias@whagons.com", "key:Arch3", "role:iOS", "project:Whagons", "#all, #ios", "repo:whagons/whagons5")

	out, err = captureStdout(t, func() error {
		return runBoard(client, "skv_test", Config{}, "directory", []string{"--json"})
	})
	if err != nil {
		t.Fatal(err)
	}
	requireHelpText(t, out, `"owner_email": "gabriel@whagons.com"`)
}

func TestBoardInboxCachedAndHookOffline(t *testing.T) {
	isolateHome(t)
	// Ensure NO API key or vault URL is configured — local commands must never auth or hit network.
	t.Setenv("WHAGONS_DEV_API_KEY", "")
	t.Setenv("WHAGONS_DEV_API_URL", "http://127.0.0.1:1")
	stubGitContext(t, "whagons/whagons5", "main")

	// 1. Missing cache: hook is silent (exit 0, empty output)
	out, err := captureStdout(t, func() error {
		return run([]string{"board", "hook"})
	})
	if err != nil || out != "" {
		t.Fatalf("empty hook: err=%v out=%q", err, out)
	}

	// 2. Cache with only a Tier-3 broadcast thread (not matching local repo): hook stays silent
	tier3 := sampleBoardThread("thr_fyi", "Team FYI")
	tier3.Kind = "fyi"
	tier3.Priority = "normal"
	tier3.Repo = "whagons/other"
	tier3.Branch = "main"
	tier3.MatchTier = intPtr(3)
	tier3.MatchReasons = []string{"broadcast:channel"}
	if err := writeBoardInboxCache(BoardInboxState{
		Seq:         5,
		SyncedAt:    "2026-12-18T18:00:00Z",
		UnreadForMe: 1,
		Threads:     []BoardThreadSummary{tier3},
	}); err != nil {
		t.Fatal(err)
	}
	out, err = captureStdout(t, func() error {
		return run([]string{"msg", "hook"})
	})
	if err != nil || out != "" {
		t.Fatalf("tier-3-only hook should be silent: err=%v out=%q", err, out)
	}

	// 3. Thread whose repo matches local git repo gets promoted to Tier 2 locally!
	repoThread := sampleBoardThread("thr_repo", "Need help on whagons5")
	repoThread.Repo = "whagons/whagons5"
	repoThread.Branch = "main"
	repoThread.MatchTier = intPtr(3)
	repoThread.MatchReasons = []string{"broadcast:channel"}
	if err := writeBoardInboxCache(BoardInboxState{
		Seq:         6,
		SyncedAt:    "2026-12-18T18:01:00Z",
		UnreadForMe: 2,
		Threads:     []BoardThreadSummary{tier3, repoThread},
	}); err != nil {
		t.Fatal(err)
	}
	out, err = captureStdout(t, func() error {
		return run([]string{"board", "hook"})
	})
	if err != nil {
		t.Fatal(err)
	}
	requireHelpText(t, out, "[whagons-dev board] 1 unread message for you:", "thr_repo", "context:branch", "context:repo", "Run: whagons-dev board inbox")

	// 4. Hook --format json
	out, err = captureStdout(t, func() error {
		return run([]string{"board", "hook", "--format", "json"})
	})
	if err != nil {
		t.Fatal(err)
	}
	var hookJSON BoardHookOutput
	if err := json.Unmarshal([]byte(out), &hookJSON); err != nil {
		t.Fatal(err)
	}
	if hookJSON.UnreadCount != 1 || len(hookJSON.Threads) != 1 || hookJSON.Threads[0].ID != "thr_repo" {
		t.Fatalf("unexpected hook json: %+v", hookJSON)
	}

	// 5. `msg inbox --cached --json` runs offline via top-level `run`
	out, err = captureStdout(t, func() error {
		return run([]string{"msg", "inbox", "--cached", "--unread", "--json"})
	})
	if err != nil {
		t.Fatal(err)
	}
	var cachedList BoardListResult
	if err := json.Unmarshal([]byte(out), &cachedList); err != nil {
		t.Fatal(err)
	}
	if len(cachedList.Threads) != 2 || cachedList.Threads[0].ID != "thr_repo" {
		t.Fatalf("expected repoThread ranked first in cached inbox: %+v", cachedList.Threads)
	}
}

func TestBoardWatchThreadForMeAndTimeout(t *testing.T) {
	stubGitContext(t, "", "")

	// 1. --thread --once --json sees a new reply on the second poll
	var mu sync.Mutex
	pollCount := 0
	mock := &mockBoardServer{
		handler: func(path string, body map[string]any) (int, any, string) {
			mu.Lock()
			defer mu.Unlock()
			switch path {
			case "board.get":
				th := sampleBoardThread("thr_watch", "Waiting for Matthias")
				msgs := []BoardMessage{{ID: "msg_1", ThreadID: th.ID, Kind: "message", Body: "initial", Seq: 10}}
				if pollCount >= 2 {
					th.Seq = 15
					th.Status = "resolved"
					msgs = append(msgs, BoardMessage{ID: "msg_2", ThreadID: th.ID, Kind: "message", Body: "done!", Seq: 15})
				} else {
					th.Seq = 10
				}
				return 200, BoardThreadDetail{Thread: th, Messages: msgs}, ""
			case "board.poll":
				pollCount++
				if pollCount >= 2 {
					return 200, BoardPollResult{Seq: 15, Changed: true}, ""
				}
				return 200, BoardPollResult{Seq: 10, Changed: false}, ""
			default:
				return 404, nil, "unexpected " + path
			}
		},
	}
	client := mock.serve(t)

	out, err := captureStdout(t, func() error {
		return runBoard(client, "skv_test", Config{}, "watch", []string{
			"--thread", "thr_watch", "--once", "--interval", "5ms", "--timeout", "2s", "--json",
		})
	})
	if err != nil {
		t.Fatal(err)
	}
	var ev BoardWatchThreadEvent
	if err := json.Unmarshal([]byte(out), &ev); err != nil {
		t.Fatalf("invalid json: %v\n%s", err, out)
	}
	if ev.Message == nil || ev.Message.ID != "msg_2" || ev.Thread.Status != "resolved" {
		t.Fatalf("unexpected watch thread event: %+v", ev)
	}

	// 2. --for-me --once --json emits NDJSON matching --kind
	handoff := sampleBoardThread("thr_h1", "Handoff task")
	handoff.Kind = "handoff"
	question := sampleBoardThread("thr_q1", "Question task")
	question.Kind = "question"
	forMeMock := &mockBoardServer{
		handler: func(path string, body map[string]any) (int, any, string) {
			return 200, BoardPollResult{
				Seq:         20,
				Changed:     true,
				UnreadForMe: 2,
				Threads:     []BoardThreadSummary{question, handoff},
			}, ""
		},
	}
	forMeClient := forMeMock.serve(t)
	out, err = captureStdout(t, func() error {
		return runBoard(forMeClient, "skv_test", Config{}, "watch", []string{
			"--for-me", "--kind", "handoff", "--once", "--interval", "5ms", "--timeout", "1s", "--json",
		})
	})
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(out), "\n")
	if len(lines) != 1 {
		t.Fatalf("expected 1 NDJSON line, got %d:\n%s", len(lines), out)
	}
	var streamed BoardThreadSummary
	if err := json.Unmarshal([]byte(lines[0]), &streamed); err != nil {
		t.Fatal(err)
	}
	if streamed.ID != "thr_h1" {
		t.Fatalf("expected thr_h1, got %+v", streamed)
	}

	// 3. Timeout exits with errBoardWatchTimeout and exit code 124
	idleMock := &mockBoardServer{
		handler: func(path string, body map[string]any) (int, any, string) {
			return 200, BoardPollResult{Seq: 1, Changed: false, Threads: []BoardThreadSummary{}}, ""
		},
	}
	idleClient := idleMock.serve(t)
	err = runBoard(idleClient, "skv_test", Config{}, "watch", []string{
		"--for-me", "--interval", "5ms", "--timeout", "25ms", "--json",
	})
	if !errors.Is(err, errBoardWatchTimeout) {
		t.Fatalf("expected errBoardWatchTimeout, got %v", err)
	}
	var exitErr *exitCodeError
	if !errors.As(err, &exitErr) || exitErr.code != 124 {
		t.Fatalf("expected exit code 124, got %v", err)
	}
}

func TestSyncBoardInboxWritesCacheAndBacksOffGracefully(t *testing.T) {
	isolateHome(t)
	resetBoardPollBackoff()
	t.Cleanup(resetBoardPollBackoff)

	// 1. Writes state.json and summary.txt with 0600 permissions, then skips unchanged poll
	thread := sampleBoardThread("thr_sync1", "Deploy worker")
	pollStep := 0
	mock := &mockBoardServer{
		handler: func(path string, body map[string]any) (int, any, string) {
			switch path {
			case "board.whoami":
				return 200, BoardWhoami{ActorID: "usr_1", Email: "gabriel@whagons.com", APIKeyID: "key_arch3"}, ""
			case "board.poll":
				pollStep++
				if pollStep == 1 {
					return 200, BoardPollResult{
						Seq:               7,
						Changed:           true,
						UnreadForMe:       1,
						OpenHandoffsForMe: 1,
						Threads:           []BoardThreadSummary{thread},
					}, ""
				}
				return 200, BoardPollResult{Seq: 7, Changed: false, UnreadForMe: 1, Threads: []BoardThreadSummary{}}, ""
			default:
				return 404, nil, "unknown function: " + path
			}
		},
	}
	client := mock.serve(t)
	if err := syncBoardInbox(client, "skv_test", Config{}); err != nil {
		t.Fatal(err)
	}
	state, err := readBoardInboxState()
	if err != nil {
		t.Fatal(err)
	}
	if state.Seq != 7 || state.UnreadForMe != 1 || len(state.Threads) != 1 || state.Whoami == nil || state.Whoami.APIKeyID != "key_arch3" {
		t.Fatalf("unexpected cached state: %+v", state)
	}
	summaryBytes, err := os.ReadFile(boardSummaryPath())
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(summaryBytes), "thr_sync1") || len(summaryBytes) > boardSummaryMaxBytes {
		t.Fatalf("unexpected summary.txt: %q", string(summaryBytes))
	}
	if runtime.GOOS != "windows" {
		for _, p := range []string{boardStatePath(), boardSummaryPath()} {
			info, err := os.Stat(p)
			if err != nil {
				t.Fatal(err)
			}
			if perm := info.Mode().Perm(); perm != 0o600 {
				t.Fatalf("%s perm = %o, want 600", p, perm)
			}
		}
	}

	// Second call passes since_seq=7 and gets changed=false without wiping cached threads
	if err := syncBoardInbox(client, "skv_test", Config{}); err != nil {
		t.Fatal(err)
	}
	lastPoll := mock.lastCall(t, "board.poll")
	if lastPoll.Body["since_seq"] != float64(7) {
		t.Fatalf("expected since_seq=7, got %+v", lastPoll.Body)
	}
	stateAfter, err := readBoardInboxState()
	if err != nil || len(stateAfter.Threads) != 1 {
		t.Fatalf("unchanged poll should preserve cached threads: %+v, err=%v", stateAfter, err)
	}

	// 2. Backoff on unknown function (no error returned, second call skipped during backoff)
	resetBoardPollBackoff()
	unknownMock := &mockBoardServer{
		handler: func(path string, body map[string]any) (int, any, string) {
			return 404, nil, "unknown function: " + path
		},
	}
	unknownClient := unknownMock.serve(t)
	if err := syncBoardInbox(unknownClient, "skv_test", Config{}); err != nil {
		t.Fatalf("unknown function should back off silently, got %v", err)
	}
	if err := syncBoardInbox(unknownClient, "skv_test", Config{}); err != nil {
		t.Fatalf("during backoff should return nil, got %v", err)
	}
	if got := unknownMock.countCalls("board.poll"); got != 1 {
		t.Fatalf("expected 1 board.poll call before backoff, got %d", got)
	}

	// 3. Backoff on 403 / missing board:read
	resetBoardPollBackoff()
	forbiddenMock := &mockBoardServer{
		handler: func(path string, body map[string]any) (int, any, string) {
			return 403, nil, "API key lacks scope board:read"
		},
	}
	forbiddenClient := forbiddenMock.serve(t)
	if err := syncBoardInbox(forbiddenClient, "skv_test", Config{}); err != nil {
		t.Fatalf("403 should back off silently, got %v", err)
	}
	if err := syncBoardInbox(forbiddenClient, "skv_test", Config{}); err != nil {
		t.Fatalf("during 403 backoff should return nil, got %v", err)
	}
	if got := forbiddenMock.countCalls("board.poll"); got != 1 {
		t.Fatalf("expected 1 board.poll call before 403 backoff, got %d", got)
	}

	// 4. BoardPollDisabled skips polling entirely
	resetBoardPollBackoff()
	if err := syncBoardInbox(forbiddenClient, "skv_test", Config{BoardPollDisabled: true}); err != nil {
		t.Fatal(err)
	}
	if got := forbiddenMock.countCalls("board.poll"); got != 1 {
		t.Fatalf("BoardPollDisabled should not call board.poll")
	}
}
