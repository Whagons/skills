package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"
)

// Projects group skills and credentials; a role can grant a whole project.
type Project struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	Personal        bool   `json:"personal"`
	SkillCount      int    `json:"skill_count"`
	CredentialCount int    `json:"credential_count"`
}

// Feedback is a report that a skill is wrong, outdated or unclear.
type Feedback struct {
	ID            string  `json:"id"`
	SkillID       string  `json:"skill_id"`
	SkillName     string  `json:"skill_name"`
	Kind          string  `json:"kind"`
	Body          string  `json:"body"`
	Status        string  `json:"status"`
	Author        string  `json:"author"`
	SkillRevision string  `json:"skill_revision"`
	CreatedAt     string  `json:"created_at"`
	ResolvedAt    *string `json:"resolved_at"`
	ResolvedBy    *string `json:"resolved_by"`
	Note          string  `json:"note"`
}

const maxFeedbackChars = 4000

var feedbackKinds = []string{"wrong", "outdated", "unclear", "other"}

func runProjects(client *Client, apiKey, command string, args []string) error {
	switch command {
	case "list", "":
		projects, err := listProjects(client, apiKey)
		if err != nil {
			return err
		}
		for _, project := range projects {
			label := project.Name
			if project.Personal {
				label += " (personal)"
			}
			fmt.Printf("%s\t%s\t%d skills\t%d credentials\n", label, project.ID, project.SkillCount, project.CredentialCount)
		}
		return nil
	default:
		usage()
		return fmt.Errorf("unknown projects command: %s", command)
	}
}

func listProjects(client *Client, apiKey string) ([]Project, error) {
	var projects []Project
	err := client.Query("projects.list", map[string]any{"apiKey": apiKey}, &projects)
	return projects, err
}

// projectNames maps project IDs to names; empty when the vault predates
// projects, so listing still works against an older server.
func projectNames(client *Client, apiKey string) map[string]string {
	names := map[string]string{}
	projects, err := listProjects(client, apiKey)
	if err != nil {
		return names
	}
	for _, project := range projects {
		names[project.ID] = project.Name
	}
	return names
}

// feedbackText joins the text arguments, or reads stdin when the only
// argument is "-".
func feedbackText(args []string, stdin io.Reader) (string, error) {
	var text string
	if len(args) == 1 && args[0] == "-" {
		data, err := readLimitedInput(stdin, maxFeedbackChars*4, "feedback")
		if err != nil {
			return "", err
		}
		text = string(data)
	} else {
		text = strings.Join(args, " ")
	}
	text = strings.TrimSpace(text)
	if text == "" {
		return "", errors.New("describe what is wrong and the evidence (text arguments, or - to read stdin)")
	}
	if len([]rune(text)) > maxFeedbackChars {
		return "", fmt.Errorf("feedback is limited to %d characters", maxFeedbackChars)
	}
	return text, nil
}

func reportSkillFeedback(client *Client, apiKey string, args []string, stdin io.Reader) error {
	fs := flag.NewFlagSet("skills report", flag.ContinueOnError)
	kind := fs.String("kind", "wrong", "wrong, outdated, unclear or other")
	if err := parseInterspersed(fs, args); err != nil {
		return err
	}
	if fs.NArg() < 2 {
		return errors.New("usage: whagons-dev skills report <name> [--kind wrong|outdated|unclear|other] <text...> (or - to read stdin)")
	}
	value := strings.ToLower(strings.TrimSpace(*kind))
	valid := false
	for _, known := range feedbackKinds {
		valid = valid || value == known
	}
	if !valid {
		return fmt.Errorf("--kind must be one of %s", strings.Join(feedbackKinds, ", "))
	}
	body, err := feedbackText(fs.Args()[1:], stdin)
	if err != nil {
		return err
	}
	var report Feedback
	if err := client.Mutation("feedback.report", map[string]any{"apiKey": apiKey, "skill": fs.Arg(0), "kind": value, "body": body}, &report); err != nil {
		return err
	}
	fmt.Printf("Reported %s on %s (%s). The skill's maintainers see it in the vault and in 'whagons-dev skills feedback'.\n", report.Kind, report.SkillName, report.ID)
	return nil
}

func listSkillFeedback(client *Client, apiKey string, args []string) error {
	fs := flag.NewFlagSet("skills feedback", flag.ContinueOnError)
	skill := fs.String("skill", "", "only this skill (name or id)")
	all := fs.Bool("all", false, "include fixed and dismissed reports")
	if err := parseInterspersed(fs, args); err != nil {
		return err
	}
	request := map[string]any{"apiKey": apiKey}
	if *skill != "" {
		request["skill"] = *skill
	}
	if *all {
		request["status"] = "all"
	}
	var reports []Feedback
	if err := client.Query("feedback.list", request, &reports); err != nil {
		return err
	}
	if len(reports) == 0 {
		if *all {
			fmt.Println("No feedback.")
		} else {
			fmt.Println("No open feedback.")
		}
		return nil
	}
	for _, report := range reports {
		fmt.Printf("%s\t%s\t%s\t%s\t%s\t%s\n", report.ID, report.Status, report.Kind, report.SkillName, report.CreatedAt, report.Author)
		for _, line := range strings.Split(report.Body, "\n") {
			fmt.Printf("    %s\n", line)
		}
		if report.Note != "" {
			fmt.Printf("    note: %s\n", report.Note)
		}
	}
	return nil
}

func resolveSkillFeedback(client *Client, apiKey string, args []string) error {
	fs := flag.NewFlagSet("skills resolve", flag.ContinueOnError)
	dismiss := fs.Bool("dismiss", false, "dismiss instead of marking fixed")
	note := fs.String("note", "", "what was done")
	if err := parseInterspersed(fs, args); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return errors.New("usage: whagons-dev skills resolve <id> [--dismiss] [--note TEXT]")
	}
	status := "fixed"
	if *dismiss {
		status = "dismissed"
	}
	var report Feedback
	if err := client.Mutation("feedback.resolve", map[string]any{"apiKey": apiKey, "id": fs.Arg(0), "status": status, "note": *note}, &report); err != nil {
		return err
	}
	fmt.Printf("Marked %s %s on %s\n", report.ID, report.Status, report.SkillName)
	return nil
}

func moveSkill(client *Client, apiKey string, args []string) error {
	if len(args) < 2 {
		return errors.New("usage: whagons-dev skills move <skill> <project>")
	}
	var skill Skill
	if err := client.Mutation("skills.move", map[string]any{"apiKey": apiKey, "id": args[0], "project": args[1]}, &skill); err != nil {
		return err
	}
	fmt.Printf("Moved %s to %s\n", skill.Name, args[1])
	return nil
}

func splitIDs(value string) []string {
	var ids []string
	for _, part := range strings.Split(value, ",") {
		if part = strings.TrimSpace(part); part != "" {
			ids = append(ids, part)
		}
	}
	return ids
}

var stdinReader io.Reader = os.Stdin
