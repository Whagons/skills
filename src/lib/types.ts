// Row and record shapes the vault UI works with. Column names match the
// backend tables; timestamps arrive as RFC 3339 strings, absent ones as null.
// Fields marked optional are added by newer backends (projects, feedback,
// publish gate) and may be missing on older ones.

import type {
  BoardActor, BoardClaim, BoardDirectory, BoardKind, BoardListResult, BoardMessage, BoardPollResult, BoardPriority,
  BoardStatus, BoardTarget, BoardTargetKind, BoardThreadSummary, BoardWhoami,
  CredentialSyncRow, CredentialMeta as WorkerCredentialMeta, SavedSkill as WorkerSavedSkill, SkillSyncRow,
} from "../../shared/vault-api.ts";

export type {
  BoardActor, BoardClaim, BoardDirectory, BoardKind, BoardListResult, BoardMessage, BoardPollResult, BoardPriority,
  BoardStatus, BoardTarget, BoardTargetKind, BoardThreadSummary, BoardWhoami,
};

// What the UI renders for a skill. open_feedback is null when the backend
// does not count feedback (the retired Gonvex backend).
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

// skills.sync (owner) and access.snapshot (member) rows, as defined by the
// Worker in shared/vault-api.ts. The project fields are optional only because
// the default (Gonvex) build still compiles against this type.
type ProjectFields = "project_id" | "word_count" | "open_feedback";
export type SkillRow = Omit<SkillSyncRow, ProjectFields> & Partial<Pick<SkillSyncRow, ProjectFields>>;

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

export type CredentialMeta = Omit<WorkerCredentialMeta, "project_id"> & { project_id?: string; can_manage?: boolean; creator_label?: string };

export type Credential = CredentialMeta & { value: string };

export type CredentialRow = Omit<CredentialSyncRow, "project_id"> & { project_id?: string };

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

// skills.save result: the publish gate's size warnings arrive in warnings[].
export type SavedSkill = WorkerSavedSkill;
