package main

import (
	"errors"
	"flag"
	"fmt"
	"sort"
	"strings"
)

// AccessRole mirrors shared/vault-api.ts AccessRole.
type AccessRole struct {
	ID             string   `json:"id"`
	Name           string   `json:"name"`
	Description    string   `json:"description"`
	Scopes         []string `json:"scopes"`
	AllSkills      bool     `json:"all_skills"`
	SkillIDs       []string `json:"skill_ids"`
	AllCredentials bool     `json:"all_credentials"`
	CredentialIDs  []string `json:"credential_ids"`
	ProjectIDs     []string `json:"project_ids"`
}

// AccessState is returned by access.state.
type AccessState struct {
	Role        AccessRole        `json:"role"`
	Roles       []AccessRole      `json:"roles"`
	Assignments map[string]string `json:"assignments"`
}

// TeamMember is returned by team.list and team.invite.
type TeamMember struct {
	ID        string `json:"id"`
	Email     string `json:"email"`
	CreatedAt string `json:"created_at"`
	Status    string `json:"status"`
}

// multiFlag collects repeatable and/or comma-separated flag values.
type multiFlag []string

func (m *multiFlag) String() string {
	return strings.Join(*m, ",")
}

func (m *multiFlag) Set(value string) error {
	for _, part := range strings.Split(value, ",") {
		if trimmed := strings.TrimSpace(part); trimmed != "" {
			*m = append(*m, trimmed)
		}
	}
	return nil
}

func runRoles(client *Client, apiKey, command string, args []string) error {
	switch command {
	case "list", "":
		return listRolesCLI(client, apiKey)
	case "show", "get":
		return showRoleCLI(client, apiKey, args)
	case "create":
		return createRoleCLI(client, apiKey, args)
	case "grant":
		return updateRoleGrantsCLI(client, apiKey, args, true)
	case "revoke":
		return updateRoleGrantsCLI(client, apiKey, args, false)
	case "delete":
		return deleteRoleCLI(client, apiKey, args)
	default:
		usage()
		return fmt.Errorf("unknown roles command: %s", command)
	}
}

func runTeam(client *Client, apiKey, command string, args []string) error {
	switch command {
	case "list", "":
		return listTeamCLI(client, apiKey)
	case "invite":
		return inviteTeamCLI(client, apiKey, args)
	case "assign":
		return assignTeamRoleCLI(client, apiKey, args)
	case "remove":
		return removeTeamMemberCLI(client, apiKey, args)
	default:
		usage()
		return fmt.Errorf("unknown team command: %s", command)
	}
}

func fetchAccessState(client *Client, apiKey string) (AccessState, error) {
	var state AccessState
	err := client.Query("access.state", map[string]any{"apiKey": apiKey}, &state)
	return state, err
}

func fetchTeamList(client *Client, apiKey string) ([]TeamMember, error) {
	var members []TeamMember
	err := client.Query("team.list", map[string]any{"apiKey": apiKey}, &members)
	return members, err
}

func listRolesCLI(client *Client, apiKey string) error {
	state, err := fetchAccessState(client, apiKey)
	if err != nil {
		return err
	}
	if len(state.Roles) == 0 {
		// Non-owner members (or narrow keys without keys:read) only see their own effective role.
		printRoleDetails(state.Role, nil, nil, nil, nil)
		return nil
	}
	counts := map[string]int{}
	for _, roleID := range state.Assignments {
		counts[roleID]++
	}
	for _, role := range state.Roles {
		scopes := strings.Join(role.Scopes, ",")
		if scopes == "" {
			scopes = "none"
		}
		fmt.Printf("%s\t%s\t%d members\t%s\t%s\n", role.Name, role.ID, counts[role.ID], scopes, summarizeRoleGrants(role))
	}
	return nil
}

