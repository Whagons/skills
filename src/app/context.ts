import { createContext, useContext } from "react";
import type { CredentialVisibility } from "../../shared/vault-api";
import type { AccessState } from "../lib/access";
import type { Project } from "../lib/projects";
import type {
  APIKeyRecord, BoardPollResult, BoardThreadSummary, CLIAuthRequest, CredentialMeta, InvitationLoad, MeResult, SkillMeta, SkillRow, TeamMember, WorkspaceInvitation, WorkspaceRecord,
} from "../lib/types";
import type { VaultTab } from "../lib/vault-state";

export type ColorTheme = "light" | "dark";

export type Vault = {
  sessionToken: string;
  me: MeResult | null;
  isWorkspaceOwner: boolean;
  workspaces: WorkspaceRecord[];
  invitations: WorkspaceInvitation[];
  invitationLoad: InvitationLoad;
  reloadInvitations: () => void;

  skills: SkillMeta[];
  skillRows: SkillRow[];
  credentials: CredentialMeta[];
  credentialVisibility: CredentialVisibility;
  setCredentialVisibility: (visibility: CredentialVisibility) => void;
  apiKeys: APIKeyRecord[];
  activeAPIKeys: APIKeyRecord[];
  teamMembers: TeamMember[];

  accessState: AccessState | null;
  setAccessState: (state: AccessState) => void;
  accessError: string;
  reloadAccess: () => void;
  allowed: (scope: string, id?: string, projectID?: string) => boolean;
  permittedKeyScopes: string[];

  // null while unsupported by the backend (feature hidden).
  projects: Project[] | null;
  projectsReady: boolean;
  reloadProjects: () => void;
  projectByID: Map<string, Project>;
  projectFilter: string;
  setProjectFilter: (id: string) => void;

  activeTab: VaultTab;
  changeVaultTab: (tab: VaultTab) => void;
  selectSkill: (id: string) => void;
  selectedSkillID: string;

  // Agent Message Board (hidden when backend does not support board.poll or
  // caller lacks board:read).
  boardSupported: boolean;
  boardUnreadCount: number;
  boardOpenHandoffs: number;
  boardPoll: BoardPollResult | null;
  boardThreads: BoardThreadSummary[];
  boardReload: () => void;
  selectedBoardThreadID: string;
  selectBoardThread: (id: string) => void;
  openBoardComposer: () => void;
  boardComposeRequest: number;

  theme: ColorTheme;
  toggleTheme: () => void;
  notify: (message: string, tone?: "error") => void;
  copyText: (text: string, label: string) => Promise<void>;
  runGuarded: (action: () => Promise<void>) => Promise<boolean>;
  signOut: () => Promise<void>;
  openPalette: () => void;

  cliAuthRequest: CLIAuthRequest | null;
};

export const VaultContext = createContext<Vault | null>(null);

export function useVault(): Vault {
  const value = useContext(VaultContext);
  if (!value) throw new Error("VaultContext is missing");
  return value;
}
