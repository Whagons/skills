import { useEffect, useRef } from "react";
import { BookOpenText, KeyRound, LockKeyhole, Moon, Sun, TerminalSquare } from "lucide-react";
import { backendHost, backendLabel } from "@backend";
import { Button } from "../components/ui/button";
import { BrandMark } from "../components/Brand";
import { googleClientID } from "../app/session";
import type { ColorTheme } from "../app/context";

export function ThemeToggle({ theme, onToggle, className }: { theme: ColorTheme; onToggle: () => void; className?: string }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className={className}
      aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
      title={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
      onClick={onToggle}
    >
      {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
    </Button>
  );
}

export function AuthLayout({ theme, onToggleTheme, children }: { theme: ColorTheme; onToggleTheme: () => void; children: React.ReactNode }) {
  return (
    <main className="authPage">
      <header className="authTopbar">
        <div className="brandLockup"><BrandMark /><span>Skills Vault</span></div>
        <ThemeToggle theme={theme} onToggle={onToggleTheme} />
      </header>
      <div className="authCenter">{children}</div>
      <footer className="authFooter">
        <span><i className="statusDot" /> {backendLabel}</span>
        <span>{backendHost}</span>
      </footer>
    </main>
  );
}

export function AuthPage({ theme, onToggleTheme, cliName, error, onCredential, onError }: {
  theme: ColorTheme;
  onToggleTheme: () => void;
  cliName: string;
  error: string;
  onCredential: (credential: string) => void;
  onError: (message: string) => void;
}) {
  const googleButtonRef = useRef<HTMLDivElement | null>(null);
  const callbacks = useRef({ onCredential, onError });
  callbacks.current = { onCredential, onError };

  useEffect(() => {
    if (!googleClientID || !googleButtonRef.current) return;
    let cancelled = false;
    const render = () => {
      if (cancelled || !window.google || !googleButtonRef.current) return;
      window.google.accounts.id.initialize({
        client_id: googleClientID,
        callback: (response) => {
          if (response.credential) {
            callbacks.current.onCredential(response.credential);
          } else {
            callbacks.current.onError("Google did not return an identity token.");
          }
        },
      });
      googleButtonRef.current.innerHTML = "";
      window.google.accounts.id.renderButton(googleButtonRef.current, {
        theme: theme === "dark" ? "filled_black" : "outline",
        size: "large",
        type: "standard",
        shape: "rectangular",
        text: "continue_with",
        width: 296,
      });
    };
    if (window.google) {
      render();
      return () => { cancelled = true; };
    }
    const script = document.createElement("script");
    script.src = "https://accounts.google.com/gsi/client";
    script.async = true;
    script.defer = true;
    script.onload = render;
    script.onerror = () => callbacks.current.onError("Could not load Google sign-in.");
    document.head.appendChild(script);
    return () => { cancelled = true; };
  }, [theme]);

  return (
    <AuthLayout theme={theme} onToggleTheme={onToggleTheme}>
      <section className="authCard" aria-labelledby="auth-title">
        <div className="authCardIcon">{cliName ? <TerminalSquare size={18} /> : <LockKeyhole size={18} />}</div>
        <h1 id="auth-title">{cliName ? `Authorize ${cliName}` : "Sign in to the vault"}</h1>
        <p className="authLead">
          {cliName
            ? "Sign in with Google to create a scoped key for the CLI on this machine."
            : "Skills and credentials for the Whagons team's coding agents."}
        </p>
        <div className="googleButtonHost" ref={googleButtonRef} aria-label="Sign in with Google" />
        {error ? <div className="authError" role="alert">{error}</div> : null}
        {!cliName ? <p className="authHint">Invited? Use the exact Google email address the workspace owner entered.</p> : null}
      </section>
      <ul className="authFacts" aria-label="What the vault holds">
        <li><BookOpenText size={15} /><span><strong>Skills</strong> reviewed SKILL.md files, synced to every agent</span></li>
        <li><KeyRound size={15} /><span><strong>Credentials</strong> injected at run time, never printed</span></li>
        <li><LockKeyhole size={15} /><span><strong>Access</strong> per-project roles and expiring keys</span></li>
      </ul>
    </AuthLayout>
  );
}
