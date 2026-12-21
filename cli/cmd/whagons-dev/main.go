package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"time"
)

const (
	defaultAppURL           = "https://skills.whagons.com/"
	maxSkillBytes           = 2 << 20
	maxCredentialInputBytes = 256 << 10
)

type Config struct {
	APIKey string `json:"apiKey,omitempty"`
	// APIURL overrides the vault API endpoint. When empty the API is served
	// from the vault app's origin (AppURL, default https://skills.whagons.com).
	APIURL              string              `json:"apiURL,omitempty"`
	AppURL              string              `json:"appURL,omitempty"`
	ManagementKey       string              `json:"managementKey,omitempty"`
	SkillTargets        []string            `json:"skillTargets,omitempty"`
	HiddenSkills        map[string][]string `json:"hiddenSkills,omitempty"`
	SkillTargetsVersion int                 `json:"skillTargetsVersion,omitempty"`
	SyncIntervalSeconds int                 `json:"syncIntervalSeconds,omitempty"`
	AutoSelfUpdate      bool                `json:"autoSelfUpdate,omitempty"`
	LastSelfUpdate      string              `json:"lastSelfUpdate,omitempty"`
	GoBinary            string              `json:"goBinary,omitempty"`
	BoardChannels       []string            `json:"boardChannels,omitempty"`
	DefaultAgent        string              `json:"defaultAgent,omitempty"`
	BoardPollDisabled   bool                `json:"boardPollDisabled,omitempty"`
}

func configWithAuthorization(config Config, apiKey, appURL, apiURL string) Config {
	config.APIKey = apiKey
	config.AppURL = appURL
	config.APIURL = apiURL
	return config
}

type Skill struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Summary   string `json:"summary"`
	Content   string `json:"content"`
	CreatedAt string `json:"created_at"`
	UpdatedAt string `json:"updated_at"`
	// Approved reports whether the workspace owner has approved this skill.
	// Agent uploads always land unapproved, and re-uploading an already
	// approved skill resets it, so this must be surfaced to the caller.
	Approved bool `json:"approved"`
	// Set by vaults with projects and feedback (older vaults omit them).
	ProjectID    string   `json:"project_id,omitempty"`
	WordCount    int      `json:"word_count,omitempty"`
	OpenFeedback int      `json:"open_feedback,omitempty"`
	Warnings     []string `json:"warnings,omitempty"`
}

type APIKeyRecord struct {
	ID        string  `json:"id"`
	Name      string  `json:"name"`
	Prefix    string  `json:"prefix"`
	CreatedAt string  `json:"created_at"`
	RevokedAt *string `json:"revoked_at,omitempty"`
}

type CredentialMeta struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Summary    string `json:"summary"`
	CreatedAt  string `json:"created_at"`
	UpdatedAt  string `json:"updated_at"`
	ProjectID  string `json:"project_id,omitempty"`
	Visibility string `json:"visibility,omitempty"`
}

type Credential struct {
	CredentialMeta
	Value   string `json:"value"`
	AuditID int64  `json:"audit_id,omitempty"`
}

type DeleteResult struct {
	Deleted bool `json:"deleted"`
}

type credentialExecOptions struct {
	Name       string
	ByID       bool
	Visibility string
	Command    []string
	Prefix     string
	Via        string
	InheritEnv []string
}

// Client calls the vault's HTTP API: POST <api>/api/<function> with the
// arguments as JSON and the API key in the Authorization header.
type Client struct {
	base string
	http *http.Client
}

type exitCodeError struct {
	code int
	err  error
}

func (e *exitCodeError) Error() string { return e.err.Error() }
func (e *exitCodeError) Unwrap() error { return e.err }

type apiError struct {
	StatusCode int
	Message    string
}

func (e *apiError) Error() string { return e.Message }

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		var exitErr *exitCodeError
		if errors.As(err, &exitErr) && exitErr.code != 0 {
			os.Exit(exitErr.code)
		}
		os.Exit(1)
	}
}

func run(args []string) error {
	if handled, err := handleHelpRequest(args); handled {
		return err
	}
	group := args[0]
	command := ""
	if len(args) > 1 {
		command = args[1]
	}
	rest := []string{}
	if len(args) > 2 {
		rest = args[2:]
	}

	switch group {
	case "apply-update":
		return runApplyUpdate(args[1:])
	case "--update", "update", "self-update":
		return runSelfUpdate(args[1:])
	case "version", "--version", "-v":
		fmt.Printf("whagons-dev %s\n", cliVersion)
		return nil
	case "setup":
		return runSetup(args[1:])
	case "daemon":
		return runDaemon(args[1:])
	case "startup":
		return runStartup(command, rest)
	case "auth":
		return runAuth(command, rest)
	case "skills":
		if command == "status" {
			return printSkillStatus()
		}
		if command == "adopt" {
			return runSkillsAdopt(rest)
		}
		return withClient(func(client *Client, apiKey string, _ Config) error {
			return runSkills(client, apiKey, command, rest)
		})
	case "audit":
		return withClient(func(client *Client, apiKey string, _ Config) error {
			return runAudit(client, apiKey, command, rest)
		})
	case "api-keys":
		return withClient(func(client *Client, apiKey string, _ Config) error {
			return runAPIKeys(client, apiKey, command, rest)
		})
	case "projects":
		return withClient(func(client *Client, apiKey string, _ Config) error {
			return runProjects(client, apiKey, command, rest)
		})
	case "roles":
		return withClient(func(client *Client, apiKey string, _ Config) error {
			return runRoles(client, apiKey, command, rest)
		})
	case "team":
		return withClient(func(client *Client, apiKey string, _ Config) error {
			return runTeam(client, apiKey, command, rest)
		})
	case "credentials":
		return withClient(func(client *Client, apiKey string, _ Config) error {
			return runCredentials(client, apiKey, command, rest)
		})
	case "board", "msg":
		if isLocalBoardCommand(command, rest) {
			config, _ := readConfig()
			return runBoard(nil, "", config, command, rest)
		}
		return withClient(func(client *Client, apiKey string, config Config) error {
			return runBoard(client, apiKey, config, command, rest)
		})
	default:
		usage()
		return fmt.Errorf("unknown command group: %s", group)
	}
}

