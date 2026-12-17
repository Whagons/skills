package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const exampleBundle = "---\nname: deploy\ndescription: Deploy a build.\n---\nUse references/checks.md for verification.\n\n<!-- whagons:file references/checks.md -->\nCheck the revision.\n<!-- whagons:end -->"

func TestBundleValidation(t *testing.T) {
	for _, path := range []string{"../outside", "assets/../x", "assets/nul.txt", "scripts/aux.py", "assets/sub/x.txt", "scripts/Bad.py", "scripts/x.cmd:stream", "references\\foo.md", "/tmp/file", "agents/openai.yaml", "references/skill.md", "references/.x.md"} {
		if _, err := splitSkill(strings.ReplaceAll(exampleBundle, "references/checks.md", path)); err == nil {
			t.Errorf("accepted %q", path)
		}
	}
	for _, bad := range []string{exampleBundle + "trailing", exampleBundle + "\n" + exampleBundle[strings.Index(exampleBundle, filePrefix):], strings.TrimSuffix(exampleBundle, fileEnd), strings.Replace(exampleBundle, "references/checks.md", "guide", 1), strings.Replace(exampleBundle, "Check the revision.", "", 1), "\x00", strings.Repeat("a", maxSkillBytes+1)} {
		if _, err := splitSkill(bad); err == nil {
			t.Error("accepted invalid bundle")
		}
	}
}

func TestBundlePublishExportAndDiscovery(t *testing.T) {
	_, store := isolateHome(t)
	prompt := useHelperReviewer(t, `{"verdict":"publish","problems":[]}`)
	vault := &fakeVault{skills: map[string]Skill{}}
	url := vault.serve(t)
	client, err := NewClient(url)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	const all = "agents,antigravity"
	dir := filepath.Join(t.TempDir(), "staged")
	files := skillFiles{
		"SKILL.md":             "---\nname: deploy\ndescription: Deploy a build.\n---\nRead references/checks.md before using scripts/test.sh or assets/index.html.\n",
		"references/checks.md": "Check the revision.\n",
		"scripts/test.sh":      "exit 1\n",
		"assets/index.html":    "<main>Hi</main>\n",
	}
	if err := files.write(dir); err != nil {
		t.Fatal(err)
	}
	skill, err := publishSkill(client, "owner-key", dir, "deploy", "", "")
	if err != nil {
		t.Fatal(err)
	}
	review, err := os.ReadFile(prompt)
	if err != nil || !strings.Contains(string(review), files.pack()) || skill.Content != files.pack() {
		t.Fatal("missing files in review or upload", err)
	}
	run := func(command string, args ...string) string {
		t.Helper()
		text, err := captureStdout(t, func() error { return runSkills(client, "owner-key", command, args) })
		if err != nil {
			t.Fatal(err)
		}
		return text
	}
	run("install", "--targets", all)
	verify := func(base string) {
		t.Helper()
		for name, body := range files {
			path := filepath.Join(base, name)
			b, err := os.ReadFile(path)
			if err != nil || string(b) != body {
				t.Fatalf("%s: %q, %v", path, b, err)
			}
		}
	}
	agent, _ := integrationTarget("agents")
	agy, _ := integrationTarget("antigravity")
	for _, base := range []string{store, agent, agy} {
		verify(filepath.Join(base, "deploy"))
	}
	export := filepath.Join(t.TempDir(), "export")
	run("get", "deploy", "--dir", export)
	verify(export)
	if _, err := publishSkill(client, "owner-key", filepath.Join(export, "SKILL.md"), "deploy", "", ""); err == nil {
		t.Fatal("would have dropped the published references")
	}
	if got, err := publishSource(export); err != nil || got != skill.Content {
		t.Fatalf("round trip: %v %q", err, got)
	}
	if err := exportSkill(export, exampleBundle); err == nil {
		t.Fatal("replaced existing directory")
	}
	if got := run("get", "deploy"); got != files.pack() {
		t.Fatalf("legacy form: %q", got)
	}
	run("hide", "codex", "deploy")
	syncOnce(t, url, strings.Split(all, ","))
	if _, err := os.Lstat(filepath.Join(agent, "deploy")); !os.IsNotExist(err) {
		t.Fatal("hidden skill relinked")
	}
	verify(filepath.Join(agy, "deploy"))
	verify(filepath.Join(store, "deploy"))
	for name, body := range files {
		if got := run("get", "deploy", "--file", name); got != body {
			t.Fatalf("%s: %q", name, got)
		}
	}
	run("show", "t3", "deploy")
	verify(filepath.Join(agent, "deploy"))
	vault.put(Skill{ID: "deploy", Name: "deploy", Content: exampleBundle})
	syncOnce(t, url, strings.Split(all, ","))
	for _, base := range []string{store, agent, agy} {
		if _, err := os.Stat(filepath.Join(base, "deploy", "scripts")); !os.IsNotExist(err) {
			t.Fatal("stale asset")
		}
	}
	vault.remove("deploy")
	syncOnce(t, url, strings.Split(all, ","))
	for _, base := range []string{store, agent, agy} {
		if _, err := os.Lstat(filepath.Join(base, "deploy")); !os.IsNotExist(err) {
			t.Fatal("stale bundle")
		}
	}
}

