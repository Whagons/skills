import assert from "node:assert/strict";
import test from "node:test";
import { canAccess, newRole, resourceSummary } from "../src/lib/access.ts";
import {
  countWords, grantableProjects, isUnknownFunctionError, normalizeTerms, sortProjects, wordCountLevel, type Project,
} from "../src/lib/projects.ts";
import { readVaultProject, vaultURLForProject } from "../src/lib/vault-state.ts";

const projects: Project[] = [
  { id: "p2", name: "personal", personal: true, skill_count: 1, credential_count: 0 },
  { id: "p1", name: "Whagons", personal: false, skill_count: 3, credential_count: 2 },
  { id: "p0", name: "Ops", personal: false, skill_count: 0, credential_count: 0 },
];

test("Personal is listed last and never offered as a role grant", () => {
  assert.deepEqual(sortProjects(projects).map((project) => project.id), ["p0", "p1", "p2"]);
  assert.deepEqual(grantableProjects(projects).map((project) => project.id), ["p1", "p0"]);
});

test("a project grant covers every item in the project, at the role's level only", () => {
  const role = { ...newRole(), project_ids: ["p1"] };
  assert.equal(canAccess(role, "skills:read", "s-new", "p1"), true);
  assert.equal(canAccess(role, "skills:read", "s-other", "p0"), false);
  assert.equal(canAccess(role, "skills:write", "s-new", "p1"), false);
  assert.equal(canAccess(role, "credentials:read", "c1", "p1"), false);
  assert.equal(resourceSummary(role, "skills"), "1 project · read only");
  assert.equal(resourceSummary({ ...role, skill_ids: ["s9"] }, "skills"), "1 project + 1 skill · read only");
  // Roles from backends without projects keep their old summaries.
  assert.equal(resourceSummary({ ...newRole(), project_ids: undefined, skill_ids: ["a", "b"] }, "skills"), "2 skills · read only");
});

test("word counts map to the publish gate thresholds", () => {
  assert.equal(countWords("  one two\nthree  "), 3);
  assert.equal(wordCountLevel(1000), "ok");
  assert.equal(wordCountLevel(1001), "warn");
  assert.equal(wordCountLevel(2000), "warn");
  assert.equal(wordCountLevel(2001), "fail");
});

test("unknown backend functions are detected so new features hide instead of failing", () => {
  assert.equal(isUnknownFunctionError(new Error("unknown function: projects.list")), true);
  assert.equal(isUnknownFunctionError(new Error("your role does not allow access to this item")), false);
  assert.equal(isUnknownFunctionError(undefined), false);
});

test("banned terms are split, trimmed and deduplicated case-insensitively", () => {
  assert.deepEqual(normalizeTerms(["Jane Doe", "jane doe, jdoe\n", " ", "JDOE"]), ["Jane Doe", "jdoe"]);
});

test("the project filter lives in the URL next to the tab", () => {
  const url = vaultURLForProject("https://skills.whagons.com/?tab=credentials#x", "p1");
  assert.equal(url, "/?tab=credentials&project=p1#x");
  assert.equal(readVaultProject(`https://skills.whagons.com${url}`), "p1");
  assert.equal(vaultURLForProject(`https://skills.whagons.com${url}`, ""), "/?tab=credentials#x");
});