func usage() {
	_ = printHelp(nil)
}

func runAuth(command string, args []string) error {
	switch command {
	case "login":
		fs := flag.NewFlagSet("auth login", flag.ContinueOnError)
		appURL := fs.String("app-url", "", "vault app URL")
		name := fs.String("name", "", "API key name for this machine (defaults to local hostname)")
		if err := fs.Parse(args); err != nil {
			return err
		}
		return browserLogin(*appURL, *name)
	case "status":
		config, _ := readConfig()
		apiKey := firstNonEmpty(envValue("API_KEY"), config.APIKey)
		if apiKey == "" {
			fmt.Println("Not logged in — run any command and the browser flow starts automatically.")
			return nil
		}
		prefix := apiKey
		if len(prefix) > 14 {
			prefix = prefix[:14]
		}
		apiURL, err := resolveAPIURL(config)
		if err != nil {
			return err
		}
		fmt.Printf("Logged in (vault %s, key %s...)\n", apiURL, prefix)
		return nil
	case "set-key":
		// Persists a key minted by a human in the vault UI. Agents cannot mint
		// keys themselves (no agent.apiKeys.create), but they can store one
		// they were handed.
		fs := flag.NewFlagSet("auth set-key", flag.ContinueOnError)
		valueStdin := fs.Bool("stdin", false, "read the API key from stdin")
		if err := fs.Parse(args); err != nil {
			return err
		}
		if !*valueStdin {
			return errors.New(`use --stdin so the key stays out of shell history: printf '%s' "$KEY" | whagons-dev auth set-key --stdin`)
		}
		data, err := readLimitedInput(os.Stdin, 4096, "API key")
		if err != nil {
			return err
		}
		apiKey := strings.TrimSpace(string(data))
		if apiKey == "" {
			return errors.New("no API key received on stdin")
		}
		config, _ := readConfig()
		apiURL, err := resolveAPIURL(config)
		if err != nil {
			return err
		}
		client, err := NewClient(apiURL)
		if err != nil {
			return err
		}
		defer client.Close()
		var verified DeleteResult
		if err := client.Query("agent.apiKeys.verify", map[string]any{"apiKey": apiKey}, &verified); err != nil {
			return fmt.Errorf("the vault rejected this API key: %v", err)
		}
		config.APIKey = apiKey
		config.AppURL = firstNonEmpty(config.AppURL, defaultAppURL)
		if err := writeConfig(config); err != nil {
			return err
		}
		fmt.Println("API key verified and saved to " + configPath())
		return nil
	case "logout":
		fs := flag.NewFlagSet("auth logout", flag.ContinueOnError)
		localOnly := fs.Bool("local-only", false, "clear local authentication without revoking the server key")
		if err := fs.Parse(args); err != nil {
			return err
		}
		config, _ := readConfig()
		apiKey := firstNonEmpty(envValue("API_KEY"), config.APIKey)
		if !*localOnly && apiKey != "" {
			client, err := clientForConfig(config)
			if err != nil {
				return fmt.Errorf("could not revoke the server key; local authentication was preserved: %w (use --local-only to clear it anyway)", err)
			}
			defer client.Close()
			var result DeleteResult
			if err := client.Mutation("agent.apiKeys.revokeSelf", map[string]any{"apiKey": apiKey}, &result); err != nil {
				return fmt.Errorf("could not revoke the server key; local authentication was preserved: %w (use --local-only to clear it anyway)", err)
			}
		}
		// Keep local skill ownership and startup preferences so logging out does
		// not orphan managed files or make safe pruning impossible after login.
		config.APIKey = ""
		if err := writeConfig(config); err != nil {
			return err
		}
		if *localOnly {
			fmt.Println("Local authentication cleared; the server key was not revoked.")
		} else {
			fmt.Println("Logged out and revoked the server key.")
		}
		return nil
	default:
		usage()
		return fmt.Errorf("unknown auth command: %s", command)
	}
}

