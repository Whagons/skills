package main

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

func useTempHome(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("PATH", "")
	return home
}

func TestMigrateSkillTargetsAddsDetectedClaudeOnce(t *testing.T) {
	home := useTempHome(t)
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	config := Config{SkillTargets: []string{"agents"}}
	if !migrateSkillTargets(&config) {
		t.Fatal("a version 0 config should migrate")
	}
	if want := []string{"agents", "claude"}; !reflect.DeepEqual(config.SkillTargets, want) {
		t.Fatalf("targets = %v, want %v", config.SkillTargets, want)
	}
	if config.SkillTargetsVersion != currentSkillTargetsVersion {
		t.Fatalf("version = %d", config.SkillTargetsVersion)
	}
	if migrateSkillTargets(&config) {
		t.Fatal("a migrated config must not migrate again")
	}
}

func TestMigrateSkillTargetsKeepsExplicitChoice(t *testing.T) {
	home := useTempHome(t)
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(home, ".gemini", "config"), 0o755); err != nil {
		t.Fatal(err)
	}
	config := Config{SkillTargets: []string{"agents"}, SkillTargetsVersion: currentSkillTargetsVersion}
	if migrateSkillTargets(&config) {
		t.Fatal("an explicit current choice must be kept")
	}
	if want := []string{"agents"}; !reflect.DeepEqual(config.SkillTargets, want) {
		t.Fatalf("targets = %v, want %v", config.SkillTargets, want)
	}
}

func TestMigrateSkillTargetsV1AddsDetectedAntigravityWithoutReaddingClaude(t *testing.T) {
	home := useTempHome(t)
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(home, ".t3", "userdata", "providers", "antigravity"), 0o755); err != nil {
		t.Fatal(err)
	}
	config := Config{SkillTargets: []string{"agents"}, SkillTargetsVersion: 1}
	if !migrateSkillTargets(&config) {
		t.Fatal("a version 1 config should migrate")
	}
	if want := []string{"agents", "antigravity"}; !reflect.DeepEqual(config.SkillTargets, want) {
		t.Fatalf("targets = %v, want %v", config.SkillTargets, want)
	}
	if config.SkillTargetsVersion != currentSkillTargetsVersion {
		t.Fatalf("version = %d, want %d", config.SkillTargetsVersion, currentSkillTargetsVersion)
	}
}

func TestAntigravityTargetNormalizationDetectionAndPath(t *testing.T) {
	home := useTempHome(t)
	all, err := normalizeTargets([]string{"all"})
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"agents", "claude", "antigravity"}; !reflect.DeepEqual(all, want) {
		t.Fatalf("all = %v, want %v", all, want)
	}
	alias, err := normalizeTargets([]string{"agy"})
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"antigravity"}; !reflect.DeepEqual(alias, want) {
		t.Fatalf("agy = %v, want %v", alias, want)
	}
	dir, err := integrationTarget("antigravity")
	if err != nil {
		t.Fatal(err)
	}
	if want := filepath.Join(home, ".gemini", "config", "skills"); dir != want {
		t.Fatalf("dir = %q, want %q", dir, want)
	}
	if want := []string{"agents"}; !reflect.DeepEqual(detectedTargets(), want) {
		t.Fatalf("detected before install = %v, want %v", detectedTargets(), want)
	}
	if err := os.MkdirAll(filepath.Join(home, ".gemini", "config"), 0o755); err != nil {
		t.Fatal(err)
	}
	if want := []string{"agents", "antigravity"}; !reflect.DeepEqual(detectedTargets(), want) {
		t.Fatalf("detected after ~/.gemini/config = %v, want %v", detectedTargets(), want)
	}
}

func TestWithTargetKeepsExistingTargets(t *testing.T) {
	got := withTarget([]string{"claude"}, "agents")
	if want := []string{"agents", "claude"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("targets = %v, want %v", got, want)
	}
}

