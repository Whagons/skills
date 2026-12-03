// Top level: Google sign-in, identity and invitation loading, theme, and the
// choice between the sign-in page, the pending-invitation page and the vault.
import { useCallback, useEffect, useState } from "react";
import { api, useConvex, useMutation } from "@backend";
import { getAuthErrorMessage } from "./lib/auth-error";
import type { CLIAuthRequest, IdentityLoad, InvitationLoad, LoginResult, MeResult, WorkspaceInvitation, WorkspaceRecord } from "./lib/types";
import type { ColorTheme } from "./app/context";
import { isInvalidSessionError, readPreferredTheme, readStoredSession, sessionStorageKey, storeSession, themeStorageKey } from "./app/session";
import { AuthPage } from "./pages/AuthPage";
import { PendingInvitationPage } from "./pages/PendingInvitationPage";
import { VaultApp } from "./app/VaultApp";

export default function App() {
  const [sessionToken, setSessionToken] = useState(readStoredSession);
  const [theme, setTheme] = useState<ColorTheme>(readPreferredTheme);
  const [cliAuthRequest, setCliAuthRequest] = useState<CLIAuthRequest | null>(() => {
    const params = new URLSearchParams(window.location.search);
    const callback = params.get("cli_callback");
    if (!callback) return null;
    return {
      callback,
      state: params.get("cli_state") ?? "",
      name: params.get("cli_name") ?? "Whagons Dev CLI",
    };
  });
  const [authError, setAuthError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [invitationReload, setInvitationReload] = useState(0);
  const [invitationLoad, setInvitationLoad] = useState<InvitationLoad>({ status: "idle", invitations: [], error: "" });
  const [identityLoad, setIdentityLoad] = useState<IdentityLoad>({ status: "idle", me: null, workspaces: [] });

  const gonvex = useConvex();
  const login = useMutation(api.auth.login);
  const logout = useMutation(api.auth.logout);
  const me = identityLoad.me;

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem(themeStorageKey, theme); } catch { /* private mode */ }
  }, [theme]);
  const toggleTheme = useCallback(() => setTheme((current) => current === "dark" ? "light" : "dark"), []);

  const expireSession = useCallback(() => {
    sessionStorage.removeItem(sessionStorageKey);
    setSessionToken("");
    setAuthError("Your session expired. Sign in again.");
  }, []);

  // Identity is a computed join, not a table, so it stays a one-shot query.
  // Workspace switches and invitation acceptance reload the page, which reruns
  // this effect with the same token.
  useEffect(() => {
    if (!sessionToken) {
      setIdentityLoad({ status: "idle", me: null, workspaces: [] });
      return;
    }
    let cancelled = false;
    setLoadError("");
    setIdentityLoad((current) => ({ ...current, status: "loading" }));
    void Promise.all([
      gonvex.query<MeResult>(api.auth.me, { sessionToken }),
      gonvex.query<WorkspaceRecord[]>(api.auth.workspaces, { sessionToken }),
    ])
      .then(([nextMe, nextWorkspaces]) => {
        if (!cancelled) setIdentityLoad({ status: "ready", me: nextMe, workspaces: nextWorkspaces });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setIdentityLoad({ status: "idle", me: null, workspaces: [] });
        if (isInvalidSessionError(error)) {
          expireSession();
          return;
        }
        setLoadError(error instanceof Error ? error.message : "Could not load your account");
      });
    return () => { cancelled = true; };
  }, [gonvex, sessionToken, expireSession]);

  useEffect(() => {
    if (!sessionToken) {
      setInvitationLoad({ status: "idle", invitations: [], error: "" });
      return;
    }
    let cancelled = false;
    setInvitationLoad({ status: "loading", invitations: [], error: "" });
    void gonvex.query<WorkspaceInvitation[]>(api.team.invitations.list, { sessionToken })
      .then((result) => {
        if (!cancelled) setInvitationLoad({ status: "ready", invitations: result, error: "" });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const message = error instanceof Error ? error.message : "Unknown query error";
        setInvitationLoad({ status: "error", invitations: [], error: message });
      });
    return () => { cancelled = true; };
  }, [gonvex, invitationReload, sessionToken]);

  async function signInWithGoogle(idToken: string) {
    setAuthError("");
    try {
      const result = await login({ idToken }) as LoginResult;
      storeSession(result.sessionToken, result.expires_at);
      setSessionToken(result.sessionToken);
      setAuthError("");
    } catch (error) {
      console.error("[skills] Google login failed", error);
      setAuthError(getAuthErrorMessage(error));
    }
  }

  const signOut = useCallback(async () => {
    try {
      await logout({ sessionToken });
    } catch {
      // Session may already be expired; clear it locally regardless.
    }
    sessionStorage.removeItem(sessionStorageKey);
    setSessionToken("");
  }, [logout, sessionToken]);

  const reloadInvitations = useCallback(() => setInvitationReload((current) => current + 1), []);
  const dropInvitation = useCallback((id: string) => setInvitationLoad((current) => ({
    ...current,
    invitations: current.invitations.filter((item) => item.id !== id),
  })), []);

  if (!sessionToken) {
    return (
      <AuthPage
        theme={theme}
        onToggleTheme={toggleTheme}
        cliName={cliAuthRequest?.name ?? ""}
        error={authError}
        onCredential={(credential) => void signInWithGoogle(credential)}
        onError={setAuthError}
      />
    );
  }

  if (me?.pending_only) {
    return (
      <PendingInvitationPage
        sessionToken={sessionToken}
        invitationLoad={invitationLoad}
        onRetry={reloadInvitations}
        onSignOut={signOut}
        onSessionExpired={expireSession}
        theme={theme}
        onToggleTheme={toggleTheme}
      />
    );
  }

  if (!me) {
    return (
      <main className="bootScreen" aria-busy={!loadError}>
        <div className="bootMark" aria-hidden="true" />
        {loadError ? (
          <div className="bootError" role="alert">
            <strong>Could not load your account</strong>
            <span>{loadError}</span>
            <div>
              <button type="button" className="linkButton" onClick={() => window.location.reload()}>Retry</button>
              <button type="button" className="linkButton" onClick={() => void signOut()}>Sign out</button>
            </div>
          </div>
        ) : <span className="srOnly">Loading the vault…</span>}
      </main>
    );
  }

  return (
    <VaultApp
      sessionToken={sessionToken}
      me={me}
      workspaces={identityLoad.workspaces}
      invitationLoad={invitationLoad}
      reloadInvitations={reloadInvitations}
      dropInvitation={dropInvitation}
      theme={theme}
      toggleTheme={toggleTheme}
      signOut={signOut}
      onSessionExpired={expireSession}
      cliAuthRequest={cliAuthRequest}
      clearCliAuthRequest={() => setCliAuthRequest(null)}
    />
  );
}