func runSkills(client *Client, apiKey, command string, args []string) error {
	switch command {
	case "hide", "show":
		return changeDiscovery(client, apiKey, command, args)
	case "list":
		var skills []Skill
		if err := client.Query("agent.skills.list", map[string]any{"apiKey": apiKey}, &skills); err != nil {
			return err
		}
		projects := projectNames(client, apiKey)
		for _, skill := range skills {
			project := firstNonEmpty(projects[skill.ProjectID], skill.ProjectID, "-")
			fmt.Printf("%s\t%s\t%s\t%s\n", skill.Name, skill.ID, project, skill.Summary)
		}
		return nil
	case "report":
		return reportSkillFeedback(client, apiKey, args, stdinReader)
	case "feedback":
		return listSkillFeedback(client, apiKey, args)
	case "resolve":
		return resolveSkillFeedback(client, apiKey, args)
	case "move":
		return moveSkill(client, apiKey, args)
	case "get":
		fs := flag.NewFlagSet("skills get", flag.ContinueOnError)
		output := fs.String("output", "", "output file")
		dir := fs.String("dir", "", "export entry and resources to a new directory")
		file := fs.String("file", "", "select SKILL.md or one resource")
		if err := parseInterspersed(fs, args); err != nil {
			return err
		}
		if fs.NArg() < 1 {
			return errors.New("missing skill name or id")
		}
		skill, err := findSkill(client, apiKey, fs.Arg(0))
		if err != nil {
			return err
		}
		if *dir != "" {
			if *file != "" || *output != "" {
				return errors.New("--dir cannot be combined with --file or --output")
			}
			return exportSkill(*dir, skill.Content)
		}
		if *file != "" {
			files, err := splitSkill(skill.Content)
			if err != nil {
				return err
			}
			body, found := files[*file]
			if !found {
				return fmt.Errorf("skill file %q not found", *file)
			}
			skill.Content = body
		}
		if *output != "" {
			if err := os.WriteFile(*output, []byte(skill.Content), 0o644); err != nil {
				return err
			}
			fmt.Printf("Wrote %s\n", *output)
			return nil
		}
		fmt.Print(skill.Content)
		return nil
	case "copy":
		if len(args) < 1 {
			return errors.New("missing skill name or id")
		}
		skill, err := findSkill(client, apiKey, args[0])
		if err != nil {
			return err
		}
		if err := copyToClipboard(skill.Content); err != nil {
			return err
		}
		fmt.Printf("Copied %s\n", skill.Name)
		return nil
	case "publish", "upload":
		fs := flag.NewFlagSet("skills "+command, flag.ContinueOnError)
		name := fs.String("name", "", "skill name")
		id := fs.String("id", "", "skill id")
		summary := fs.String("summary", "", "skill summary")
		resolves := fs.String("resolves", "", "comma-separated feedback ids this publish fixes")
		project := fs.String("project", "", "project for a new skill (owner: also moves an existing one)")
		if err := parseInterspersed(fs, args); err != nil {
			return err
		}
		if fs.NArg() < 1 {
			return errors.New("missing SKILL.md file")
		}
		skill, err := publishSkillWith(client, apiKey, fs.Arg(0), *id, *name, *summary, publishOptions{Resolves: splitIDs(*resolves), Project: *project})
		if err != nil {
			return err
		}
		reportPublish(skill)
		return nil
	case "sync":
		root := "."
		if len(args) > 0 {
			root = args[0]
		}
		files, err := discoverSkillFiles(root)
		if err != nil {
			return err
		}
		for _, file := range files {
			skill, err := uploadSkill(client, apiKey, file, "", "", "")
			if err != nil {
				return err
			}
			reportUpload(skill)
		}
		fmt.Printf("Synced %d skills\n", len(files))
		return nil
	case "install":
		fs := flag.NewFlagSet("skills install", flag.ContinueOnError)
		targetValue := fs.String("targets", "all", "comma-separated targets: all, codex, t3, claude, antigravity, cursor, opencode, agents")
		if err := fs.Parse(args); err != nil {
			return err
		}
		targets, err := normalizeTargets([]string{*targetValue})
		if err != nil {
			return err
		}
		return installAndRememberSkills(client, apiKey, targets)
	case "update":
		config, _ := readConfig()
		migrated := migrateSkillTargets(&config)
		targets := config.SkillTargets
		if len(targets) == 0 {
			targets = []string{"agents"}
		}
		return installAndRememberSkillsAdopting(client, apiKey, targets, migrated)
	case "install-codex", "update-codex":
		fs := flag.NewFlagSet("skills "+command, flag.ContinueOnError)
		dir := fs.String("dir", "", "custom Codex skills directory (legacy override)")
		if err := fs.Parse(args); err != nil {
			return err
		}
		if *dir != "" {
			return installManagedSkillsToCustomDir(client, apiKey, *dir)
		}
		// Add the portable target; keep the other saved targets. Replacing the
		// saved list here used to drop Claude from every later sync.
		config, _ := readConfig()
		migrated := migrateSkillTargets(&config)
		return installAndRememberSkillsAdopting(client, apiKey, withTarget(config.SkillTargets, "agents"), migrated)
	case "delete":
		if len(args) < 1 {
			return errors.New("missing skill name or id")
		}
		skill, err := findSkill(client, apiKey, args[0])
		if err != nil {
			return err
		}
		var result DeleteResult
		if err := client.Mutation("agent.skills.delete", map[string]any{"apiKey": apiKey, "id": skill.ID}, &result); err != nil {
			return err
		}
		if result.Deleted {
			fmt.Printf("Deleted %s\n", skill.Name)
		} else {
			fmt.Printf("No skill deleted for %s\n", skill.Name)
		}
		return nil
	default:
		usage()
		return fmt.Errorf("unknown skills command: %s", command)
	}
}

func runAPIKeys(client *Client, apiKey, command string, args []string) error {
	switch command {
	case "list":
		var keys []APIKeyRecord
		if err := client.Query("agent.apiKeys.list", map[string]any{"apiKey": apiKey}, &keys); err != nil {
			return err
		}
		for _, key := range keys {
			status := "active"
			if key.RevokedAt != nil {
				status = "revoked"
			}
			fmt.Printf("%s\t%s\t%s...\t%s\n", key.ID, key.Name, key.Prefix, status)
		}
		return nil
	case "create":
		return errors.New("api-keys create was removed: an API key cannot mint new keys. Create keys from a Google session — run: whagons-dev auth login")
	case "revoke":
		if len(args) < 1 {
			return errors.New("missing API key id")
		}
		var result DeleteResult
		if err := client.Mutation("agent.apiKeys.revoke", map[string]any{"apiKey": apiKey, "id": args[0]}, &result); err != nil {
			return err
		}
		if result.Deleted {
			fmt.Printf("Revoked %s\n", args[0])
		} else {
			fmt.Printf("No active API key matched %s\n", args[0])
		}
		return nil
	default:
		usage()
		return fmt.Errorf("unknown api-keys command: %s", command)
	}
}

// parseInterspersed parses flags that appear before or after positional
// arguments, so "credentials set NAME --value-stdin" works the same as
// "credentials set --value-stdin NAME". The standard flag package stops at the
// first positional argument, which made the documented usage fail. Everything
// after "--" is treated as positional.
func parseInterspersed(fs *flag.FlagSet, args []string) error {
	var flags, positional []string
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			positional = append(positional, args[i+1:]...)
			break
		}
		if len(arg) < 2 || arg[0] != '-' {
			positional = append(positional, arg)
			continue
		}
		flags = append(flags, arg)
		name := strings.TrimLeft(arg, "-")
		if strings.Contains(name, "=") {
			continue
		}
		defined := fs.Lookup(name)
		if defined == nil {
			// Let fs.Parse report the unknown flag.
			continue
		}
		if boolFlag, ok := defined.Value.(interface{ IsBoolFlag() bool }); ok && boolFlag.IsBoolFlag() {
			continue
		}
		if i+1 < len(args) {
			i++
			flags = append(flags, args[i])
		}
	}
	return fs.Parse(append(flags, positional...))
}

