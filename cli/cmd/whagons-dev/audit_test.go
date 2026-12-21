package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestAuditListCLI(t *testing.T) {
	const key = "skv_0123456789abcdef0123456789abcdef"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/agent.audit.list" || r.Header.Get("Authorization") != "Bearer "+key {
			t.Error("expected an authenticated audit list request")
		}
		var params map[string]any
		if err := json.NewDecoder(r.Body).Decode(&params); err != nil {
			t.Error(err)
		}
		want := map[string]any{
			"limit": float64(1), "before_id": float64(72), "outcome": "denied",
			"credential": "staging", "action": "credential.read",
		}
		if !reflect.DeepEqual(params, want) {
			t.Errorf("unexpected filters: %v", params)
		}
		event := map[string]any{
			"id": 70, "at": "2026-10-10T15:10:10Z", "actor_email": "owner@example.test",
			"via": "api_key", "api_key_id": "key_123", "key_name": "Laptop\t\x1b[2J\n" + key,
			"action": "credential.read", "target_type": "credential", "target_name": "staging",
			"client": "cli:exec:codex", "outcome": "denied",
			"ip": "unexpected ip", "detail": "unexpected detail", "user_agent": "unexpected user agent",
			"value": "unexpected value", "api_key_prefix": "unexpected prefix",
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"result": map[string]any{
			"events": []any{event}, "next_cursor": 70,
		}})
	}))
	defer server.Close()
	t.Setenv("WHAGONS_DEV_CONFIG", filepath.Join(t.TempDir(), "config.json"))
	t.Setenv("WHAGONS_DEV_API_URL", server.URL)
	t.Setenv("WHAGONS_DEV_API_KEY", key)
	args := []string{"audit", "list", "--credential", "staging", "--limit", "1", "--before-id", "72", "--action", "credential.read", "--outcome", "denied"}
	for _, useJSON := range []bool{false, true} {
		if useJSON {
			args = append(args, "--json")
		}
		out, err := captureStdout(t, func() error { return run(args) })
		if err != nil {
			t.Fatal(err)
		}
		for _, forbidden := range []string{"unexpected", key, "\x1b", "\\u001b", "\\n", "\\t"} {
			if strings.Contains(out, forbidden) {
				t.Fatalf("unsafe or extraneous metadata in output: %s", out)
			}
		}
		requireHelpText(t, out, "owner@example.test", "Laptop", "[redacted]", "cli:exec:codex", "credential.read", "staging", "denied")
		if useJSON {
			var page auditPage
			if err := json.Unmarshal([]byte(out), &page); err != nil || page.NextCursor == nil || *page.NextCursor != 70 || len(page.Events) != 1 || page.Events[0].ID != 70 {
				t.Fatalf("bad JSON page: %s", out)
			}
		} else {
			requireHelpText(t, out, "--before-id 70")
		}
	}
}

func TestAuditListRejectsInvalidFiltersBeforeQuery(t *testing.T) {
	for _, args := range [][]string{
		{"--limit", "0"}, {"--limit", "101"}, {"--before-id", "0"},
		{"--before-id", "9007199254740992"}, {"--outcome", "allowed"},
		{"--action", ""}, {"--credential", " "}, {"extra"},
	} {
		if err := runAudit(nil, "", "list", args); err == nil {
			t.Errorf("accepted %v", args)
		}
	}
}

func TestAuditDefaultsAndAccessDenied(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var params map[string]any
		if err := json.NewDecoder(r.Body).Decode(&params); err != nil || !reflect.DeepEqual(params, map[string]any{"limit": float64(25)}) {
			t.Errorf("unexpected default params: %v", params)
		}
		if r.Header.Get("Authorization") == "Bearer incomplete" {
			_, _ = w.Write([]byte(`{"result":{}}`))
			return
		}
		if r.Header.Get("Authorization") == "Bearer restricted" {
			http.Error(w, `{"error":"missing scope audit:read"}`, http.StatusForbidden)
			return
		}
		_, _ = w.Write([]byte(`{"result":{"events":[],"next_cursor":null}}`))
	}))
	defer server.Close()
	client, err := NewClient(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	out, err := captureStdout(t, func() error { return runAudit(client, "owner", "list", nil) })
	if err != nil || !strings.Contains(out, "No matching audit events") {
		t.Fatalf("empty response: %q, %v", out, err)
	}
	out, err = captureStdout(t, func() error { return runAudit(client, "incomplete", "list", nil) })
	if err == nil || out != "" {
		t.Fatalf("missing events must not be shown as an empty page: %q, %v", out, err)
	}
	out, err = captureStdout(t, func() error { return runAudit(client, "restricted", "list", nil) })
	if err == nil || !strings.Contains(err.Error(), "audit:read") || out != "" {
		t.Fatalf("access denied: %q, %v", out, err)
	}
}

func TestCredentialExecClientHints(t *testing.T) {
	for _, tc := range []struct{ codex, claude, want string }{
		{"", "", "cli:exec"}, {"thread-id", "", "cli:exec:codex"}, {"", "1", "cli:exec:claude"}, {"both", "1", "cli:exec"},
	} {
		t.Setenv("CODEX_THREAD_ID", tc.codex)
		t.Setenv("CLAUDECODE", tc.claude)
		t.Setenv("WHAGONS_DEV_AGENT", "private-label")
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var params map[string]any
			if err := json.NewDecoder(r.Body).Decode(&params); err != nil || r.URL.Path != "/api/agent.credentials.get" || !reflect.DeepEqual(params, map[string]any{"name": "staging", "client": tc.want}) {
				t.Errorf("unexpected credential request: %v", params)
			}
			http.Error(w, `{"error":"test denial"}`, http.StatusForbidden)
		}))
		client, err := NewClient(server.URL)
		if err != nil {
			t.Fatal(err)
		}
		err = runCredentials(client, "test", "exec", []string{"staging", "--", "unused-command", "private-arg"})
		server.Close()
		if err == nil || err.Error() != "test denial" {
			t.Fatalf("expected denial: %v", err)
		}
	}
}
