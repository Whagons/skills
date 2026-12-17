package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

// The wire form remains one readable Markdown document. Older clients keep
// the appendices inline. New clients extract them without a second API call.
const filePrefix = "<!-- whagons:file "
const fileEnd = "<!-- whagons:end -->"
const maxResources = 64

var resourcePath = regexp.MustCompile(`^(references|scripts|assets)/[a-z0-9][a-z0-9_-]{0,79}\.[a-z0-9]{1,12}$`)
var deviceName = regexp.MustCompile(`^(con|prn|aux|nul|com[0-9]|lpt[0-9])\.`)

type skillFiles map[string]string

func validResource(path string) bool {
	return resourcePath.MatchString(path) && filepath.Base(path) != "skill.md" && !deviceName.MatchString(filepath.Base(path))
}

func splitSkill(source string) (skillFiles, error) {
	if len(source) > maxSkillBytes || !utf8.ValidString(source) || strings.ContainsRune(source, 0) {
		return nil, errors.New("skill must be UTF-8 text within the skill size limit")
	}
	if !strings.Contains(source, "<!-- whagons:") {
		return skillFiles{"SKILL.md": source}, nil
	}
	source = strings.ReplaceAll(source, "\r\n", "\n")
	parts := strings.SplitN(source, "\n"+filePrefix, maxResources+2)
	entry := strings.TrimRight(parts[0], "\n")
	if len(parts) < 2 || len(parts) > maxResources+1 || strings.TrimSpace(entry) == "" || strings.Contains(entry, "<!-- whagons:") {
		return nil, errors.New("invalid skill resource markers or too many files")
	}
	files := skillFiles{"SKILL.md": entry + "\n"}
	for _, part := range parts[1:] {
		name, rest, ok := strings.Cut(part, " -->\n")
		body, tail, closed := strings.Cut(rest, "\n"+fileEnd)
		if !ok || !closed || strings.TrimSpace(tail) != "" || strings.Contains(body, "<!-- whagons:") || !validResource(name) || strings.TrimSpace(body) == "" {
			return nil, errors.New("expected a named, nonempty skill resource with a closing marker")
		}
		if _, dup := files[name]; dup {
			return nil, fmt.Errorf("duplicate skill resource %q", name)
		}
		if !strings.Contains(entry, name) {
			return nil, fmt.Errorf("mention %s in SKILL.md with instructions for when to use it", name)
		}
		files[name] = body + "\n"
	}
	return files, nil
}

func (files skillFiles) names() []string {
	names := make([]string, 0, len(files))
	for n := range files {
		names = append(names, n)
	}
	slices.Sort(names)
	return names
}

func (files skillFiles) pack() string {
	if len(files) == 1 {
		return files["SKILL.md"]
	}
	var s strings.Builder
	s.WriteString(strings.TrimRight(files["SKILL.md"], "\n"))
	for _, name := range files.names() {
		if name == "SKILL.md" {
			continue
		}
		fmt.Fprintf(&s, "\n\n%s%s -->\n%s\n%s", filePrefix, name, strings.TrimSuffix(files[name], "\n"), fileEnd)
	}
	return s.String()
}

// Only read a directory explicitly supplied for publishing, or the exact
// contents of a managed directory. Reject links, stray files and nested paths.
func readSkillDir(dir string, managed bool) (skillFiles, error) {
	files := skillFiles{}
	remaining := int64(maxSkillBytes)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	read := func(name string) error {
		b, err := readRegularFile(filepath.Join(dir, name), remaining)
		if err != nil {
			return err
		}
		remaining -= int64(len(b))
		files[name] = string(b)
		return nil
	}
	for _, entry := range entries {
		name := entry.Name()
		if managed && name == managedMarkerName {
			continue
		}
		if name == "SKILL.md" {
			if err := read(name); err != nil {
				return nil, err
			}
			continue
		}
		if !entry.IsDir() || isDirectoryLink(entry.Type()) || (name != "references" && name != "scripts" && name != "assets") {
			return nil, fmt.Errorf("unexpected skill entry %q", name)
		}
		children, err := os.ReadDir(filepath.Join(dir, name))
		if err != nil {
			return nil, err
		}
		if len(children) == 0 {
			return nil, fmt.Errorf("empty resource directory %q", name)
		}
		for _, child := range children {
			path := name + "/" + child.Name()
			if !validResource(path) || len(files) >= maxResources+1 {
				return nil, fmt.Errorf("invalid or excess skill resource %q", path)
			}
			if err := read(path); err != nil {
				return nil, err
			}
		}
	}
	if _, ok := files["SKILL.md"]; !ok {
		return nil, errors.New("missing SKILL.md")
	}
	return files, nil
}

func publishSource(path string) (string, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return "", err
	}
	var text string
	if info.IsDir() && !isDirectoryLink(info.Mode()) {
		files, err := readSkillDir(path, false)
		if err != nil {
			return "", err
		}
		for name, body := range files {
			if name != "SKILL.md" && strings.Contains(body, "<!-- whagons:") {
				return "", fmt.Errorf("reserved resource marker in %s", name)
			}
		}
		text = strings.ReplaceAll(files.pack(), "\r\n", "\n")
	} else {
		b, err := readRegularFile(path, maxSkillBytes)
		if err != nil {
			return "", err
		}
		text = string(b)
		// Never auto-upload neighboring files when a single file was selected.
		if !strings.Contains(text, filePrefix) {
			for _, sub := range []string{"references", "assets", "scripts"} {
				if strings.Contains(text, sub+"/") {
					if _, err := os.Lstat(filepath.Join(filepath.Dir(path), sub)); err == nil {
						return "", fmt.Errorf("entry refers to sibling files in %s/; publish the whole staged directory", sub)
					}
				}
			}
		}
	}
	_, err = splitSkill(text)
	return text, err
}

func (files skillFiles) write(dir string) error {
	for name, body := range files {
		path := filepath.Join(dir, name)
		if err := ensureSafeDirectory(filepath.Dir(path), 0755); err != nil {
			return err
		}
		if err := writeRegularFile(path, []byte(body), 0644); err != nil {
			return err
		}
	}
	return nil
}

func exportSkill(dir, content string) error {
	files, err := splitSkill(content)
	if err != nil {
		return err
	}
	if err := os.Mkdir(dir, 0700); err != nil {
		return err
	}
	return files.write(dir)
}

// A legacy marker signs just SKILL.md. For a bundle sign an unambiguous,
// ordered manifest of every path and byte, including trailing newlines.
func (files skillFiles) signedContent() string {
	if len(files) == 1 {
		return files["SKILL.md"]
	}
	var s strings.Builder
	s.WriteString("\x00whagons-bundle-v1\x00")
	for _, name := range files.names() {
		fmt.Fprintf(&s, "%s\x00%d\x00%s", name, len(files[name]), files[name])
	}
	return s.String()
}