func runCredentials(client *Client, apiKey, command string, args []string) error {
	switch command {
	case "list":
		fs := flag.NewFlagSet("credentials list", flag.ContinueOnError)
		visibility := fs.String("visibility", "", "personal or shared")
		if err := fs.Parse(args); err != nil {
			return err
		}
		params := map[string]any{"apiKey": apiKey}
		if *visibility != "" {
			params["visibility"] = *visibility
		}
		var credentials []CredentialMeta
		if err := client.Query("agent.credentials.list", params, &credentials); err != nil {
			return err
		}
		for _, credential := range credentials {
			fmt.Printf("%s\t%s\t%s", credential.Name, credential.ID, credential.Summary)
			if credential.Visibility != "" {
				fmt.Printf("\t%s", credential.Visibility)
			}
			fmt.Println()
		}
		return nil
	case "set":
		fs := flag.NewFlagSet("credentials set", flag.ContinueOnError)
		summary := fs.String("summary", "", "credential summary")
		valueStdin := fs.Bool("value-stdin", false, "read secret value from stdin")
		id := fs.String("id", "", "credential id")
		visibility := fs.String("visibility", "", "personal or shared")
		project := fs.String("project", "", "destination project for a shared credential")
		if err := parseInterspersed(fs, args); err != nil {
			return err
		}
		if fs.NArg() < 1 {
			return errors.New("missing credential name")
		}
		if !*valueStdin {
			return errors.New("use --value-stdin so secret values are not exposed in shell history")
		}
		value, err := readLimitedInput(os.Stdin, maxCredentialInputBytes, "credential")
		if err != nil {
			return err
		}
		params := map[string]any{
			"apiKey":  apiKey,
			"id":      *id,
			"name":    fs.Arg(0),
			"summary": *summary,
			"value":   string(value),
		}
		if *visibility != "" {
			params["visibility"] = *visibility
		}
		if *project != "" {
			params["project"] = *project
		}
		var meta CredentialMeta
		if err := client.Mutation("agent.credentials.save", params, &meta); err != nil {
			return err
		}
		fmt.Printf("Stored %s\n", meta.Name)
		return nil
	case "delete":
		if len(args) < 1 {
			return errors.New("missing credential id")
		}
		var result DeleteResult
		if err := client.Mutation("agent.credentials.delete", map[string]any{"apiKey": apiKey, "id": args[0]}, &result); err != nil {
			return err
		}
		if result.Deleted {
			fmt.Printf("Deleted %s\n", args[0])
		} else {
			fmt.Printf("No credential matched %s\n", args[0])
		}
		return nil
	case "exec":
		options, err := parseCredentialExec(args)
		if err != nil {
			return err
		}
		var credential Credential
		params := map[string]any{"apiKey": apiKey, "client": credentialExecClient()}
		if options.ByID {
			params["id"] = options.Name
		} else {
			params["name"] = options.Name
		}
		if options.Visibility != "" {
			params["visibility"] = options.Visibility
		}
		if err := client.Query("agent.credentials.get", params, &credential); err != nil {
			return err
		}
		childEnv, err := childEnvironment(options.InheritEnv)
		if err != nil {
			return err
		}
		cmd := exec.Command(options.Command[0], options.Command[1:]...)
		cmd.Stdin = os.Stdin
		cmd.Env = childEnv
		switch options.Via {
		case "file":
			path, cleanup, err := writeCredentialFile(credential.Value)
			if err != nil {
				return err
			}
			defer cleanup()
			prefix := sanitizeEnv(firstNonEmpty(options.Prefix, credential.Name))
			cmd.Env = append(cmd.Env, "WHAGONS_CREDENTIAL_FILE="+path, prefix+"_FILE="+path)
		case "stdin":
			cmd.Stdin = strings.NewReader(credential.Value)
		case "env":
			cmd.Env = append(cmd.Env, credentialEnv(credential.Name, credential.Value, options.Prefix)...)
		default:
			return fmt.Errorf("unsupported credential delivery mode %q", options.Via)
		}
		masked, err := runWithCredentialRedaction(cmd, credential.Value, os.Stdout, os.Stderr)
		if masked && credential.AuditID > 0 {
			client.reportCredentialMask(apiKey, credential.AuditID)
		}
		return err
	default:
		usage()
		return fmt.Errorf("unknown credentials command: %s", command)
	}
}

// envValue reads WHAGONS_DEV_<suffix>, falling back to the legacy
// WHAGONS_SKILLS_<suffix> name.
func envValue(suffix string) string {
	return firstNonEmpty(os.Getenv("WHAGONS_DEV_"+suffix), os.Getenv("WHAGONS_SKILLS_"+suffix))
}

func withClient(fn func(*Client, string, Config) error) error {
	config, _ := readConfig()
	apiKey := firstNonEmpty(envValue("API_KEY"), config.APIKey)
	if apiKey == "" {
		fmt.Fprintln(os.Stderr, "Not logged in — opening the Skills Vault in your browser to authorize this CLI...")
		if err := browserLogin("", ""); err != nil {
			return fmt.Errorf("browser login failed: %w (or set WHAGONS_DEV_API_KEY)", err)
		}
		config, _ = readConfig()
		apiKey = config.APIKey
		if apiKey == "" {
			return errors.New("not logged in. Run: whagons-dev auth login")
		}
	}
	client, err := clientForConfig(config)
	if err != nil {
		return err
	}
	defer client.Close()
	return fn(client, apiKey, config)
}

// resolveAPIURL picks the vault API endpoint: WHAGONS_DEV_API_URL, then the
// config's apiURL, then the origin of the vault app URL (WHAGONS_DEV_APP_URL,
// config appURL, or https://skills.whagons.com).
func resolveAPIURL(config Config) (string, error) {
	raw := firstNonEmpty(envValue("API_URL"), config.APIURL)
	if raw == "" {
		_, origin, err := validateAppURL(firstNonEmpty(envValue("APP_URL"), config.AppURL, defaultAppURL))
		if err != nil {
			return "", err
		}
		return origin, nil
	}
	return validateAPIURL(raw)
}

