import { useState } from "react";
import { LogOut, Users } from "lucide-react";
import { api, useMutation } from "@backend";
import { Button } from "../components/ui/button";
import { AuthLayout } from "./AuthPage";
import { formatDate, errorMessage } from "../lib/format";
import { isInvalidSessionError } from "../app/session";
import type { ColorTheme } from "../app/context";
import type { InvitationLoad, WorkspaceInvitation } from "../lib/types";

// A signed-in account whose only access is a pending invitation. Joining is
// always explicit: an invitation never redirects the account by itself.
export function PendingInvitationPage({ sessionToken, invitationLoad, onRetry, onSignOut, onSessionExpired, theme, onToggleTheme }: {
  sessionToken: string;
  invitationLoad: InvitationLoad;
  onRetry: () => void;
  onSignOut: () => Promise<void>;
  onSessionExpired: () => void;
  theme: ColorTheme;
  onToggleTheme: () => void;
}) {
  const acceptInvitation = useMutation(api.team.invitations.accept);
  const rejectInvitation = useMutation(api.team.invitations.reject);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const invitations = invitationLoad.invitations;

  async function respondToInvitation(invitation: WorkspaceInvitation, accept: boolean) {
    setBusy(invitation.id);
    setError("");
    try {
      if (accept) {
        await acceptInvitation({ sessionToken, id: invitation.id });
        window.location.reload();
        return;
      }
      await rejectInvitation({ sessionToken, id: invitation.id });
      await onSignOut();
    } catch (failure) {
      if (isInvalidSessionError(failure)) { onSessionExpired(); return; }
      setError(errorMessage(failure));
    } finally {
      setBusy("");
    }
  }

  return (
    <AuthLayout theme={theme} onToggleTheme={onToggleTheme}>
      <section className="authCard authCardWide" aria-labelledby="pending-title">
        <div className="authCardIcon"><Users size={18} /></div>
        <h1 id="pending-title">Join a workspace?</h1>
        <p className="authLead">Accepting grants access to the skills and credentials your role allows. Review who invited you first.</p>
        <div className="inviteList">
          {invitationLoad.status === "loading" || invitationLoad.status === "idle" ? (
            <span className="mutedText">Loading your invitation…</span>
          ) : invitationLoad.status === "error" ? (
            <div className="invitationError" role="alert">
              <span>Could not load the invitation: {invitationLoad.error}</span>
              <Button type="button" variant="outline" size="sm" onClick={onRetry}>Retry</Button>
            </div>
          ) : invitations.length === 0 ? (
            <span className="mutedText">No active invitation was found. Sign out and ask the owner to invite you again.</span>
          ) : invitations.map((invitation) => (
            <div className="inviteRow" key={invitation.id}>
              <div>
                <strong>{invitation.workspace_email || "Whagons workspace"}</strong>
                <span>Invited {formatDate(invitation.created_at)}</span>
              </div>
              <div className="rowActions">
                <Button type="button" variant="ghost" size="sm" disabled={!!busy} onClick={() => void respondToInvitation(invitation, false)}>Reject</Button>
                <Button type="button" variant="accent" size="sm" disabled={!!busy} onClick={() => void respondToInvitation(invitation, true)}>Accept</Button>
              </div>
            </div>
          ))}
        </div>
        {error ? <div className="authError" role="alert">{error}</div> : null}
        <Button type="button" variant="ghost" size="sm" className="authSignOut" onClick={() => void onSignOut()}><LogOut size={14} /> Sign out</Button>
      </section>
    </AuthLayout>
  );
}