func showRoleCLI(client *Client, apiKey string, args []string) error {
	state, err := fetchAccessState(client, apiKey)
	if err != nil {
		return err
	}
	var role AccessRole
	if len(args) == 0 {
		role = state.Role
	} else {
		if len(state.Roles) == 0 {
			return errors.New("only a workspace owner key with keys:read can inspect other roles")
		}
		found, err := resolveRole(state.Roles, args[0])
		if err != nil {
			return err
		}
		role = found
	}

	projLabels := map[string]string{}
	if projects, err := listProjects(client, apiKey); err == nil {
		for _, p := range projects {
			projLabels[p.ID] = p.Name
		}
	}
	skillLabels := map[string]string{}
	var skills []Skill
	if err := client.Query("agent.skills.list", map[string]any{"apiKey": apiKey}, &skills); err == nil {
		for _, sk := range skills {
			skillLabels[sk.ID] = sk.Name
		}
	}
	credLabels := map[string]string{}
	var creds []CredentialMeta
	if err := client.Query("agent.credentials.list", map[string]any{"apiKey": apiKey}, &creds); err == nil {
		for _, c := range creds {
			credLabels[c.ID] = c.Name
		}
	}
	var assigned []TeamMember
	if len(state.Roles) > 0 {
		if members, err := fetchTeamList(client, apiKey); err == nil {
			for _, m := range members {
				if state.Assignments[m.ID] == role.ID {
					assigned = append(assigned, m)
				}
			}
		}
	}

	printRoleDetails(role, projLabels, skillLabels, credLabels, assigned)
	return nil
}

func printRoleDetails(role AccessRole, projLabels, skillLabels, credLabels map[string]string, members []TeamMember) {
	fmt.Printf("Role: %s (%s)\n", role.Name, role.ID)
	if strings.TrimSpace(role.Description) != "" {
		fmt.Printf("Description: %s\n", role.Description)
	}
	scopes := "none"
	if len(role.Scopes) > 0 {
		scopes = strings.Join(role.Scopes, ", ")
	}
	fmt.Printf("Scopes: %s\n", scopes)
	fmt.Printf("All skills: %t\n", role.AllSkills)
	fmt.Printf("All credentials: %t\n", role.AllCredentials)
	fmt.Printf("Projects: %s\n", formatLabeledIDs(role.ProjectIDs, projLabels))
	fmt.Printf("Skills: %s\n", formatLabeledIDs(role.SkillIDs, skillLabels))
	fmt.Printf("Credentials: %s\n", formatLabeledIDs(role.CredentialIDs, credLabels))
	if members != nil {
		if len(members) == 0 {
			fmt.Println("Members: none")
		} else {
			parts := make([]string, 0, len(members))
			for _, m := range members {
				parts = append(parts, fmt.Sprintf("%s (%s)", m.Email, m.Status))
			}
			fmt.Printf("Members: %s\n", strings.Join(parts, ", "))
		}
	}
}

func formatLabeledIDs(ids []string, labels map[string]string) string {
	if len(ids) == 0 {
		return "none"
	}
	parts := make([]string, 0, len(ids))
	for _, id := range ids {
		if name := labels[id]; name != "" {
			parts = append(parts, fmt.Sprintf("%s (%s)", name, id))
		} else {
			parts = append(parts, id)
		}
	}
	return strings.Join(parts, ", ")
}

func summarizeRoleGrants(role AccessRole) string {
	var parts []string
	if role.AllSkills {
		parts = append(parts, "all skills")
	} else if len(role.SkillIDs) > 0 {
		parts = append(parts, fmt.Sprintf("skills:%d", len(role.SkillIDs)))
	}
	if role.AllCredentials {
		parts = append(parts, "all credentials")
	} else if len(role.CredentialIDs) > 0 {
		parts = append(parts, fmt.Sprintf("credentials:%d", len(role.CredentialIDs)))
	}
	if len(role.ProjectIDs) > 0 {
		parts = append(parts, fmt.Sprintf("projects:%d", len(role.ProjectIDs)))
	}
	if len(parts) == 0 {
		return "no grants"
	}
	return strings.Join(parts, ", ")
}