func clientForConfig(config Config) (*Client, error) {
	apiURL, err := resolveAPIURL(config)
	if err != nil {
		return nil, err
	}
	return NewClient(apiURL)
}

func NewClient(apiURL string) (*Client, error) {
	base, err := validateAPIURL(apiURL)
	if err != nil {
		return nil, err
	}
	return &Client{base: base, http: &http.Client{Timeout: 60 * time.Second}}, nil
}

func (c *Client) Close() {}

// Query and Mutation are the same HTTP call; the split mirrors the vault's
// function kinds and keeps call sites readable.
func (c *Client) Query(path string, args map[string]any, out any) error {
	return c.call(path, args, out)
}

func (c *Client) Mutation(path string, args map[string]any, out any) error {
	return c.call(path, args, out)
}

// call moves "apiKey" from the arguments into the Authorization header so the
// key never appears in a request body.
func (c *Client) call(path string, args map[string]any, out any) error {
	body := map[string]any{}
	apiKey := ""
	for key, value := range args {
		if key == "apiKey" {
			apiKey, _ = value.(string)
			continue
		}
		body[key] = value
	}
	payload, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequest(http.MethodPost, c.base+"/api/"+url.PathEscape(path), bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "whagons-dev/"+cliVersion)
	if apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(apiKey))
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	var envelope struct {
		Result json.RawMessage `json:"result"`
		Error  *string         `json:"error"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 8<<20)).Decode(&envelope); err != nil {
		return fmt.Errorf("vault returned HTTP %d without a JSON body", resp.StatusCode)
	}
	if envelope.Error != nil {
		return &apiError{StatusCode: resp.StatusCode, Message: *envelope.Error}
	}
	if resp.StatusCode/100 != 2 {
		return &apiError{StatusCode: resp.StatusCode, Message: fmt.Sprintf("vault returned HTTP %d", resp.StatusCode)}
	}
	if out == nil || len(envelope.Result) == 0 {
		return nil
	}
	return json.Unmarshal(envelope.Result, out)
}

func decodeResult(value any, out any) error {
	if out == nil {
		return nil
	}
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return json.Unmarshal(data, out)
}

type authCallbackPayload struct {
	APIKey string `json:"api_key"`
	State  string `json:"state"`
}

func defaultCLIName() string {
	if host, err := os.Hostname(); err == nil {
		if trimmed := strings.TrimSpace(host); trimmed != "" {
			return trimmed
		}
	}
	return "Whagons Dev CLI"
}

func browserLogin(appURL, cliName string) error {
	cliName = firstNonEmpty(strings.TrimSpace(cliName), defaultCLIName())
	config, _ := readConfig()
	appURL = firstNonEmpty(appURL, envValue("APP_URL"), config.AppURL, defaultAppURL)
	trustedAppURL, trustedOrigin, err := validateAppURL(appURL)
	if err != nil {
		return err
	}
	apiURL := ""
	if explicit := firstNonEmpty(envValue("API_URL"), config.APIURL); explicit != "" {
		if apiURL, err = validateAPIURL(explicit); err != nil {
			return err
		}
	}
	state, err := secureRandomID()
	if err != nil {
		return fmt.Errorf("generate authorization state: %w", err)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	defer listener.Close()
	resultCh := make(chan Config, 1)
	server := &http.Server{
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       15 * time.Second,
	}
	server.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Access-Control-Allow-Origin", trustedOrigin)
		w.Header().Set("Vary", "Origin")
		w.Header().Set("Access-Control-Allow-Methods", "POST, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
		w.Header().Set("Access-Control-Allow-Private-Network", "true")
		if r.URL.Path != "/callback" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Origin") != trustedOrigin {
			http.Error(w, "origin mismatch", http.StatusForbidden)
			return
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "POST, OPTIONS")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if !strings.HasPrefix(strings.ToLower(r.Header.Get("Content-Type")), "application/json") {
			http.Error(w, "content type must be application/json", http.StatusUnsupportedMediaType)
			return
		}
		var payload authCallbackPayload
		decoder := json.NewDecoder(io.LimitReader(r.Body, 64<<10))
		decoder.DisallowUnknownFields()
		if err := decoder.Decode(&payload); err != nil {
			http.Error(w, "invalid payload", http.StatusBadRequest)
			return
		}
		// A wrong state or missing key is a stray request, not the vault;
		// reject it and keep waiting for the real callback.
		if payload.State != state {
			http.Error(w, "state mismatch", http.StatusBadRequest)
			return
		}
		if payload.APIKey == "" {
			http.Error(w, "missing api key", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		fmt.Fprint(w, `<!doctype html><meta charset="utf-8"><title>whagons-dev authorized</title>
<body style="font-family:system-ui;background:#0b1117;color:#f7fffb;display:grid;place-items:center;height:100vh;margin:0">
<div style="text-align:center"><h1 style="margin:0 0 8px">whagons-dev is authorized</h1>
<p style="color:#9db3aa;margin:0">You can close this tab and return to your terminal.</p></div></body>`)
		select {
		case resultCh <- configWithAuthorization(config, payload.APIKey, trustedAppURL, apiURL):
		default:
		}
	})
	go func() {
		_ = server.Serve(listener)
	}()
	callback := "http://" + listener.Addr().String() + "/callback"
	loginURL, err := url.Parse(trustedAppURL)
	if err != nil {
		return err
	}
	q := loginURL.Query()
	q.Set("cli_callback", callback)
	q.Set("cli_state", state)
	q.Set("cli_name", cliName)
	loginURL.RawQuery = q.Encode()
	fmt.Printf("Opening browser: %s\n", loginURL.String())
	fmt.Println("Sign in with Google, then click \"Authorize CLI\" for one year of access.")
	if err := openBrowser(loginURL.String()); err != nil {
		fmt.Printf("Open this URL manually: %s\n", loginURL.String())
	}
	select {
	case result := <-resultCh:
		shutdownHTTPServer(server)
		client, err := clientForConfig(result)
		if err != nil {
			return fmt.Errorf("verify authorized key: %w", err)
		}
		var verified DeleteResult
		err = client.Query("agent.apiKeys.verify", map[string]any{"apiKey": result.APIKey}, &verified)
		client.Close()
		if err != nil {
			return fmt.Errorf("the vault rejected the authorized key: %w", err)
		}
		if err := writeConfig(result); err != nil {
			return err
		}
		fmt.Println("Logged in. API key saved to " + configPath())
		return nil
	case <-time.After(5 * time.Minute):
		shutdownHTTPServer(server)
		return errors.New("timed out waiting for browser authorization")
	}
}

func readConfig() (Config, error) {
	data, err := readPrivateFile(configPath(), 1<<20)
	if err != nil {
		// Fall back to the config written by the old whagons-skills CLI so an
		// upgrade does not force a re-login.
		legacy, legacyErr := readPrivateFile(legacyConfigPath(), 1<<20)
		if legacyErr != nil {
			return Config{}, err
		}
		data = legacy
	}
	var config Config
	if err := json.Unmarshal(data, &config); err != nil {
		return Config{}, err
	}
	// Configs written for the Gonvex backend carry wsURL/project; they are
	// ignored (the vault API lives at the app origin) and dropped on the next
	// write.
	return config, nil
}

func writeConfig(config Config) error {
	path := configPath()
	dir := filepath.Dir(path)
	_, statErr := os.Stat(dir)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if os.IsNotExist(statErr) || filepath.Base(dir) == ".whagons-dev" {
		if err := os.Chmod(dir, 0o700); err != nil {
			return err
		}
	}
	data, err := json.MarshalIndent(config, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return writePrivateFile(path, data)
}

func readPrivateFile(path string, maxBytes int64) ([]byte, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return nil, fmt.Errorf("refusing non-regular private file: %s", path)
	}
	if info.Size() > maxBytes {
		return nil, fmt.Errorf("private file is too large: %s", path)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		if err := os.Chmod(path, 0o600); err != nil {
			return nil, fmt.Errorf("secure private file permissions: %w", err)
		}
	}
	return readRegularFile(path, maxBytes)
}

func writePrivateFile(path string, data []byte) error {
	if info, err := os.Lstat(path); err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return fmt.Errorf("refusing non-regular private file: %s", path)
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	temp, err := os.CreateTemp(filepath.Dir(path), ".config-*")
	if err != nil {
		return err
	}
	tempPath := temp.Name()
	defer os.Remove(tempPath)
	if err := temp.Chmod(0o600); err != nil {
		temp.Close()
		return err
	}
	if _, err := temp.Write(data); err != nil {
		temp.Close()
		return err
	}
	if err := temp.Sync(); err != nil {
		temp.Close()
		return err
	}
	if err := temp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tempPath, path); err != nil {
		return err
	}
	return os.Chmod(path, 0o600)
}

func configPath() string {
	if path := envValue("CONFIG"); path != "" {
		return path
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ".whagons-dev-config.json"
	}
	return filepath.Join(home, ".whagons-dev", "config.json")
}

func legacyConfigPath() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ".whagons-skills-config.json"
	}
	return filepath.Join(home, ".whagons-skills", "config.json")
}

func validateAppURL(rawURL string) (string, string, error) {
	u, err := url.Parse(rawURL)
	if err != nil || u.Host == "" || u.User != nil {
		return "", "", errors.New("vault app URL must be an absolute URL without user information")
	}
	if u.Scheme != "https" && !(u.Scheme == "http" && isLoopbackHost(u.Hostname())) {
		return "", "", errors.New("vault app URL must use HTTPS (HTTP is allowed only for loopback development)")
	}
	u.Fragment = ""
	return u.String(), u.Scheme + "://" + u.Host, nil
}

// validateAPIURL returns the endpoint without a trailing slash, query or
// fragment. HTTPS is required except for loopback development.
func validateAPIURL(rawURL string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.Host == "" || u.User != nil {
		return "", errors.New("vault API URL must be an absolute URL without user information")
	}
	if u.Scheme != "https" && !(u.Scheme == "http" && isLoopbackHost(u.Hostname())) {
		return "", errors.New("vault API URL must use HTTPS (HTTP is allowed only for loopback development)")
	}
	return u.Scheme + "://" + u.Host + strings.TrimSuffix(u.Path, "/"), nil
}

func isLoopbackHost(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func shutdownHTTPServer(server *http.Server) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_ = server.Shutdown(ctx)
}

// findSkill resolves a name or id to the full skill, including content.
// agent.skills.get matches on either id or (case-insensitive) name, so the
// same value is passed as both.
func findSkill(client *Client, apiKey, nameOrID string) (Skill, error) {
	var skill Skill
	err := client.Query("agent.skills.get", map[string]any{"apiKey": apiKey, "id": nameOrID, "name": nameOrID}, &skill)
	if err != nil {
		return Skill{}, fmt.Errorf("skill not found: %s (%v)", nameOrID, err)
	}
	return skill, nil
}

func readRegularFile(path string, maxBytes int64) ([]byte, error) {
	before, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if before.Mode()&os.ModeSymlink != 0 || !before.Mode().IsRegular() {
		return nil, fmt.Errorf("refusing non-regular file: %s", path)
	}
	if before.Size() > maxBytes {
		return nil, fmt.Errorf("file exceeds %d-byte limit: %s", maxBytes, path)
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	after, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !after.Mode().IsRegular() || !os.SameFile(before, after) {
		return nil, fmt.Errorf("file changed while opening: %s", path)
	}
	data, err := io.ReadAll(io.LimitReader(file, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("file exceeds %d-byte limit: %s", maxBytes, path)
	}
	return data, nil
}

func readLimitedInput(reader io.Reader, maxBytes int64, label string) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(reader, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("%s input exceeds the %d-byte limit", label, maxBytes)
	}
	return data, nil
}

func ensureSafeDirectory(path string, mode os.FileMode) error {
	info, err := os.Lstat(path)
	if err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return fmt.Errorf("refusing non-directory path: %s", path)
		}
		return nil
	}
	if !os.IsNotExist(err) {
		return err
	}
	return os.MkdirAll(path, mode)
}

func writeRegularFile(path string, data []byte, mode os.FileMode) error {
	if info, err := os.Lstat(path); err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return fmt.Errorf("refusing non-regular output file: %s", path)
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	temp, err := os.CreateTemp(filepath.Dir(path), writeTempPrefix+"*")
	if err != nil {
		return err
	}
	tempPath := temp.Name()
	defer os.Remove(tempPath)
	if err := temp.Chmod(mode); err != nil {
		temp.Close()
		return err
	}
	if _, err := temp.Write(data); err != nil {
		temp.Close()
		return err
	}
	if err := temp.Close(); err != nil {
		return err
	}
	return replaceFile(tempPath, path)
}

const writeTempPrefix = ".skill-"

// replaceWait bounds how long a replace waits for readers on Windows.
var replaceWait = 5 * time.Second

// replaceFile renames source over destination. Windows refuses to replace a
// file another process holds open without FILE_SHARE_DELETE, which is how
// most agents read SKILL.md, so the daemon retries until the reader closes it
// instead of failing the sync.
func replaceFile(source, destination string) error {
	deadline := time.Now().Add(replaceWait)
	for {
		err := os.Rename(source, destination)
		if err == nil || runtime.GOOS != "windows" || time.Now().After(deadline) {
			return err
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func uploadSkill(client *Client, apiKey, path, id, name, summary string) (Skill, error) {
	content, err := publishSource(path)
	if err != nil {
		return Skill{}, err
	}
	metadataName, metadataSummary := parseFrontmatter(content, filepath.Base(filepath.Dir(path)))
	name = firstNonEmpty(name, metadataName)
	summary = firstNonEmpty(summary, metadataSummary)
	if id == "" {
		var skills []Skill
		if err := client.Query("agent.skills.list", map[string]any{"apiKey": apiKey}, &skills); err != nil {
			return Skill{}, err
		}
		for _, skill := range skills {
			if strings.EqualFold(skill.Name, name) {
				id = skill.ID
				break
			}
		}
	}
	if id == "" {
		id = "cloud-" + name
	}
	var skill Skill
	err = client.Mutation("agent.skills.upload", map[string]any{"apiKey": apiKey, "id": id, "name": name, "summary": summary, "content": content}, &skill)
	return skill, err
}

// reportUpload prints the result of an upload. Agent uploads are saved with
// approved=false, and agent reads (skills list / skills get) return only
// approved skills, so an unapproved upload is invisible to the CLI that just
// wrote it. Say so explicitly rather than printing a bare success line.
func reportUpload(skill Skill) {
	if skill.Approved {
		fmt.Printf("Uploaded %s\n", skill.Name)
		return
	}
	config, _ := readConfig()
	appURL := firstNonEmpty(envValue("APP_URL"), config.AppURL, defaultAppURL)
	fmt.Printf("Uploaded %s (PENDING APPROVAL)\n", skill.Name)
	fmt.Printf("  Agent-uploaded skills require workspace owner approval before they\n")
	fmt.Printf("  become visible to 'skills list', 'skills get', and 'skills install'.\n")
	fmt.Printf("  Approve it at %s\n", appURL)
	fmt.Printf("  Note: re-uploading an already approved skill resets its approval,\n")
	fmt.Printf("  which removes it from the workspace listing until re-approved.\n")
}

func discoverSkillFiles(root string) ([]string, error) {
	var files []string
	err := filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() && (strings.HasPrefix(entry.Name(), ".") || entry.Name() == "node_modules") && path != root {
			return filepath.SkipDir
		}
		if entry.Type()&os.ModeSymlink != 0 {
			if entry.Name() == "SKILL.md" {
				return fmt.Errorf("refusing symlinked skill file: %s", path)
			}
			return nil
		}
		if !entry.IsDir() && entry.Name() == "SKILL.md" {
			info, infoErr := entry.Info()
			if infoErr != nil {
				return infoErr
			}
			if !info.Mode().IsRegular() || info.Size() > maxSkillBytes {
				return fmt.Errorf("skill file must be regular and at most %d bytes: %s", maxSkillBytes, path)
			}
			files = append(files, path)
		}
		return nil
	})
	sort.Strings(files)
	return files, err
}

var pathReplace = regexp.MustCompile(`[^A-Za-z0-9._-]+`)

func safePathName(value string) string {
	value = strings.ToLower(strings.TrimSpace(value))
	value = pathReplace.ReplaceAllString(value, "-")
	value = strings.Trim(value, "-.")
	return value
}

func parseFrontmatter(content, fallbackName string) (string, string) {
	fields := map[string]string{}
	scanner := bufio.NewScanner(strings.NewReader(content))
	if !scanner.Scan() || strings.TrimSpace(scanner.Text()) != "---" {
		return fallbackName, ""
	}
	for scanner.Scan() {
		line := scanner.Text()
		if strings.TrimSpace(line) == "---" {
			break
		}
		parts := strings.SplitN(line, ":", 2)
		if len(parts) == 2 {
			fields[strings.TrimSpace(parts[0])] = strings.Trim(strings.TrimSpace(parts[1]), `"'`)
		}
	}
	return firstNonEmpty(fields["name"], fallbackName), fields["description"]
}