func TestBundlePreservesLocalChanges(t *testing.T) {
	for _, kind := range []string{"extra", "modified", "missing", "link", "empty-folder"} {
		t.Run(kind, func(t *testing.T) {
			root := t.TempDir()
			dir := filepath.Join(root, "deploy")
			key := []byte("01234567890123456789012345678901")
			skill := Skill{ID: "deploy", Name: "deploy", Content: exampleBundle}
			if err := writeManagedSkill(dir, skill, key); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(dir, "references", "checks.md")
			var err error
			switch kind {
			case "extra":
				err = os.WriteFile(filepath.Join(dir, "references", "mine.md"), []byte("mine"), 0600)
			case "modified":
				err = os.WriteFile(path, []byte("Check the revision."), 0600)
			case "missing":
				err = os.Remove(path)
			case "empty-folder":
				err = os.Mkdir(filepath.Join(dir, "assets"), 0700)
			case "link":
				if err := os.Remove(path); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(filepath.Join(dir, "SKILL.md"), path); err != nil {
					t.Skip(err)
				}
			}
			if err != nil {
				t.Fatal(err)
			}
			skill.Content = "updated"
			if err := writeManagedSkill(dir, skill, key); !errors.Is(err, errLocallyModifiedSkill) {
				t.Fatal("local change overwritten", err)
			}
			result, err := pruneManagedSkills(root, nil, key)
			if err != nil || len(result.Preserved) != 1 {
				t.Fatal(result, err)
			}
		})
	}
}

func TestLegacyServerInvalidBundleDoesNotBlockRevocation(t *testing.T) {
	_, store := isolateHome(t)
	vault := &fakeVault{skills: map[string]Skill{}}
	url := vault.serve(t)
	targets := []string{"agents", "antigravity"}
	vault.put(Skill{ID: "bad", Name: "bad", Content: "old"})
	vault.put(Skill{ID: "gone", Name: "gone", Content: exampleBundle})
	syncOnce(t, url, targets)
	vault.put(Skill{ID: "bad", Name: "bad", Content: strings.TrimSuffix(exampleBundle, fileEnd)})
	vault.remove("gone")
	result := syncOnce(t, url, targets)
	if len(result.Skipped) != 1 || len(result.Removed) != 1 {
		t.Fatal(result)
	}
	got, err := os.ReadFile(filepath.Join(store, "bad", "SKILL.md"))
	if err != nil || string(got) != "old" {
		t.Fatal("lost last good install")
	}
}

func TestResourceEditsPreserveCopyAndStoreIndependently(t *testing.T) {
	_, store := isolateHome(t)
	vault := &fakeVault{skills: map[string]Skill{}}
	url := vault.serve(t)
	targets := []string{"antigravity"}
	vault.put(Skill{ID: "x", Name: "x", Content: exampleBundle})
	syncOnce(t, url, targets)
	agy, _ := integrationTarget("antigravity")
	local := filepath.Join(agy, "x", "references", "checks.md")
	if err := os.WriteFile(local, []byte("local"), 0600); err != nil {
		t.Fatal(err)
	}
	vault.put(Skill{ID: "x", Name: "x", Content: strings.Replace(exampleBundle, "Check the revision.", "Next.", 1)})
	client, err := NewClient(url)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	config, _ := readConfig()
	result, err := syncManagedSkills(client, "test-key", &config, targets)
	if err != nil || len(result.Links["antigravity"].Conflicts) != 1 {
		t.Fatal(result, err)
	}
	if got, _ := os.ReadFile(filepath.Join(store, "x", "references", "checks.md")); string(got) != "Next.\n" {
		t.Fatal("resource-only update lost")
	}
	vault.remove("x")
	syncOnce(t, url, targets)
	if got, _ := os.ReadFile(local); string(got) != "local" {
		t.Fatal("lost user edit")
	}
}