func createRoleCLI(client *Client, apiKey string, args []string) error {
	fs := flag.NewFlagSet("roles create", flag.ContinueOnError)
	description := fs.String("description", "", "role description")
	var scopes, skillSelectors, credSelectors, projectSelectors multiFlag
	fs.Var(&scopes, "scope", "scope to grant (repeatable or comma-separated)")
	fs.Var(&skillSelectors, "skill", "skill name or id to grant (repeatable or comma-separated)")
	fs.Var(&credSelectors, "credential", "credential name or id to grant (repeatable or comma-separated)")
	fs.Var(&projectSelectors, "project", "project name or id to grant (repeatable or comma-separated)")
	allSkills := fs.Bool("all-skills", false, "grant all non-personal skills")
	allCreds := fs.Bool("all-credentials", false, "grant all non-personal credentials")
	if err := parseInterspersed(fs, args); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return errors.New("usage: whagons-dev roles create <name> [--description TEXT] [--scope SCOPE] [--skill NAME] [--credential NAME] [--project NAME] [--all-skills] [--all-credentials]")
	}
	name := strings.TrimSpace(fs.Arg(0))
	if name == "" {
		return errors.New("role name is required")
	}

	skillIDs, err := resolveSkillSelectors(client, apiKey, skillSelectors)
	if err != nil {
		return err
	}
	credIDs, err := resolveCredentialSelectors(client, apiKey, credSelectors)
	if err != nil {
		return err
	}
	projectIDs, err := resolveProjectSelectors(client, apiKey, projectSelectors)
	if err != nil {
		return err
	}

	scopeList := normalizeScopeList(scopes)
	if len(skillIDs) > 0 || *allSkills {
		scopeList = addUnique(scopeList, "skills:read")
	}
	if len(credIDs) > 0 || *allCreds {
		scopeList = addUnique(scopeList, "credentials:read")
	}
	scopeList = ensureReadForWriteScopes(scopeList)
	if len(scopeList) == 0 {
		scopeList = []string{"skills:read"}
	}

	role := AccessRole{
		Name:           name,
		Description:    strings.TrimSpace(*description),
		Scopes:         scopeList,
		AllSkills:      *allSkills,
		SkillIDs:       nonNilStrings(skillIDs),
		AllCredentials: *allCreds,
		CredentialIDs:  nonNilStrings(credIDs),
		ProjectIDs:     nonNilStrings(projectIDs),
	}
	var saved AccessRole
	if err := client.Mutation("access.saveRole", map[string]any{"apiKey": apiKey, "role": role}, &saved); err != nil {
		return err
	}
	fmt.Printf("Created role %s (%s)\n", saved.Name, saved.ID)
	return nil
}