func copyToClipboard(value string) error {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("pbcopy")
	case "linux":
		if _, err := exec.LookPath("wl-copy"); err == nil {
			cmd = exec.Command("wl-copy")
		} else {
			cmd = exec.Command("xclip", "-selection", "clipboard")
		}
	case "windows":
		cmd = exec.Command("clip")
	default:
		return fmt.Errorf("clipboard unsupported on %s", runtime.GOOS)
	}
	cmd.Stdin = strings.NewReader(value)
	return cmd.Run()
}

func parseCredentialExec(args []string) (credentialExecOptions, error) {
	var options credentialExecOptions
	if len(args) == 0 {
		return options, errors.New("usage: whagons-dev credentials exec <name-or-id> [--by-id] [--visibility personal|shared] [--via file|stdin|env] [--prefix PREFIX] [--inherit-env NAME[,NAME...]] -- <command> [args...]")
	}
	options.Name = args[0]
	options.Via = "file"
	sep := -1
	for i := 1; i < len(args); i++ {
		if args[i] == "--" {
			sep = i
			break
		}
		switch args[i] {
		case "--by-id":
			options.ByID = true
		case "--prefix", "--via", "--inherit-env", "--visibility":
			if i+1 >= len(args) {
				return options, fmt.Errorf("%s requires a value", args[i])
			}
			value := args[i+1]
			switch args[i] {
			case "--prefix":
				options.Prefix = value
			case "--via":
				options.Via = strings.ToLower(value)
			case "--visibility":
				options.Visibility = value
			case "--inherit-env":
				for _, name := range strings.Split(value, ",") {
					if name = strings.TrimSpace(name); name != "" {
						options.InheritEnv = append(options.InheritEnv, name)
					}
				}
			}
			i++
		default:
			return options, fmt.Errorf("unknown credentials exec option: %s", args[i])
		}
	}
	if sep == -1 || sep+1 >= len(args) {
		return options, errors.New("usage: whagons-dev credentials exec <name-or-id> [--by-id] [--visibility personal|shared] [--via file|stdin|env] [--prefix PREFIX] [--inherit-env NAME[,NAME...]] -- <command> [args...]")
	}
	if options.Name == "" {
		return options, errors.New("credential name is required")
	}
	if options.Via != "file" && options.Via != "stdin" && options.Via != "env" {
		return options, errors.New("--via must be one of file, stdin, or env")
	}
	options.Command = args[sep+1:]
	return options, nil
}

