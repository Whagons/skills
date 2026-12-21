package main

import (
	"errors"
	"flag"
	"fmt"
	"os"
	"regexp"
	"strconv"
	"strings"
	"text/tabwriter"
	"unicode"
)

// Caller labels are hints only. Never send command arguments, environment
// values, thread IDs or paths to the vault.
func credentialExecClient() string {
	codex := os.Getenv("CODEX_THREAD_ID") != ""
	claude := os.Getenv("CLAUDECODE") == "1"
	switch {
	case codex && !claude:
		return "cli:exec:codex"
	case claude && !codex:
		return "cli:exec:claude"
	default:
		return "cli:exec"
	}
}

// Project only the metadata needed by this command, including in JSON mode.
type auditEvent struct {
	ID           int64  `json:"id"`
	At           string `json:"at"`
	ActorEmail   string `json:"actor_email"`
	Via          string `json:"via"`
	APIKeyID     string `json:"api_key_id"`
	KeyName      string `json:"key_name"`
	Action       string `json:"action"`
	TargetType   string `json:"target_type"`
	TargetName   string `json:"target_name"`
	Outcome      string `json:"outcome"`
	Client       string `json:"client"`
	OutputMasked int    `json:"output_masked"`
}

type auditPage struct {
	Events     []auditEvent `json:"events"`
	NextCursor *int64       `json:"next_cursor"`
}

// An event name may have originated as caller input.
var vaultTokenPattern = regexp.MustCompile(`skv_[A-Za-z0-9_-]{16,}`)

func auditText(value string) string {
	value = strings.Map(func(r rune) rune {
		if !unicode.IsPrint(r) {
			return ' '
		}
		return r
	}, value)
	return vaultTokenPattern.ReplaceAllString(value, "[redacted]")
}

func auditClientLabel(e auditEvent) string {
	label := firstNonEmpty(e.Client, "-")
	if e.OutputMasked == 1 {
		label += " (masked)"
	}
	return label
}

func runAudit(client *Client, apiKey, command string, args []string) error {
	if command != "list" {
		return errors.New("usage: whagons-dev audit list [options]")
	}
	fs := flag.NewFlagSet("audit list", flag.ContinueOnError)
	limit := fs.Int("limit", 25, "events per page (1-100)")
	params := map[string]any{"apiKey": apiKey}
	fs.Func("before-id", "return events older than this ID", func(value string) error {
		id, err := strconv.ParseInt(value, 10, 54) // positive JS safe integer
		if err != nil || id < 1 {
			return errors.New("expected a positive safe integer")
		}
		params["before_id"] = id
		return nil
	})
	for _, name := range []string{"action", "credential", "outcome"} {
		fs.Func(name, "exact "+name+" filter", func(value string) error {
			value = strings.TrimSpace(value)
			if value == "" {
				return errors.New("expected a nonempty filter")
			}
			if name == "outcome" && value != "ok" && value != "denied" && value != "error" {
				return errors.New("expected ok, denied or error")
			}
			params[name] = value
			return nil
		})
	}
	masked := fs.Bool("masked", false, "only reads where the CLI reported masking output")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() != 0 {
		return errors.New("usage: whagons-dev audit list [options]")
	}
	if *limit < 1 || *limit > 100 {
		return errors.New("--limit must be between 1 and 100")
	}
	params["limit"] = *limit
	if *masked {
		params["masked_only"] = true
	}
	var page auditPage
	if err := client.Query("agent.audit.list", params, &page); err != nil {
		return errors.New(auditText(err.Error()))
	}
	if page.Events == nil {
		return errors.New("vault returned an invalid audit page")
	}
	for i := range page.Events {
		e := &page.Events[i]
		for _, field := range []*string{&e.At, &e.ActorEmail, &e.Via, &e.APIKeyID, &e.KeyName, &e.Action, &e.TargetType, &e.TargetName, &e.Outcome, &e.Client} {
			*field = auditText(*field)
		}
	}
	if *asJSON {
		fmt.Println(prettyJSON(page))
		return nil
	}
	if len(page.Events) == 0 {
		fmt.Println("No matching audit events.")
		return nil
	}
	w := tabwriter.NewWriter(os.Stdout, 0, 0, 2, ' ', 0)
	fmt.Fprintln(w, "ID\tTIME\tACTOR\tKEY / SESSION\tCLIENT\tACTION\tTARGET\tOUTCOME")
	for _, e := range page.Events {
		fmt.Fprintf(w, "%d\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n", e.ID, e.At,
			firstNonEmpty(e.ActorEmail, "-"), firstNonEmpty(e.KeyName, e.APIKeyID, e.Via, "-"),
			auditClientLabel(e), e.Action, firstNonEmpty(e.TargetName, e.TargetType, "-"), e.Outcome)
	}
	if err := w.Flush(); err != nil {
		return err
	}
	if page.NextCursor != nil {
		fmt.Printf("For older events, add --before-id %d to the same command.\n", *page.NextCursor)
	}
	return nil
}