func updateRoleGrantsCLI(client *Client, apiKey string, args []string, grant bool) error {
	verb := "revoke"
	if grant {
		verb = "grant"
	}
	fs := flag.NewFlagSet("roles "+verb, flag.ContinueOnError)
	var scopes, skillSelectors, credSelectors, projectSelectors multiFlag
	fs.Var(&scopes, "scope", "scope (repeatable or comma-separated)")
	fs.Var(&skillSelectors, "skill", "skill name or id (repeatable or comma-separated)")
	fs.Var(&credSelectors, "credential", "credential name or id (repeatable or comma-separated)")
	fs.Var(&projectSelectors, "project", "project name or id (repeatable or comma-separated)")
	allSkills := fs.Bool("all-skills", false, verb+" all non-personal skills")
	allCreds := fs.Bool("all-credentials", false, verb+" all non-personal credentials")
	if err := parseInterspersed(fs, args); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return fmt.Errorf("usage: whagons-dev roles %s <role> [--scope SCOPE] [--skill NAME] [--credential NAME] [--project NAME] [--all-skills] [--all-credentials]", verb)
	}
	if len(scopes) == 0 && len(skillSelectors) == 0 && len(credSelectors) == 0 && len(projectSelectors) == 0 && !*allSkills && !*allCreds {
		return fmt.Errorf("specify at least one of --scope, --skill, --credential, --project, --all-skills, or --all-credentials")
	}

	state, err := fetchAccessState(client, apiKey)
	if err != nil {
		return err
	}
	if len(state.Roles) == 0 {
		return errors.New("only a workspace owner key with full access can manage roles")
	}
	role, err := resolveRole(state.Roles, fs.Arg(0))
	if err != nil {
		return err
	}
	if role.ID == "full" {
		return errors.New("the built-in Full access role cannot be edited; create or edit a custom role instead")
	}

	var skillIDs, credIDs, projectIDs []string
	if grant {
		if skillIDs, err = resolveSkillSelectors(client, apiKey, skillSelectors); err != nil {
			return err
		}
		if credIDs, err = resolveCredentialSelectors(client, apiKey, credSelectors); err != nil {
			return err
		}
		if projectIDs, err = resolveProjectSelectors(client, apiKey, projectSelectors); err != nil {
			return err
		}
	} else {
		if skillIDs, err = resolveRevokeSelectors(client, apiKey, "skill", skillSelectors, role.SkillIDs); err != nil {
			return err
		}
		if credIDs, err = resolveRevokeSelectors(client, apiKey, "credential", credSelectors, role.CredentialIDs); err != nil {
			return err
		}
		if projectIDs, err = resolveRevokeSelectors(client, apiKey, "project", projectSelectors, role.ProjectIDs); err != nil {
			return err
		}
	}

	var addedAutoScopes []string
	if grant {
		for _, sc := range normalizeScopeList(scopes) {
			role.Scopes = addUnique(role.Scopes, sc)
		}
		for _, id := range skillIDs {
			role.SkillIDs = addUnique(role.SkillIDs, id)
		}
		for _, id := range credIDs {
			role.CredentialIDs = addUnique(role.CredentialIDs, id)
		}
		for _, id := range projectIDs {
			role.ProjectIDs = addUnique(role.ProjectIDs, id)
		}
		if *allSkills {
			role.AllSkills = true
		}
		if *allCreds {
			role.AllCredentials = true
		}
		if (len(skillIDs) > 0 || *allSkills) && !containsString(role.Scopes, "skills:read") {
			role.Scopes = addUnique(role.Scopes, "skills:read")
			addedAutoScopes = append(addedAutoScopes, "skills:read")
		}
		if (len(credIDs) > 0 || *allCreds) && !containsString(role.Scopes, "credentials:read") {
			role.Scopes = addUnique(role.Scopes, "credentials:read")
			addedAutoScopes = append(addedAutoScopes, "credentials:read")
		}
		before := append([]string(nil), role.Scopes...)
		role.Scopes = ensureReadForWriteScopes(role.Scopes)
		for _, sc := range role.Scopes {
			if !containsString(before, sc) {
				addedAutoScopes = append(addedAutoScopes, sc)
			}
		}
	} else {
		role.Scopes = removeStrings(role.Scopes, normalizeScopeList(scopes))
		role.SkillIDs = removeStrings(role.SkillIDs, skillIDs)
		role.CredentialIDs = removeStrings(role.CredentialIDs, credIDs)
		role.ProjectIDs = removeStrings(role.ProjectIDs, projectIDs)
		if *allSkills {
			role.AllSkills = false
		}
		if *allCreds {
			role.AllCredentials = false
		}
	}

	role.Scopes = nonNilStrings(role.Scopes)
	role.SkillIDs = nonNilStrings(role.SkillIDs)
	role.CredentialIDs = nonNilStrings(role.CredentialIDs)
	role.ProjectIDs = nonNilStrings(role.ProjectIDs)

	var saved AccessRole
	if err := client.Mutation("access.saveRole", map[string]any{"apiKey": apiKey, "role": role}, &saved); err != nil {
		return err
	}
	fmt.Printf("Updated role %s (%s): scopes=[%s] grants=[%s]\n", saved.Name, saved.ID, strings.Join(saved.Scopes, ","), summarizeRoleGrants(saved))
	if len(addedAutoScopes) > 0 {
		fmt.Printf("Automatically added required read scope(s): %s\n", strings.Join(addedAutoScopes, ", "))
	}
	return nil
}