func credentialEnv(name, value, explicitPrefix string) []string {
	prefix := sanitizeEnv(firstNonEmpty(explicitPrefix, name))
	env := map[string]string{}
	var parsed any
	if json.Unmarshal([]byte(value), &parsed) == nil {
		if object, ok := parsed.(map[string]any); ok {
			flattenEnv(env, prefix, "", object)
			env[prefix+"_JSON"] = value
			return envPairs(env)
		}
	}
	env[prefix+"_VALUE"] = value
	return envPairs(env)
}

var safeInheritedEnvironment = map[string]bool{
	"COMSPEC": true, "HOME": true, "LANG": true, "LOGNAME": true,
	"PATH": true, "PATHEXT": true, "SHELL": true, "SYSTEMROOT": true,
	"TEMP": true, "TERM": true, "TMP": true, "TMPDIR": true,
	"USER": true, "WINDIR": true,
}

var environmentName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
var sensitiveEnvironmentName = regexp.MustCompile(`(?i)(API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_?KEY|AUTH)`)

func childEnvironment(explicit []string) ([]string, error) {
	wanted := make(map[string]bool, len(safeInheritedEnvironment)+len(explicit))
	for name := range safeInheritedEnvironment {
		wanted[name] = true
	}
	for _, name := range explicit {
		if !environmentName.MatchString(name) {
			return nil, fmt.Errorf("invalid environment variable name %q", name)
		}
		if sensitiveEnvironmentName.MatchString(name) {
			return nil, fmt.Errorf("refusing to inherit sensitive environment variable %s; pass required secrets through a separate credential", name)
		}
		wanted[strings.ToUpper(name)] = true
	}

	env := make(map[string]string)
	for _, pair := range os.Environ() {
		name, value, found := strings.Cut(pair, "=")
		if !found {
			continue
		}
		upper := strings.ToUpper(name)
		if wanted[upper] || strings.HasPrefix(upper, "LC_") {
			env[name] = value
		}
	}
	return envPairs(env), nil
}

