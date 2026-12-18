package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestRolesGrantAndTeamAssignCLI(t *testing.T) {
	role := AccessRole{
		ID:            "role_dev",
		Name:          "Developer",
		Scopes:        []string{"skills:read"},
		SkillIDs:      []string{"abc123456789_cloud-whagons-dns"},
		CredentialIDs: []string{},
		ProjectIDs:    []string{},
	}
	assignments := map[string]string{"mem_1": "role_dev"}

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fn := strings.TrimPrefix(r.URL.Path, "/api/")
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		reply := func(v any) {
			_ = json.NewEncoder(w).Encode(map[string]any{"result": v})
		}
		switch fn {
		case "access.state":
			reply(AccessState{
				Role:        AccessRole{ID: "full", Name: "Full access", Scopes: []string{"skills:read", "credentials:read"}},
				Roles:       []AccessRole{{ID: "full", Name: "Full access", AllSkills: true, AllCredentials: true}, role},
				Assignments: assignments,
			})
		case "team.list":
			reply([]TeamMember{{ID: "mem_1", Email: "matthias@whagons.com", Status: "active"}})
		case "agent.skills.list":
			reply([]Skill{
				{ID: "abc123456789_cloud-whagons-coolify", Name: "whagons-coolify"},
				{ID: "abc123456789_cloud-whagons-dns", Name: "whagons-dns"},
			})
		case "agent.credentials.list":
			reply([]CredentialMeta{
				{ID: "abc123456789_credential-coolify-whagons", Name: "coolify-whagons"},
			})
		case "projects.list":
			reply([]Project{{ID: "proj_whagons", Name: "Whagons"}})
		case "access.saveRole":
			raw, _ := json.Marshal(body["role"])
			var next AccessRole
			_ = json.Unmarshal(raw, &next)
			role = next
			reply(role)
		case "access.assignRole":
			assignments[body["id"].(string)] = body["role_id"].(string)
			reply(DeleteResult{Deleted: true})
		default:
			http.Error(w, `{"error":"unexpected function `+fn+`"}`, 404)
		}
	}))
	defer server.Close()

	client, err := NewClient(server.URL)
	if err != nil {
		t.Fatal(err)
	}

	out, err := captureStdout(t, func() error {
		return runTeam(client, "skv_test", "list", nil)
	})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "matthias@whagons.com\tactive\tDeveloper (role_dev)") {
		t.Fatalf("unexpected team list output:\n%s", out)
	}

	out, err = captureStdout(t, func() error {
		return runRoles(client, "skv_test", "grant", []string{"Developer", "--skill", "whagons-coolify", "--credential", "coolify-whagons"})
	})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "Automatically added required read scope(s): credentials:read") {
		t.Fatalf("expected auto-scope notice, got:\n%s", out)
	}
	if !containsString(role.Scopes, "credentials:read") ||
		!containsString(role.SkillIDs, "abc123456789_cloud-whagons-coolify") ||
		!containsString(role.CredentialIDs, "abc123456789_credential-coolify-whagons") {
		t.Fatalf("role not updated as expected: %+v", role)
	}

	out, err = captureStdout(t, func() error {
		return runRoles(client, "skv_test", "revoke", []string{"Developer", "--credential", "coolify-whagons"})
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(role.CredentialIDs) != 0 {
		t.Fatalf("expected credential revoked, got: %+v", role.CredentialIDs)
	}

	out, err = captureStdout(t, func() error {
		return runTeam(client, "skv_test", "assign", []string{"matthias@whagons.com", "Full access"})
	})
	if err != nil {
		t.Fatal(err)
	}
	if assignments["mem_1"] != "full" {
		t.Fatalf("expected assignment to full, got %q", assignments["mem_1"])
	}
}
