// Row and record shapes the vault UI works with. Column names match the
// backend tables; timestamps arrive as RFC 3339 strings, absent ones as null.
// Fields marked optional are added by newer backends (projects, feedback,
// publish gate) and may be missing on older ones.

export type SkillMeta = {
  id: string;
  name: string;
  summary: string;
  created_at: string;
  updated_at: string;
  approved: boolean;
  project_id: string;
  word_count: number;
  open_feedback: number | null;
};

export type SkillRow = {
  id: string;
  owner_id: string;
  name: string;
  summary: string;
  content: string;
  created_at: string;
  updated_at: string;
  approved_at: string | null;
  approved_by: string;
  project_id?: string;
  word_count?: number;
  open_feedback?: number;
};

export type APIKeyRecord = {
  can_revoke?: boolean;
  id: string;
  name: string;
  prefix: string;
  created_at: string;
  revoked_at?: string | null;
  expires_at?: string | null;
  scopes: string[];
};

export type APIKeyRow = {
  id: string;
  owner_id: string;
  created_by: string;
  name: string;
  prefix: string;
  scopes: string;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
};

export type CreateAPIKeyResult = {
  record: APIKeyRecord;
  apiKey: string;
};

export type LoginResult = {
  sessionToken: string;
  expires_at: string;
  pending_only: boolean;
};

export type CredentialMeta = {
  id: string;
  name: string;
  summary: string;
  created_at: string;
  updated_at: string;
  project_id?: string;
};

export type Credential = CredentialMeta & { value: string };

export type CredentialRow = CredentialMeta & { owner_id: string };

export type CredentialDraft = {
  id: string;
  name: string;
  summary: string;
  value: string;
};

export type CLIAuthRequest = {
  callback: string;
  state: string;
  name: string;
};

export type MeResult = {
  email: string;
  name: string;
  is_owner: boolean;
  workspace_id: string;
  workspace_email: string;
  pending_only: boolean;
};

export type MemberRow = {
  id: string;
  workspace_owner_id: string;
  email: string;
  invited_by: string;
  created_at: string;
};

export type InvitationRow = MemberRow & {
  accepted_at: string | null;
  rejected_at: string | null;
};

export type TeamMember = {
  id: string;
  email: string;
  created_at: string;
  status: "active" | "pending";
};

export type WorkspaceInvitation = {
  id: string;
  workspace_id: string;
  workspace_email: string;
  email: string;
  created_at: string;
};

export type WorkspaceRecord = {
  id: string;
  email: string;
  is_owner: boolean;
  active: boolean;
};

export type InvitationLoad = {
  status: "idle" | "loading" | "ready" | "error";
  invitations: WorkspaceInvitation[];
  error: string;
};

export type IdentityLoad = {
  status: "idle" | "loading" | "ready";
  me: MeResult | null;
  workspaces: WorkspaceRecord[];
};

export type MemberVault = { skills: SkillRow[]; credentials: CredentialRow[]; keys: APIKeyRecord[] };

// skills.save result. The publish gate may attach a size warning.
export type SavedSkill = {
  id: string;
  name: string;
  approved?: boolean;
  warning?: string;
  warnings?: string[];
};