func TestAdoptUserCopiesBacksUpAndLinks(t *testing.T) {
	home := useTempHome(t)
	store := managedSkillsDir()
	if err := os.MkdirAll(filepath.Join(store, "deploy"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(store, "deploy", "SKILL.md"), []byte("synced"), 0o644); err != nil {
		t.Fatal(err)
	}
	stale := filepath.Join(home, ".claude", "skills", "deploy")
	if err := os.MkdirAll(stale, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stale, "SKILL.md"), []byte("old copy"), 0o644); err != nil {
		t.Fatal(err)
	}

	adopted, backupDir, err := adoptUserCopies(store, "claude", []string{"deploy"}, nil, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(adopted, []string{"deploy"}) {
		t.Fatalf("adopted = %v", adopted)
	}
	if !sameResolvedPath(stale, filepath.Join(store, "deploy")) {
		t.Fatal("the claude entry should now link to the managed store")
	}
	data, err := os.ReadFile(filepath.Join(stale, "SKILL.md"))
	if err != nil || string(data) != "synced" {
		t.Fatalf("linked content = %q, %v", data, err)
	}
	backup, err := os.ReadFile(filepath.Join(backupDir, "deploy", "SKILL.md"))
	if err != nil || string(backup) != "old copy" {
		t.Fatalf("backup content = %q, %v", backup, err)
	}
}

func TestAntigravitySyncUsesMaterializedCopiesAndUpgradesSymlinks(t *testing.T) {
	home, store := isolateHome(t)
	vault := &fakeVault{skills: map[string]Skill{}}
	vaultURL := vault.serve(t)
	agyDir, err := integrationTarget("antigravity")
	if err != nil {
		t.Fatal(err)
	}

	// Pre-seed a legacy symlink pointing into ~/.whagons-dev/skills/deploy.
	if err := os.MkdirAll(agyDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(store, "deploy"), filepath.Join(agyDir, "deploy")); err != nil {
		t.Fatal(err)
	}
	// Pre-seed a user-owned skill directory that must not be overwritten.
	userSkill := filepath.Join(agyDir, "custom-user-skill")
	if err := os.MkdirAll(userSkill, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(userSkill, "SKILL.md"), []byte("user owned"), 0o644); err != nil {
		t.Fatal(err)
	}

	vault.put(Skill{ID: "ws_deploy", Name: "deploy", Content: "deploy v1", UpdatedAt: "1"})
	vault.put(Skill{ID: "ws_review", Name: "review", Content: "review v1", UpdatedAt: "1"})
	syncOnce(t, vaultURL, []string{"antigravity"})

	for _, name := range []string{"deploy", "review"} {
		dest := filepath.Join(agyDir, name)
		info, err := os.Lstat(dest)
		if err != nil {
			t.Fatalf("lstat %s: %v", dest, err)
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			t.Fatalf("antigravity %s should be a real directory, not symlink (mode=%v)", name, info.Mode())
		}
	}
	if got := readThroughAgent(t, home, "antigravity", "deploy"); got != "deploy v1" {
		t.Fatalf("deploy = %q, want deploy v1", got)
	}

	// Managed copies must not be flagged as conflicts by status/integrationConflicts.
	config, err := readConfig()
	if err != nil {
		t.Fatal(err)
	}
	config.SkillTargets = []string{"antigravity"}
	if conflicts := integrationConflicts(config); len(conflicts["antigravity"]) != 0 {
		t.Fatalf("managed antigravity copies flagged as conflicts: %v", conflicts)
	}

	// Vault updates propagate to the materialized copy.
	vault.put(Skill{ID: "ws_deploy", Name: "deploy", Content: "deploy v2", UpdatedAt: "2"})
	syncOnce(t, vaultURL, []string{"antigravity"})
	if got := readThroughAgent(t, home, "antigravity", "deploy"); got != "deploy v2" {
		t.Fatalf("deploy after update = %q, want deploy v2", got)
	}

	// Vault removals prune the materialized copy while preserving user-owned skills.
	vault.remove("ws_review")
	removed := syncOnce(t, vaultURL, []string{"antigravity"})
	if !reflect.DeepEqual(removed.Links["antigravity"].Removed, []string{"review"}) {
		t.Fatalf("removed = %v, want [review]", removed.Links["antigravity"].Removed)
	}
	if _, err := os.Lstat(filepath.Join(agyDir, "review")); !os.IsNotExist(err) {
		t.Fatalf("removed skill still exists in antigravity dir: %v", err)
	}
	if data, err := os.ReadFile(filepath.Join(userSkill, "SKILL.md")); err != nil || string(data) != "user owned" {
		t.Fatalf("user skill disturbed: %q, %v", data, err)
	}

	// Deselecting antigravity removes managed copies cleanly.
	if err := removeDeselectedIntegrationLinks([]string{"antigravity"}, []string{"agents"}, config); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(filepath.Join(agyDir, "deploy")); !os.IsNotExist(err) {
		t.Fatalf("deselected antigravity kept managed copy: %v", err)
	}
}

func TestAdoptUserCopiesMaterializesForAntigravity(t *testing.T) {
	home := useTempHome(t)
	store := managedSkillsDir()
	key := []byte("01234567890123456789012345678901")
	if err := writeManagedSkill(filepath.Join(store, "deploy"), Skill{ID: "ws_deploy", Name: "deploy", Content: "synced"}, key); err != nil {
		t.Fatal(err)
	}
	stale := filepath.Join(home, ".gemini", "config", "skills", "deploy")
	if err := os.MkdirAll(stale, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stale, "SKILL.md"), []byte("old copy"), 0o644); err != nil {
		t.Fatal(err)
	}

	adopted, backupDir, err := adoptUserCopies(store, "antigravity", []string{"deploy"}, key, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(adopted, []string{"deploy"}) {
		t.Fatalf("adopted = %v", adopted)
	}
	info, err := os.Lstat(stale)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		t.Fatalf("adopted antigravity skill should be a real directory: %v, err=%v", info, err)
	}
	if !isManagedCopyDirectory(stale, key) {
		t.Fatal("adopted antigravity skill should be a valid managed copy")
	}
	if data, err := os.ReadFile(filepath.Join(stale, "SKILL.md")); err != nil || string(data) != "synced" {
		t.Fatalf("adopted content = %q, %v", data, err)
	}
	if backup, err := os.ReadFile(filepath.Join(backupDir, "deploy", "SKILL.md")); err != nil || string(backup) != "old copy" {
		t.Fatalf("backup content = %q, %v", backup, err)
	}
}