func deleteRoleCLI(client *Client, apiKey string, args []string) error {
	if len(args) != 1 {
		return errors.New("usage: whagons-dev roles delete <role>")
	}
	state, err := fetchAccessState(client, apiKey)
	if err != nil {
		return err
	}
	if len(state.Roles) == 0 {
		return errors.New("only a workspace owner key with full access can delete roles")
	}
	role, err := resolveRole(state.Roles, args[0])
	if err != nil {
		return err
	}
	var result DeleteResult
	if err := client.Mutation("access.deleteRole", map[string]any{"apiKey": apiKey, "id": role.ID}, &result); err != nil {
		return err
	}
	if !result.Deleted {
		return fmt.Errorf("role %q was not deleted", args[0])
	}
	fmt.Printf("Deleted role %s (%s)\n", role.Name, role.ID)
	return nil
}

func listTeamCLI(client *Client, apiKey string) error {
	members, err := fetchTeamList(client, apiKey)
	if err != nil {
		return err
	}
	if len(members) == 0 {
		fmt.Println("No team members.")
		return nil
	}
	roleNames := map[string]string{}
	var assignments map[string]string
	if state, err := fetchAccessState(client, apiKey); err == nil && len(state.Roles) > 0 {
		assignments = state.Assignments
		for _, r := range state.Roles {
			roleNames[r.ID] = r.Name
		}
	}
	for _, m := range members {
		if assignments != nil {
			roleID := assignments[m.ID]
			if roleID == "" {
				roleID = "full"
			}
			label := roleID
			if name := roleNames[roleID]; name != "" {
				label = fmt.Sprintf("%s (%s)", name, roleID)
			}
			fmt.Printf("%s\t%s\t%s\t%s\n", m.ID, m.Email, m.Status, label)
		} else {
			fmt.Printf("%s\t%s\t%s\n", m.ID, m.Email, m.Status)
		}
	}
	return nil
}

func inviteTeamCLI(client *Client, apiKey string, args []string) error {
	fs := flag.NewFlagSet("team invite", flag.ContinueOnError)
	roleSelector := fs.String("role", "", "role name or id (required)")
	if err := parseInterspersed(fs, args); err != nil {
		return err
	}
	if fs.NArg() != 1 || strings.TrimSpace(*roleSelector) == "" {
		return errors.New("usage: whagons-dev team invite <email> --role <role-name-or-id>")
	}
	email := strings.TrimSpace(fs.Arg(0))
	state, err := fetchAccessState(client, apiKey)
	if err != nil {
		return err
	}
	if len(state.Roles) == 0 {
		return errors.New("only a workspace owner key with full access can invite members")
	}
	role, err := resolveRole(state.Roles, *roleSelector)
	if err != nil {
		return err
	}
	var invited TeamMember
	if err := client.Mutation("team.invite", map[string]any{"apiKey": apiKey, "email": email, "role_id": role.ID}, &invited); err != nil {
		return err
	}
	fmt.Printf("Invited %s with role %s (%s) [id: %s]\n", invited.Email, role.Name, role.ID, invited.ID)
	return nil
}

func assignTeamRoleCLI(client *Client, apiKey string, args []string) error {
	if len(args) != 2 {
		return errors.New("usage: whagons-dev team assign <member-id-or-email> <role-name-or-id>")
	}
	members, err := fetchTeamList(client, apiKey)
	if err != nil {
		return err
	}
	member, err := resolveTeamMember(members, args[0])
	if err != nil {
		return err
	}
	state, err := fetchAccessState(client, apiKey)
	if err != nil {
		return err
	}
	if len(state.Roles) == 0 {
		return errors.New("only a workspace owner key with full access can assign roles")
	}
	role, err := resolveRole(state.Roles, args[1])
	if err != nil {
		return err
	}
	var result DeleteResult
	if err := client.Mutation("access.assignRole", map[string]any{"apiKey": apiKey, "id": member.ID, "role_id": role.ID}, &result); err != nil {
		return err
	}
	fmt.Printf("Assigned %s (%s) to role %s (%s)\n", member.Email, member.ID, role.Name, role.ID)
	return nil
}

