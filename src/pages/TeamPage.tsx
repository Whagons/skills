import { useState, type FormEvent } from "react";
import { Clipboard, Mail, Plus, ShieldCheck, Users } from "lucide-react";
import { api, useConvex, useMutation } from "@backend";
import { useVault } from "../app/context";
import { Button } from "../components/ui/button";
import { EmptyState, PageHeader, Section } from "../components/common";
import { RolePicker } from "../components/RolePicker";
import { AccessRoles } from "../components/AccessRoles";
import { accessAPI, resourceSummary, type AccessState } from "../lib/access";
import { formatDate, initials, timeAgo } from "../lib/format";
import { invitationInstructions } from "../lib/invitations";
import type { TeamMember, WorkspaceInvitation, WorkspaceRecord } from "../lib/types";

export function TeamPage({ dropInvitation }: { dropInvitation: (id: string) => void }) {
  const vault = useVault();
  const { sessionToken, me, isWorkspaceOwner, teamMembers, invitations, workspaces, accessState, setAccessState, accessError, reloadAccess, runGuarded, notify, copyText, skills, credentials, projects } = vault;
  const gonvex = useConvex();
  const inviteMember = useMutation(api.team.invite);
  const removeMember = useMutation(api.team.remove);
  const acceptInvitation = useMutation(api.team.invitations.accept);
  const rejectInvitation = useMutation(api.team.invitations.reject);
  const switchWorkspace = useMutation(api.auth.switchWorkspace);
  const saveRole = useMutation(accessAPI.saveRole);
  const deleteRole = useMutation(accessAPI.deleteRole);
  const assignRole = useMutation(accessAPI.assignRole);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRoleID, setInviteRoleID] = useState("");
  const [inviteBusy, setInviteBusy] = useState(false);
  const [savingMemberID, setSavingMemberID] = useState("");

  const activeTeamMembers = teamMembers.filter((member) => member.status !== "pending");
  const pendingTeamMembers = teamMembers.filter((member) => member.status === "pending");

  async function submitInvite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const email = inviteEmail.trim();
    if (!email || !inviteRoleID || inviteBusy) return;
    setInviteBusy(true);
    await runGuarded(async () => {
      await inviteMember({ sessionToken, email, role_id: inviteRoleID }) as TeamMember;
      setInviteEmail("");
      notify(`Invitation created for ${email}. Copy and send the sign-in instructions.`);
    });
    setInviteBusy(false);
  }

  async function copyInvitation(member: TeamMember) {
    await copyText(
      invitationInstructions(member.email, window.location.origin),
      `Copied invitation instructions for ${member.email}`,
    );
  }

  async function dropMember(member: TeamMember) {
    await runGuarded(async () => {
      await removeMember({ sessionToken, id: member.id });
      notify(member.status === "pending" ? `Cancelled invitation for ${member.email}` : `Removed ${member.email}`);
    });
  }

  async function respondToInvitation(invitation: WorkspaceInvitation, accept: boolean) {
    await runGuarded(async () => {
      if (accept) {
        await acceptInvitation({ sessionToken, id: invitation.id });
        window.location.reload();
        return;
      }
      await rejectInvitation({ sessionToken, id: invitation.id });
      dropInvitation(invitation.id);
      notify("Invitation rejected");
    });
  }

  async function chooseWorkspace(workspace: WorkspaceRecord) {
    if (workspace.active) return;
    await runGuarded(async () => {
      await switchWorkspace({ sessionToken, workspace_id: workspace.id });
      window.location.reload();
    });
  }

  async function changeRole(member: TeamMember, role_id: string) {
    setSavingMemberID(member.id);
    await runGuarded(async () => {
      try {
        await assignRole({ sessionToken, id: member.id, role_id });
        const snapshot = await gonvex.action(accessAPI.snapshot, { sessionToken }) as { state: AccessState };
        if (snapshot.state.assignments[member.id] !== role_id) throw new Error("Role assignment could not be verified. Please retry.");
        setAccessState(snapshot.state);
        notify(`Updated access for ${member.email}`);
      } finally {
        setSavingMemberID("");
      }
    });
  }

  return (
    <div className="page">
      <PageHeader
        title="Team & access"
        description={isWorkspaceOwner
          ? "Invite teammates by their exact Google email, then send them the sign-in instructions. They accept explicitly before gaining access."
          : `You are a member of ${me?.workspace_email || "this workspace"}. Only the workspace owner can manage members and roles.`}
      />

      {accessError ? (
        <div className="banner bannerDanger inPage" role="alert">
          <div className="bannerCopy"><strong>Could not load roles</strong><span>{accessError}</span></div>
          <div className="bannerActions"><Button type="button" variant="outline" size="sm" onClick={reloadAccess}>Retry</Button></div>
        </div>
      ) : null}

      {invitations.length > 0 ? (
        <Section title="Invitations for you" description="Review who invited you before switching workspaces.">
          <div className="rowList">
            {invitations.map((invitation) => (
              <div className="listRow" key={invitation.id}>
                <span className="avatar avatarMuted" aria-hidden="true"><Mail size={13} /></span>
                <div className="listRowMain">
                  <strong>{invitation.workspace_email || "Whagons workspace"}</strong>
                  <span>Invited {formatDate(invitation.created_at)}</span>
                </div>
                <div className="rowActions">
                  <Button type="button" variant="ghost" size="sm" onClick={() => void respondToInvitation(invitation, false)}>Reject</Button>
                  <Button type="button" variant="accent" size="sm" onClick={() => void respondToInvitation(invitation, true)}>Accept</Button>
                </div>
              </div>
            ))}
          </div>
        </Section>
      ) : null}

      {!isWorkspaceOwner && accessState ? (
        <Section title="Your access">
          <div className="yourRole">
            <span className="roleBadge"><ShieldCheck size={13} /> {accessState.role.name}</span>
            <span>{resourceSummary(accessState.role, "skills")}</span>
            <span>{resourceSummary(accessState.role, "credentials", accessState.credential_self_service)}</span>
          </div>
          <p className="fieldHint">Contact the workspace owner to change your access.</p>
        </Section>
      ) : null}

      {workspaces.length > 1 ? (
        <Section title="Workspaces" description="Switch only between workspaces you explicitly joined.">
          <div className="rowList">
            {workspaces.map((workspace) => (
              <div className="listRow" key={workspace.id}>
                <span className="avatar" aria-hidden="true">{initials(workspace.email || "W")}</span>
                <div className="listRowMain">
                  <strong>{workspace.email || "Whagons workspace"}</strong>
                  <span>{workspace.is_owner ? "Your workspace" : "Shared workspace"}</span>
                </div>
                <Button type="button" variant={workspace.active ? "outline" : "ghost"} size="sm" disabled={workspace.active} onClick={() => void chooseWorkspace(workspace)}>
                  {workspace.active ? "Current" : "Switch"}
                </Button>
              </div>
            ))}
          </div>
        </Section>
      ) : null}

      <Section
        title="Members"
        description={isWorkspaceOwner ? `${activeTeamMembers.length} active · ${pendingTeamMembers.length} pending` : undefined}
      >
        {isWorkspaceOwner ? (
          <form className="inviteForm" onSubmit={(event) => void submitInvite(event)}>
            <input className="ui-input" value={inviteEmail} onChange={(event) => setInviteEmail(event.target.value)} placeholder="teammate@whagons.com" type="email" aria-label="Email address" required />
            <RolePicker label="Role" value={inviteRoleID} roles={accessState?.roles ?? []} credentialSelfService={accessState?.credential_self_service} disabled={!accessState || inviteBusy} onChange={setInviteRoleID} />
            <Button type="submit" variant="default" disabled={!inviteRoleID || !accessState || inviteBusy}>
              <Plus size={14} />
              {inviteBusy ? "Inviting…" : "Invite"}
            </Button>
            <p className="fieldHint inviteHint">
              The vault does not send email. After inviting, use Copy invite and send the instructions yourself.
              {accessState?.roles.filter(role => role.id === inviteRoleID).map(role => <span key={role.id}> {role.name}: {resourceSummary(role, "skills")}; {resourceSummary(role, "credentials", accessState.credential_self_service)}.</span>)}
            </p>
          </form>
        ) : null}
        <div className="rowList">
          {teamMembers.length === 0 ? (
            <EmptyState icon={<Users size={18} />} title={isWorkspaceOwner ? "No teammates yet" : "Team roster is owner-only"}>
              {isWorkspaceOwner ? "Invite someone and choose their role above." : "Only the workspace owner can view the team roster."}
            </EmptyState>
          ) : teamMembers.map((member) => (
            <div className="listRow memberRow" key={member.id}>
              <span className={member.status === "pending" ? "avatar avatarMuted" : "avatar"} aria-hidden="true">{initials(member.email)}</span>
              <div className="listRowMain">
                <strong>
                  {member.email}
                  {member.status === "pending" ? <span className="statusTag statusTag--pending">Pending</span> : null}
                </strong>
                <span>{member.status === "pending" ? `Invited ${timeAgo(member.created_at)} · awaiting acceptance` : `Joined ${formatDate(member.created_at)}`}</span>
              </div>
              {isWorkspaceOwner ? (
                <div className="rowActions">
                  <RolePicker
                    label={`Role for ${member.email}`}
                    value={accessState?.assignments[member.id] ?? ""}
                    roles={accessState?.roles ?? []}
                    credentialSelfService={accessState?.credential_self_service}
                    disabled={!accessState || !!savingMemberID}
                    placeholder={accessError ? "Could not load role" : accessState ? "Choose a role" : "Loading roles…"}
                    onChange={(roleID) => void changeRole(member, roleID)}
                  />
                  {member.status === "pending" ? (
                    <Button type="button" variant="ghost" size="sm" onClick={() => void copyInvitation(member)}>
                      <Clipboard size={13} /> Copy invite
                    </Button>
                  ) : null}
                  <Button type="button" variant="ghost" size="sm" className="dangerButton" onClick={() => void dropMember(member)}>
                    {member.status === "pending" ? "Cancel invite" : "Remove"}
                  </Button>
                </div>
              ) : null}
            </div>
          ))}
        </div>
      </Section>

      {isWorkspaceOwner ? (
        <AccessRoles
          state={accessState}
          skills={skills}
          credentials={credentials}
          projects={projects}
          onSave={async role => { await saveRole({ sessionToken, role }); const snapshot = await gonvex.action(accessAPI.snapshot, { sessionToken }) as { state: AccessState }; setAccessState(snapshot.state); reloadAccess(); notify("Role saved. Access changes apply to members and their API keys."); }}
          onDelete={async id => { await deleteRole({ sessionToken, id }); reloadAccess(); notify("Role deleted"); }}
        />
      ) : null}
    </div>
  );
}
