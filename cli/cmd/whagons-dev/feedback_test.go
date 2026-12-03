package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// recordingVault answers the feedback and project functions and records
// every call so tests can check what the CLI sent.
type recordingVault struct {
	calls   []map[string]any
	paths   []string
	results map[string]any
}

func (v *recordingVault) serve(t *testing.T) *Client {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := strings.TrimPrefix(r.URL.Path, "/api/")
		args := map[string]any{}
		_ = json.NewDecoder(r.Body).Decode(&args)
		args["authorization"] = r.Header.Get("Authorization")
		v.paths = append(v.paths, path)
		v.calls = append(v.calls, args)
		w.Header().Set("Content-Type", "application/json")
		result, ok := v.results[path]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": "unknown function: " + path})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"result": result})
	}))
	t.Cleanup(server.Close)
	client, err := NewClient(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func (v *recordingVault) last(t *testing.T, path string) map[string]any {
	t.Helper()
	for index := len(v.paths) - 1; index >= 0; index-- {
		if v.paths[index] == path {
			return v.calls[index]
		}
	}
	t.Fatalf("%s was not called; calls: %v", path, v.paths)
	return nil
}

func TestSkillsReportSendsKindAndTextWithTheKey(t *testing.T) {
	vault := &recordingVault{results: map[string]any{
		"feedback.report": map[string]any{"id": "fb_1", "skill_name": "deploy", "kind": "outdated"},
	}}
	client := vault.serve(t)
	output, err := captureStdout(t, func() error {
		return runSkills(client, "read-key", "report", []string{"deploy", "--kind", "outdated", "deploy.sh", "moved", "to", "bin/"})
	})
	if err != nil {
		t.Fatal(err)
	}
	call := vault.last(t, "feedback.report")
	if call["skill"] != "deploy" || call["kind"] != "outdated" || call["body"] != "deploy.sh moved to bin/" {
		t.Fatalf("report = %v", call)
	}
	if call["authorization"] != "Bearer read-key" {
		t.Fatalf("authorization = %v", call["authorization"])
	}
	if _, leaked := call["apiKey"]; leaked {
		t.Fatal("api key sent in the body")
	}
	requireHelpText(t, output, "Reported outdated on deploy (fb_1)")
}

func TestSkillsReportReadsStdinAndValidates(t *testing.T) {
	vault := &recordingVault{results: map[string]any{"feedback.report": map[string]any{"id": "fb_2"}}}
	client := vault.serve(t)
	previous := stdinReader
	t.Cleanup(func() { stdinReader = previous })
	stdinReader = strings.NewReader("  line one\nline two\n")
	if _, err := captureStdout(t, func() error { return runSkills(client, "k", "report", []string{"deploy", "-"}) }); err != nil {
		t.Fatal(err)
	}
	if got := vault.last(t, "feedback.report")["body"]; got != "line one\nline two" {
		t.Fatalf("body = %q", got)
	}
	if got := vault.last(t, "feedback.report")["kind"]; got != "wrong" {
		t.Fatalf("default kind = %q", got)
	}
	for _, args := range [][]string{
		{"deploy"},
		{"deploy", "--kind", "bad", "text"},
		{"deploy", strings.Repeat("x", maxFeedbackChars+1)},
	} {
		if err := runSkills(client, "k", "report", args); err == nil {
			t.Fatalf("report %v accepted", args)
		}
	}
	if len(vault.paths) != 1 {
		t.Fatalf("invalid reports reached the vault: %v", vault.paths)
	}
}

func TestSkillsFeedbackAndResolve(t *testing.T) {
	vault := &recordingVault{results: map[string]any{
		"feedback.list":    []map[string]any{{"id": "fb_1", "status": "open", "kind": "wrong", "skill_name": "deploy", "body": "bad path\nsee log", "author": "a@x.test"}},
		"feedback.resolve": map[string]any{"id": "fb_1", "status": "dismissed", "skill_name": "deploy"},
	}}
	client := vault.serve(t)
	output, err := captureStdout(t, func() error { return runSkills(client, "k", "feedback", []string{"--skill", "deploy", "--all"}) })
	if err != nil {
		t.Fatal(err)
	}
	if call := vault.last(t, "feedback.list"); call["skill"] != "deploy" || call["status"] != "all" {
		t.Fatalf("list = %v", call)
	}
	requireHelpText(t, output, "fb_1\topen\twrong\tdeploy", "    bad path", "    see log")
	if _, err := captureStdout(t, func() error { return runSkills(client, "k", "feedback", nil) }); err != nil {
		t.Fatal(err)
	}
	if call := vault.last(t, "feedback.list"); call["status"] != nil || call["skill"] != nil {
		t.Fatalf("default list = %v; want open feedback for every skill", call)
	}
	output, err = captureStdout(t, func() error {
		return runSkills(client, "k", "resolve", []string{"fb_1", "--dismiss", "--note", "works as written"})
	})
	if err != nil {
		t.Fatal(err)
	}
	if call := vault.last(t, "feedback.resolve"); call["id"] != "fb_1" || call["status"] != "dismissed" || call["note"] != "works as written" {
		t.Fatalf("resolve = %v", call)
	}
	requireHelpText(t, output, "Marked fb_1 dismissed on deploy")
	if _, err := captureStdout(t, func() error { return runSkills(client, "k", "resolve", []string{"fb_2"}) }); err != nil {
		t.Fatal(err)
	}
	if got := vault.last(t, "feedback.resolve")["status"]; got != "fixed" {
		t.Fatalf("default status = %v", got)
	}
}

func TestSkillsListShowsProjectAndProjectsList(t *testing.T) {
	vault := &recordingVault{results: map[string]any{
		"agent.skills.list": []map[string]any{{"id": "s1", "name": "deploy", "summary": "Deploy.", "project_id": "p1"}},
		"projects.list":     []map[string]any{{"id": "p1", "name": "Infra", "skill_count": 1}, {"id": "p2", "name": "Personal", "personal": true}},
		"skills.move":       map[string]any{"id": "s1", "name": "deploy", "project_id": "p2"},
	}}
	client := vault.serve(t)
	output, err := captureStdout(t, func() error { return runSkills(client, "k", "list", nil) })
	if err != nil {
		t.Fatal(err)
	}
	requireHelpText(t, output, "deploy\ts1\tInfra\tDeploy.")
	output, err = captureStdout(t, func() error { return runProjects(client, "k", "list", nil) })
	if err != nil {
		t.Fatal(err)
	}
	requireHelpText(t, output, "Infra\tp1\t1 skills\t0 credentials", "Personal (personal)\tp2")
	if _, err := captureStdout(t, func() error { return runSkills(client, "k", "move", []string{"deploy", "Personal"}) }); err != nil {
		t.Fatal(err)
	}
	if call := vault.last(t, "skills.move"); call["id"] != "deploy" || call["project"] != "Personal" {
		t.Fatalf("move = %v", call)
	}
}

func TestSkillsListWorksAgainstAVaultWithoutProjects(t *testing.T) {
	vault := &recordingVault{results: map[string]any{
		"agent.skills.list": []map[string]any{{"id": "s1", "name": "deploy", "summary": "Deploy."}},
	}}
	client := vault.serve(t)
	output, err := captureStdout(t, func() error { return runSkills(client, "k", "list", nil) })
	if err != nil {
		t.Fatal(err)
	}
	requireHelpText(t, output, "deploy\ts1\t-\tDeploy.")
}

func TestPublishSendsResolvesAndProjectAndPrintsWarnings(t *testing.T) {
	isolateHome(t)
	inDirWithAgentsFile(t, "")
	useHelperReviewer(t, `{"verdict":"publish","problems":[]}`)
	vault := &fakeVault{skills: map[string]Skill{}}
	client, err := NewClient(vault.serve(t))
	if err != nil {
		t.Fatal(err)
	}
	path := writeSkillFile(t, "deploy", "Run bin/deploy.sh.\n")
	if _, err := publishSkillWith(client, "owner-key", path, "", "", "", publishOptions{Resolves: splitIDs("fb_1, fb_2,"), Project: "Infra"}); err != nil {
		t.Fatal(err)
	}
	resolves, _ := vault.lastUpload["resolves"].([]any)
	if len(resolves) != 2 || resolves[0] != "fb_1" || resolves[1] != "fb_2" || vault.lastUpload["project"] != "Infra" {
		t.Fatalf("upload = %v", vault.lastUpload)
	}
	if _, err := publishSkill(client, "owner-key", writeSkillFile(t, "other", "Other.\n"), "", "", ""); err != nil {
		t.Fatal(err)
	}
	if _, sent := vault.lastUpload["resolves"]; sent {
		t.Fatal("resolves sent without --resolves")
	}
	output, _ := captureStdout(t, func() error {
		reportPublish(Skill{Name: "deploy", Approved: true, Warnings: []string{"skill body is 1200 words; keep skills under 1000 words"}})
		return nil
	})
	requireHelpText(t, output, "warning: skill body is 1200 words", "Published deploy")
}

func TestReviewPromptAsksForOneJobAndADescriptionBoundary(t *testing.T) {
	prompt := buildReviewPrompt("ops", "", "---\nname: ops\ndescription: Ops.\n---\nDeploys, DNS and SSH.\n", nil, nil)
	requireHelpText(t, prompt,
		"covers more than one job",
		"Name each separate job you found and suggest the split",
		"lacks a clear trigger",
		`"use X instead"`,
	)
}

func TestParseReviewVerdictKeepsSplitSuggestions(t *testing.T) {
	output := `{"verdict":"block","problems":["covers unrelated jobs: deploys; DNS; SSH hosts. Split into skills for deploys, DNS and SSH hosts","description lacks a boundary"]}`
	verdict, err := parseReviewVerdict(output)
	if err != nil || verdict.Verdict != "block" || len(verdict.Problems) != 2 || !strings.Contains(verdict.Problems[0], "Split into skills") {
		t.Fatalf("verdict = %+v, %v", verdict, err)
	}
}
