import type { ColorTheme } from "./context";

export const sessionStorageKey = "whagons-skills-vault-session";
export const themeStorageKey = "whagons-skills-vault-theme";

type StoredSession = {
  sessionToken: string;
  expiresAt: string;
};

export function storeSession(sessionToken: string, expiresAt: string) {
  const stored: StoredSession = { sessionToken, expiresAt };
  sessionStorage.setItem(sessionStorageKey, JSON.stringify(stored));
}

export function readStoredSession(): string {
  const raw = sessionStorage.getItem(sessionStorageKey);
  if (!raw) return "";
  try {
    const stored = JSON.parse(raw) as StoredSession;
    if (stored && typeof stored.sessionToken === "string") {
      if (stored.expiresAt && new Date(stored.expiresAt).getTime() <= Date.now()) {
        sessionStorage.removeItem(sessionStorageKey);
        return "";
      }
      return stored.sessionToken;
    }
  } catch {
    // Pre-expiry format: the raw token string.
  }
  return raw;
}

export function readPreferredTheme(): ColorTheme {
  let stored: string | null = null;
  try { stored = localStorage.getItem(themeStorageKey); } catch { /* private mode */ }
  const theme = stored === "light" || stored === "dark"
    ? stored
    : window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  document.documentElement.dataset.theme = theme;
  return theme;
}

export function isInvalidSessionError(error: unknown) {
  return error instanceof Error && /invalid session|session token is required/i.test(error.message);
}

export const googleClientID = import.meta.env.VITE_GOOGLE_CLIENT_ID
  ?? "578623964983-iall0oeq2r2mke7trpqqv3pjingqljh0.apps.googleusercontent.com";

declare global {
  interface Window {
    google?: {
      accounts: {
        id: {
          initialize: (options: { client_id: string; callback: (response: { credential?: string }) => void }) => void;
          renderButton: (element: HTMLElement, options: Record<string, unknown>) => void;
        };
      };
    };
  }
}
