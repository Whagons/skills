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

	adopted, backupDir, err := adoptUserCopies(store, "claude", []string{"deploy"}, time.Now())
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