func writeCredentialFile(value string) (string, func(), error) {
	file, err := os.CreateTemp("", "whagons-credential-*")
	if err != nil {
		return "", nil, err
	}
	path := file.Name()
	cleanup := func() {
		_ = os.Remove(path)
	}
	if err := file.Chmod(0o600); err != nil {
		file.Close()
		cleanup()
		return "", nil, err
	}
	if _, err := io.WriteString(file, value); err != nil {
		file.Close()
		cleanup()
		return "", nil, err
	}
	if err := file.Close(); err != nil {
		cleanup()
		return "", nil, err
	}
	return path, cleanup, nil
}

func flattenEnv(env map[string]string, prefix, path string, value any) {
	if object, ok := value.(map[string]any); ok {
		for key, nested := range object {
			next := key
			if path != "" {
				next = path + "_" + key
			}
			flattenEnv(env, prefix, next, nested)
		}
		return
	}
	key := prefix + "_" + sanitizeEnv(firstNonEmpty(path, "VALUE"))
	switch typed := value.(type) {
	case string:
		env[key] = typed
	default:
		data, _ := json.Marshal(typed)
		env[key] = string(data)
	}
}

func envPairs(env map[string]string) []string {
	keys := make([]string, 0, len(env))
	for key := range env {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	pairs := make([]string, 0, len(keys))
	for _, key := range keys {
		pairs = append(pairs, key+"="+env[key])
	}
	return pairs
}

var envReplace = regexp.MustCompile(`[^A-Za-z0-9]+`)

func sanitizeEnv(value string) string {
	value = envReplace.ReplaceAllString(value, "_")
	value = strings.Trim(value, "_")
	if value == "" {
		value = "CREDENTIAL"
	}
	return strings.ToUpper(value)
}

func openBrowser(rawURL string) error {
	switch runtime.GOOS {
	case "darwin":
		return exec.Command("open", rawURL).Start()
	case "windows":
		return exec.Command("cmd", "/c", "start", "", rawURL).Start()
	default:
		return exec.Command("xdg-open", rawURL).Start()
	}
}

func randomID() string {
	id, err := secureRandomID()
	if err == nil {
		return id
	}
	return fmt.Sprintf("id_%d", time.Now().UnixNano())
}

func secureRandomID() (string, error) {
	var buf [18]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf[:]), nil
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return value
		}
	}
	return ""
}

func prettyJSON(value any) string {
	var buf bytes.Buffer
	encoder := json.NewEncoder(&buf)
	encoder.SetIndent("", "  ")
	_ = encoder.Encode(value)
	return strings.TrimSpace(buf.String())
}
