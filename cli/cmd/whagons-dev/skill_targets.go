package main

import (
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"
)

// currentSkillTargetsVersion marks configs whose saved targets are known to
// be complete:
//   - Version 0 configs may have been narrowed to ["agents"] by the old
//     `skills install-codex`/`update-codex`, missing Claude and Antigravity.
//   - Version 1 configs predate the Antigravity target (~/.gemini/config/skills).
const currentSkillTargetsVersion = 2

// migrateSkillTargets adds newly supported detected agents to older configs
// once. It reports whether the config changed. Version 0 adds every detected
// target; version 1 adds Antigravity only if detected (preserving any prior
// Claude opt-out). Choices saved afterwards carry the current version and are
// left alone.
func migrateSkillTargets(config *Config) bool {
	if config.SkillTargetsVersion >= currentSkillTargetsVersion {
		return false
	}
	combined := append([]string(nil), config.SkillTargets...)
	if config.SkillTargetsVersion < 1 {
		combined = append(combined, detectedTargets()...)
	} else if isTargetDetected("antigravity") {
		combined = append(combined, "antigravity")
	}
	targets, err := normalizeTargets(combined)
	if err != nil || len(targets) == 0 {
		targets = []string{"agents"}
	}
	config.SkillTargets = targets
	config.SkillTargetsVersion = currentSkillTargetsVersion
	return true
}

// withTarget returns targets plus name, keeping the canonical order.
func withTarget(targets []string, name string) []string {
	combined, err := normalizeTargets(append(append([]string(nil), targets...), name))
	if err != nil {
		return []string{name}
	}
	return combined
}

func replacedCopiesDir() string {
	return filepath.Join(filepath.Dir(managedSkillsDir()), "skill-backups", "replaced-copies")
}

// adoptUserCopies replaces plain skill directories that block a managed
// integration entry (link or materialized copy). Each directory is moved to
// the backup folder first, so nothing is deleted. It returns the names it
// replaced and the backup folder.
func adoptUserCopies(store, targetName string, names []string, key []byte, now time.Time) ([]string, string, error) {
	if len(names) == 0 {
		return nil, "", nil
	}
	targetDir, err := integrationTarget(targetName)
	if err != nil {
		return nil, "", err
	}
	backupDir := filepath.Join(replacedCopiesDir(), now.UTC().Format("20060102T150405Z"), targetName)
	if err := os.MkdirAll(backupDir, 0o700); err != nil {
		return nil, "", err
	}
	useCopy := integrationUsesCopy(targetName)
	var adopted []string
	for _, name := range names {
		source := filepath.Join(store, name)
		if _, err := os.Stat(filepath.Join(source, "SKILL.md")); err != nil {
			continue
		}
		destination := filepath.Join(targetDir, name)
		info, err := os.Lstat(destination)
		if err != nil || sameResolvedPath(destination, source) {
			continue
		}
		if useCopy && info.IsDir() && isManagedCopyDirectory(destination, key) {
			continue
		}
		if info.Mode()&os.ModeSymlink != 0 || isDirectoryLink(info.Mode()) {
			// A link the user pointed elsewhere on purpose; leave it.
			continue
		}
		if err := os.Rename(destination, filepath.Join(backupDir, name)); err != nil {
			return adopted, backupDir, fmt.Errorf("back up %s: %w", destination, err)
		}
		if useCopy {
			if err := writeManagedCopyFromStore(source, destination, key); err != nil {
				return adopted, backupDir, fmt.Errorf("copy %s: %w", name, err)
			}
		} else if err := createDirectoryLink(source, destination); err != nil {
			return adopted, backupDir, fmt.Errorf("link %s: %w", name, err)
		}
		adopted = append(adopted, name)
	}
	if len(adopted) == 0 {
		_ = os.Remove(backupDir)
		_ = os.Remove(filepath.Dir(backupDir))
	}
	return adopted, backupDir, nil
}

// adoptSyncConflicts replaces the conflicts a sync reported and clears them
// from the result.
func adoptSyncConflicts(result *SkillSyncResult, config Config, now time.Time) error {
	key := decodeManagementKey(config.ManagementKey)
	targets := make([]string, 0, len(result.Links))
	for target := range result.Links {
		targets = append(targets, target)
	}
	sort.Strings(targets)
	for _, target := range targets {
		links := result.Links[target]
		adopted, backupDir, err := adoptUserCopies(managedSkillsDir(), target, links.Conflicts, key, now)
		if len(adopted) > 0 {
			fmt.Printf("✓ %s: replaced local copies with synced skills: %s (old copies in %s)\n", target, strings.Join(adopted, ", "), backupDir)
			links.Conflicts = without(links.Conflicts, adopted)
			links.Linked = append(links.Linked, adopted...)
			result.Links[target] = links
		}
		if err != nil {
			return err
		}
	}
	return nil
}