func removeTeamMemberCLI(client *Client, apiKey string, args []string) error {
	if len(args) != 1 {
		return errors.New("usage: whagons-dev team remove <member-id-or-email>")
	}
	members, err := fetchTeamList(client, apiKey)
	if err != nil {
		return err
	}
	member, err := resolveTeamMember(members, args[0])
	if err != nil {
		return err
	}
	var result DeleteResult
	if err := client.Mutation("team.remove", map[string]any{"apiKey": apiKey, "id": member.ID}, &result); err != nil {
		return err
	}
	if !result.Deleted {
		return fmt.Errorf("member %q was not removed", args[0])
	}
	if member.Status == "pending" {
		fmt.Printf("Cancelled invitation for %s (%s)\n", member.Email, member.ID)
	} else {
		fmt.Printf("Removed %s (%s)\n", member.Email, member.ID)
	}
	return nil
}

// ---------------------------------------------------------------------------
// Selectors & string helpers

func resolveRole(roles []AccessRole, selector string) (AccessRole, error) {
	want := strings.TrimSpace(selector)
	if want == "" {
		return AccessRole{}, errors.New("role name or id is required")
	}
	for _, role := range roles {
		if role.ID == want {
			return role, nil
		}
	}
	var matches []AccessRole
	for _, role := range roles {
		if strings.EqualFold(role.Name, want) {
			matches = append(matches, role)
		}
	}
	if len(matches) == 1 {
		return matches[0], nil
	}
	if len(matches) > 1 {
		ids := make([]string, 0, len(matches))
		for _, m := range matches {
			ids = append(ids, m.ID)
		}
		return AccessRole{}, fmt.Errorf("multiple roles named %q; specify one by id: %s", want, strings.Join(ids, ", "))
	}
	return AccessRole{}, fmt.Errorf("role %q not found (run 'whagons-dev roles list')", want)
}

func resolveTeamMember(members []TeamMember, selector string) (TeamMember, error) {
	want := strings.TrimSpace(selector)
	if want == "" {
		return TeamMember{}, errors.New("member id or email is required")
	}
	for _, m := range members {
		if m.ID == want {
			return m, nil
		}
	}
	var exactEmail []TeamMember
	for _, m := range members {
		if strings.EqualFold(m.Email, want) {
			exactEmail = append(exactEmail, m)
		}
	}
	if len(exactEmail) == 1 {
		return exactEmail[0], nil
	}
	if len(exactEmail) > 1 {
		ids := make([]string, 0, len(exactEmail))
		for _, m := range exactEmail {
			ids = append(ids, fmt.Sprintf("%s (%s)", m.ID, m.Status))
		}
		return TeamMember{}, fmt.Errorf("multiple entries for %q; specify one by id: %s", want, strings.Join(ids, ", "))
	}
	// Suggest close matches without guessing silently.
	lower := strings.ToLower(want)
	var hints []string
	for _, m := range members {
		if strings.Contains(strings.ToLower(m.Email), lower) {
			hints = append(hints, m.Email)
		}
	}
	if len(hints) > 0 {
		return TeamMember{}, fmt.Errorf("member %q not found; did you mean: %s", want, strings.Join(hints, ", "))
	}
	return TeamMember{}, fmt.Errorf("member %q not found (run 'whagons-dev team list')", want)
}

func unscopedSuffix(id string) string {
	if idx := strings.IndexByte(id, '_'); idx == 12 && len(id) > 13 {
		return id[13:]
	}
	return id
}

func resolveSkillSelectors(client *Client, apiKey string, selectors []string) ([]string, error) {
	if len(selectors) == 0 {
		return nil, nil
	}
	var skills []Skill
	if err := client.Query("agent.skills.list", map[string]any{"apiKey": apiKey}, &skills); err != nil {
		return nil, err
	}
	var resolved []string
	for _, raw := range selectors {
		want := strings.TrimSpace(raw)
		matched := ""
		for _, sk := range skills {
			if sk.ID == want || unscopedSuffix(sk.ID) == want || strings.EqualFold(sk.Name, want) {
				matched = sk.ID
				break
			}
		}
		if matched == "" {
			return nil, fmt.Errorf("skill %q not found (run 'whagons-dev skills list')", want)
		}
		resolved = addUnique(resolved, matched)
	}
	return resolved, nil
}

