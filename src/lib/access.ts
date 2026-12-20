import type { AccessRole as WorkerAccessRole } from "../../shared/vault-api.ts";

// The Worker's role shape (shared/vault-api.ts). project_ids grants whole
// projects, including future items; it is absent on the retired Gonvex
// backend, and Personal is never grantable. The editor always sends it, since
// access.saveRole keeps the existing project grants when it is missing.
export type AccessRole = Omit<WorkerAccessRole, "project_ids"> & { project_ids?: string[] };
export type AccessState = {
  role: AccessRole; roles: AccessRole[]; assignments: Record<string, string>;
  credential_self_service?: boolean; credential_shared_projects?: string[];
};
export const accessAPI = {
  snapshot: { kind: "action", path: "access.snapshot" },
  state: { kind: "query", path: "access.state" },
  vault: { kind: "query", path: "access.vault" },
  saveRole: { kind: "mutation", path: "access.saveRole" },
  deleteRole: { kind: "mutation", path: "access.deleteRole" },
  assignRole: { kind: "mutation", path: "access.assignRole" },
} as const;
export function canAccess(role: AccessRole | undefined, scope: string, id = "", projectID = "") {
  if (!role?.scopes?.includes(scope)) return false;
  const viaProject = !!projectID && (role.project_ids ?? []).includes(projectID);
  if (scope.startsWith("skills:")) return role.all_skills || role.skill_ids?.includes(id) || viaProject;
  if (scope.startsWith("credentials:")) return role.all_credentials || role.credential_ids?.includes(id) || viaProject;
  return true;
}
export function newRole(): AccessRole {
  return { id: "", name: "", description: "", scopes: ["skills:read"], all_skills: false, skill_ids: [], all_credentials: false, credential_ids: [], project_ids: [] };
}
export function resourceSummary(role: AccessRole, kind: "skills" | "credentials", credentialSelfService = false) {
  if (kind === "credentials" && credentialSelfService && !role.scopes.includes("credentials:read")) return "Own credentials";
  if (!role.scopes?.includes(`${kind}:read`)) return `No ${kind}`;
  const count = (kind === "skills" ? role.skill_ids : role.credential_ids)?.length ?? 0;
  const all = kind === "skills" ? role.all_skills : role.all_credentials;
  const projects = all ? 0 : role.project_ids?.length ?? 0;
  const items = `${all ? "All" : count} ${!all && count === 1 ? kind.slice(0, -1) : kind}`;
  const scope = projects ? `${projects} ${projects === 1 ? "project" : "projects"}${count ? ` + ${items}` : ""}` : items;
  if (kind === "credentials" && credentialSelfService) {
    return `${scope} · ${role.scopes.includes("credentials:manage-shared") ? "manage shared" : "reveal & use"}`;
  }
  return `${scope}${role.scopes.includes(`${kind}:write`) ? " · can edit" : " · read only"}`;
}
export function boardAccessSummary(role: AccessRole) {
  if (!role.scopes?.includes("board:read")) return "No board";
  return role.scopes.includes("board:write") ? "Board · read & post" : "Board · read only";
}