func without(values, remove []string) []string {
	drop := map[string]bool{}
	for _, value := range remove {
		drop[value] = true
	}
	var kept []string
	for _, value := range values {
		if !drop[value] {
			kept = append(kept, value)
		}
	}
	return kept
}

// integrationConflicts lists, per target, the synced skills that a plain local
// directory is hiding from that agent. It needs no network access.
func integrationConflicts(config Config) map[string][]string {
	conflicts := map[string][]string{}
	if config.ManagementKey == "" {
		return conflicts
	}
	store := managedSkillsDir()
	key := decodeManagementKey(config.ManagementKey)
	active, err := managedActiveNames(store, config.ManagementKey)
	if err != nil {
		return conflicts
	}
	for _, target := range config.SkillTargets {
		targetDir, err := integrationTarget(target)
		if err != nil {
			continue
		}
		useCopy := integrationUsesCopy(target)
		for name := range config.visibleSkills(target, active) {
			destination := filepath.Join(targetDir, name)
			info, err := os.Lstat(destination)
			if err != nil {
				continue
			}
			source := filepath.Join(store, name)
			if sameResolvedPath(destination, source) {
				continue
			}
			if useCopy && info.IsDir() && isManagedCopyDirectory(destination, key) {
				continue
			}
			conflicts[target] = append(conflicts[target], name)
		}
		sort.Strings(conflicts[target])
	}
	return conflicts
}

// runSkillsAdopt implements `whagons-dev skills adopt [--all | NAME...]`.
func runSkillsAdopt(args []string) error {
	config, err := readConfig()
	if err != nil {
		return err
	}
	all := len(args) == 1 && args[0] == "--all"
	if len(args) == 0 {
		return fmt.Errorf("name the skills to replace, or pass --all")
	}
	wanted := map[string]bool{}
	for _, name := range args {
		wanted[name] = true
	}
	key := decodeManagementKey(config.ManagementKey)
	now := time.Now()
	replaced := 0
	for target, names := range integrationConflicts(config) {
		var selected []string
		for _, name := range names {
			if all || wanted[name] {
				selected = append(selected, name)
			}
		}
		adopted, backupDir, err := adoptUserCopies(managedSkillsDir(), target, selected, key, now)
		if len(adopted) > 0 {
			replaced += len(adopted)
			fmt.Printf("✓ %s: replaced %s (old copies in %s)\n", target, strings.Join(adopted, ", "), backupDir)
		}
		if err != nil {
			return err
		}
	}
	if replaced == 0 {
		fmt.Println("Nothing to replace; every synced skill is already linked.")
	}
	return nil
}

// Discovery filters only the integration, never the permission-filtered store.
func (config Config) visibleSkills(target string, active map[string]bool) map[string]bool {
	if len(config.HiddenSkills[target]) == 0 {
		return active
	}
	visible := maps.Clone(active)
	for _, name := range config.HiddenSkills[target] {
		delete(visible, name)
	}
	return visible
}

func changeDiscovery(client *Client, apiKey, action string, args []string) error {
	if len(args) < 2 {
		return fmt.Errorf("usage: skills %s TARGET NAME...", action)
	}
	targets, err := normalizeTargets(args[:1])
	if err != nil {
		return err
	}
	config, err := readConfig()
	if err != nil {
		return err
	}
	if len(targets) != 1 || !slices.Contains(config.SkillTargets, targets[0]) {
		return fmt.Errorf("choose one installed integration from skills status")
	}
	target := targets[0]
	if config.HiddenSkills == nil {
		config.HiddenSkills = map[string][]string{}
	}
	hidden := config.HiddenSkills[target]
	for _, name := range args[1:] {
		if name == "" || name != safePathName(name) {
			return fmt.Errorf("use the installed directory name for %q", name)
		}
		if action == "hide" {
			if !slices.Contains(hidden, name) {
				hidden = append(hidden, name)
			}
		} else {
			hidden = slices.DeleteFunc(hidden, func(v string) bool { return v == name })
		}
	}
	sort.Strings(hidden)
	config.HiddenSkills[target] = hidden
	result, err := syncManagedSkills(client, apiKey, &config, []string{target})
	if err != nil {
		return err
	}
	if err := writeConfig(config); err != nil {
		return err
	}
	reportSkillSync(result, []string{target})
	fmt.Printf("%s hidden skills: %v\n", target, hidden)
	return nil
}