func resolveCredentialSelectors(client *Client, apiKey string, selectors []string) ([]string, error) {
	if len(selectors) == 0 {
		return nil, nil
	}
	var creds []CredentialMeta
	if err := client.Query("agent.credentials.list", map[string]any{"apiKey": apiKey}, &creds); err != nil {
		return nil, err
	}
	var resolved []string
	for _, raw := range selectors {
		want := strings.TrimSpace(raw)
		matched := ""
		for _, c := range creds {
			if c.Visibility == "personal" {
				continue
			}
			if c.ID == want || unscopedSuffix(c.ID) == want || strings.EqualFold(c.Name, want) {
				matched = c.ID
				break
			}
		}
		if matched == "" {
			return nil, fmt.Errorf("credential %q not found (run 'whagons-dev credentials list')", want)
		}
		resolved = addUnique(resolved, matched)
	}
	return resolved, nil
}

func resolveProjectSelectors(client *Client, apiKey string, selectors []string) ([]string, error) {
	if len(selectors) == 0 {
		return nil, nil
	}
	projects, err := listProjects(client, apiKey)
	if err != nil {
		return nil, err
	}
	var resolved []string
	for _, raw := range selectors {
		want := strings.TrimSpace(raw)
		var matched *Project
		for i := range projects {
			if projects[i].ID == want || strings.EqualFold(projects[i].Name, want) {
				matched = &projects[i]
				break
			}
		}
		if matched == nil {
			return nil, fmt.Errorf("project %q not found (run 'whagons-dev projects list')", want)
		}
		if matched.Personal {
			return nil, errors.New("the Personal project cannot be granted")
		}
		resolved = addUnique(resolved, matched.ID)
	}
	return resolved, nil
}

// resolveRevokeSelectors resolves names/IDs against existing grants first (so
// stale/deleted IDs can still be revoked directly), then against live catalog.
func resolveRevokeSelectors(client *Client, apiKey, kind string, selectors, existing []string) ([]string, error) {
	if len(selectors) == 0 {
		return nil, nil
	}
	var needLookup []string
	var resolved []string
	for _, raw := range selectors {
		want := strings.TrimSpace(raw)
		matched := ""
		for _, id := range existing {
			if id == want || unscopedSuffix(id) == want {
				matched = id
				break
			}
		}
		if matched != "" {
			resolved = addUnique(resolved, matched)
		} else {
			needLookup = append(needLookup, want)
		}
	}
	if len(needLookup) == 0 {
		return resolved, nil
	}
	var extra []string
	var err error
	switch kind {
	case "skill":
		extra, err = resolveSkillSelectors(client, apiKey, needLookup)
	case "credential":
		extra, err = resolveCredentialSelectors(client, apiKey, needLookup)
	case "project":
		extra, err = resolveProjectSelectors(client, apiKey, needLookup)
	}
	if err != nil {
		return nil, err
	}
	for _, id := range extra {
		resolved = addUnique(resolved, id)
	}
	return resolved, nil
}

func normalizeScopeList(values []string) []string {
	var out []string
	for _, v := range values {
		if trimmed := strings.ToLower(strings.TrimSpace(v)); trimmed != "" {
			out = addUnique(out, trimmed)
		}
	}
	return out
}

func ensureReadForWriteScopes(scopes []string) []string {
	if containsString(scopes, "skills:write") {
		scopes = addUnique(scopes, "skills:read")
	}
	if containsString(scopes, "credentials:write") || containsString(scopes, "credentials:manage-shared") {
		scopes = addUnique(scopes, "credentials:read")
	}
	return scopes
}

func containsString(list []string, target string) bool {
	for _, item := range list {
		if item == target {
			return true
		}
	}
	return false
}

func addUnique(list []string, value string) []string {
	if containsString(list, value) {
		return list
	}
	out := append(list, value)
	sort.Strings(out)
	return out
}

func removeStrings(list, remove []string) []string {
	drop := map[string]bool{}
	for _, v := range remove {
		drop[v] = true
	}
	out := make([]string, 0, len(list))
	for _, item := range list {
		if !drop[item] {
			out = append(out, item)
		}
	}
	return out
}

func nonNilStrings(list []string) []string {
	if list == nil {
		return []string{}
	}
	return list
}
