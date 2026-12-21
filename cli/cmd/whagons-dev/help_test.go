package main

import (
	"io"
	"os"
	"strings"
	"testing"
)

func captureStdout(t *testing.T, fn func() error) (string, error) {
	t.Helper()
	original := os.Stdout
	reader, writer, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	os.Stdout = writer
	// Drain the pipe concurrently so outputs larger than Windows' 4 KiB pipe
	// buffer (such as "whagons-dev help all") never deadlock the writer.
	type readResult struct {
		data []byte
		err  error
	}
	done := make(chan readResult, 1)
	go func() {
		data, readErr := io.ReadAll(reader)
		done <- readResult{data: data, err: readErr}
	}()
	callErr := fn()
	_ = writer.Close()
	os.Stdout = original
	res := <-done
	_ = reader.Close()
	if res.err != nil {
		t.Fatal(res.err)
	}
	return string(res.data), callErr
}

func requireHelpText(t *testing.T, output string, values ...string) {
	t.Helper()
	for _, value := range values {
		if !strings.Contains(output, value) {
			t.Fatalf("help output missing %q:\n%s", value, output)
		}
	}
}

func TestRootHelpExplainsTheCLIAndQuickStart(t *testing.T) {
	output, err := captureStdout(t, func() error { return run([]string{"help"}) })
	if err != nil {
		t.Fatal(err)
	}
	requireHelpText(t, output,
		"Whagons developer CLI",
		"Quick start",
		"whagons-dev setup",
		"Skills Vault",
		"SKILLS & AGENTS",
		"SECRETS & ACCESS",
		"whagons-dev help <topic>",
		"whagons-dev skills report",
		"projects",
		"board",
	)
}

func TestHelpRoutesBeforeAuthentication(t *testing.T) {
	cases := []struct {
		args []string
		want []string
	}{
		{[]string{"skills"}, []string{"SKILL COMMANDS", "skills install", "skills delete"}},
		{[]string{"skills", "help"}, []string{"SKILL COMMANDS", "skills publish"}},
		{[]string{"skills", "--help"}, []string{"SKILL COMMANDS", "skills status"}},
		{[]string{"help", "skills", "install"}, []string{"whagons-dev skills install", "--targets", "agents, claude, antigravity"}},
		{[]string{"help", "targets"}, []string{"antigravity", "~/.gemini/config/skills", "agy"}},
		{[]string{"skills", "help", "install"}, []string{"whagons-dev skills install", "TARGETS"}},
		{[]string{"skills", "install", "--help"}, []string{"whagons-dev skills install", "Does not overwrite"}},
		{[]string{"setup", "--help"}, []string{"whagons-dev setup", "--no-startup", "--no-auto-update"}},
		{[]string{"credentials", "exec", "--help"}, []string{"credentials exec", "--via file|stdin|env", "WHAGONS_CREDENTIAL_FILE"}},
		{[]string{"audit"}, []string{"AUDIT COMMANDS", "audit list", "audit:read"}},
		{[]string{"audit", "list", "--help"}, []string{"--credential", "--before-id", "--json"}},
		{[]string{"board"}, []string{"BOARD COMMANDS", "board inbox", "board post", "board hook"}},
		{[]string{"msg"}, []string{"BOARD COMMANDS", "board inbox", "board reply", "board watch"}},
		{[]string{"msg", "help"}, []string{"BOARD COMMANDS", "board claim", "board directory"}},
		{[]string{"board", "post", "--help"}, []string{"BOARD COMMANDS", "--to TARGET", "--body-file"}},
		{[]string{"msg", "inbox", "--help"}, []string{"BOARD COMMANDS", "--cached", "--no-git"}},
		{[]string{"help", "msg"}, []string{"BOARD COMMANDS", "board whoami"}},
	}
	for _, test := range cases {
		t.Run(strings.Join(test.args, "_"), func(t *testing.T) {
			output, err := captureStdout(t, func() error { return run(test.args) })
			if err != nil {
				t.Fatal(err)
			}
			requireHelpText(t, output, test.want...)
		})
	}
}

func TestFullReferenceListsEveryPublicCommand(t *testing.T) {
	output, err := captureStdout(t, func() error { return run([]string{"help", "all"}) })
	if err != nil {
		t.Fatal(err)
	}
	for _, command := range []string{
		"setup", "update", "startup install", "daemon", "auth login", "auth set-key",
		"auth status", "auth logout", "skills list", "skills get", "skills copy",
		"skills publish", "skills sync", "skills install", "skills update", "skills status",
		"skills install-codex", "skills update-codex", "skills delete", "skills report",
		"skills feedback", "skills resolve", "skills move", "projects list", "api-keys list",
		"api-keys revoke", "audit list", "roles list", "roles show", "roles create", "roles grant",
		"roles revoke", "roles delete", "team list", "team invite", "team assign",
		"team remove", "credentials list", "credentials set", "credentials delete",
		"credentials exec", "board inbox", "board list", "board show", "board post",
		"board reply", "board claim", "board release", "board resolve", "board reopen",
		"board archive", "board ack", "board watch", "board hook", "board whoami",
		"board directory", "version", "help",
	} {
		requireHelpText(t, output, "whagons-dev "+command)
	}
}

func TestUnknownHelpTopicSuggestsAvailableTopics(t *testing.T) {
	output, err := captureStdout(t, func() error { return run([]string{"help", "mystery"}) })
	if err == nil || !strings.Contains(err.Error(), "unknown help topic") {
		t.Fatalf("error = %v", err)
	}
	requireHelpText(t, output, "Available help topics", "skills", "credentials", "targets")
}
