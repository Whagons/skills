import { useEffect, useState, type FormEvent } from "react";
import { ChevronDown, Clipboard, KeyRound, TerminalSquare } from "lucide-react";
import { api, backendFeatures, useMutation } from "@backend";
import { useVault } from "../app/context";
import { Button } from "../components/ui/button";
import { EmptyState, Field, PageHeader, Section } from "../components/common";
import { agentSetupInstructions } from "../app/agent-setup";
import { formatDate, timeAgo } from "../lib/format";
import type { APIKeyRecord, CreateAPIKeyResult } from "../lib/types";

const readOnlyScopes = ["skills:read", "board:read", "board:write"];
const scopeLabels: [string, string][] = [
  ["skills:read", "Read approved skills"],
  ["skills:write", "Upload skills for review"],
  ["credentials:read", "Use credentials"],
  ["credentials:write", "Manage credentials"],
  ["credentials:manage-shared", "Manage shared credentials"],
  ["board:read", "Read message board"],
  ["board:write", "Post & claim board threads"],
  ["audit:read", "Read workspace audit metadata"],
  ["keys:read", "List API keys"],
  ["keys:revoke", "Revoke other keys"],
];

export function ApiKeysPage() {
  const { sessionToken, activeAPIKeys, permittedKeyScopes, isWorkspaceOwner, accessState, runGuarded, notify, copyText } = useVault();
  const keyScopes = isWorkspaceOwner && backendFeatures.accessLog ? [...permittedKeyScopes, "audit:read"] : permittedKeyScopes;
  const createAPIKey = useMutation(api.apiKeys.create);
  const revokeAPIKey = useMutation(api.apiKeys.revoke);
  const [freshAPIKey, setFreshAPIKey] = useState("");
  const [apiKeyName, setAPIKeyName] = useState("");
  const [apiKeyScopes, setAPIKeyScopes] = useState<string[]>(readOnlyScopes);
  const [apiKeyExpiry, setAPIKeyExpiry] = useState("30");
  const [busy, setBusy] = useState(false);
  const [showSetup, setShowSetup] = useState(false);

  useEffect(() => {
    if (!freshAPIKey) return;
    const timeout = window.setTimeout(() => setFreshAPIKey(""), 60_000);
    return () => window.clearTimeout(timeout);
  }, [freshAPIKey]);

  async function makeAPIKey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = apiKeyName.trim();
    if (!name || busy) return;
    setBusy(true);
    await runGuarded(async () => {
      const neverExpires = apiKeyExpiry === "never";
      const result = await createAPIKey({
        sessionToken,
        name,
        scopes: apiKeyScopes.filter(scope => keyScopes.includes(scope)),
        expires_in_days: neverExpires ? 0 : Number(apiKeyExpiry),
        never_expires: neverExpires,
      }) as CreateAPIKeyResult;
      setFreshAPIKey(result.apiKey);
      setAPIKeyName("");
      notify(`Created ${result.record.name}`);
    });
    setBusy(false);
  }

  function toggleAPIKeyScope(scope: string) {
    setAPIKeyScopes((current) => {
      if (current.includes(scope)) {
        const next = current.filter((item) => item !== scope);
        return scope === "board:read" ? next.filter((item) => item !== "board:write") : next;
      }
      if (scope === "board:write" && !current.includes("board:read")) {
        return [...current, "board:read", "board:write"];
      }
      return [...current, scope];
    });
  }

  async function revoke(key: APIKeyRecord) {
    await runGuarded(async () => {
      await revokeAPIKey({ sessionToken, id: key.id });
      notify(`Revoked ${key.name}`);
    });
  }

  return (
    <div className="page">
      <PageHeader
        title="API keys"
        description="Keys for the CLI and agents. A new key's value is shown once. Prefer whagons-dev setup, which creates a key through the browser."
        actions={<Button type="button" variant="outline" size="sm" onClick={() => void copyText(agentSetupInstructions(), "Copied agent setup")}><Clipboard size={14} /> Copy setup</Button>}
      />

      {freshAPIKey ? (
        <div className="freshKey" role="status">
          <div className="freshKeyText">
            <strong>Copy this key now</strong>
            <span>It will not be shown again. Hand it to the agent through a secure channel.</span>
          </div>
          <code>{freshAPIKey}</code>
          <Button type="button" variant="default" size="sm" onClick={() => void copyText(freshAPIKey, "Copied API key")}><Clipboard size={14} /> Copy key</Button>
        </div>
      ) : null}

      <Section title="Create a key">
        <form className="keyForm" onSubmit={(event) => void makeAPIKey(event)}>
          <Field label="Name">
            <input
              className="ui-input"
              value={apiKeyName}
              onChange={(event) => setAPIKeyName(event.target.value)}
              placeholder="e.g. Gabriel's laptop"
              maxLength={80}
              autoComplete="off"
              required
            />
          </Field>
          <Field label="Expires after">
            <select className="ui-select" value={apiKeyExpiry} onChange={(event) => setAPIKeyExpiry(event.target.value)}>
              <option value={7}>7 days</option>
              <option value={30}>30 days</option>
              <option value={90}>90 days</option>
              <option value={365}>1 year</option>
              <option value="never">Never expires</option>
            </select>
          </Field>
          <fieldset className="scopeGrid">
            <legend className="fieldLabel">Permissions</legend>
            {scopeLabels.filter(([scope]) => keyScopes.includes(scope)).map(([scope, label]) => (
              <label key={scope} className="checkOption">
                <input type="checkbox" checked={apiKeyScopes.includes(scope)} onChange={() => toggleAPIKeyScope(scope)} />
                <span>{scope === "credentials:write" && accessState?.credential_self_service && !isWorkspaceOwner ? "Write credentials within your access" : label}<small className="mono">{scope}</small></span>
              </label>
            ))}
          </fieldset>
          <div className="formActions">
            <Button type="submit" variant="default" disabled={busy || !apiKeyScopes.some(scope => keyScopes.includes(scope))}>
              <KeyRound size={14} />
              Create key
            </Button>
          </div>
        </form>
      </Section>

      <Section title="Active keys" description="Your keys and any workspace keys your role can view.">
        {activeAPIKeys.length === 0 ? (
          <EmptyState icon={<KeyRound size={18} />} title="No active API keys">Keys you create, or that the CLI creates during setup, appear here.</EmptyState>
        ) : (
          <div className="tableWrap">
            <table className="dataTable">
              <thead>
                <tr><th>Name</th><th>Key</th><th>Permissions</th><th>Created</th><th>Expires</th><th aria-label="Actions" /></tr>
              </thead>
              <tbody>
                {activeAPIKeys.map((key) => (
                  <tr key={key.id}>
                    <td className="cellStrong">{key.name}</td>
                    <td className="mono">{key.prefix}…</td>
                    <td><span className="scopeList">{key.scopes.map((scope) => <span key={scope} className="scopeChip">{scope}</span>)}</span></td>
                    <td title={formatDate(key.created_at)}>{timeAgo(key.created_at)}</td>
                    <td>{key.expires_at ? formatDate(key.expires_at) : "Never expires"}</td>
                    <td className="cellActions">
                      <Button type="button" variant="ghost" size="sm" className="dangerButton" disabled={!isWorkspaceOwner && !key.can_revoke} onClick={() => void revoke(key)}>
                        Revoke
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Section
        title={<span className="sectionTitleIcon"><TerminalSquare size={15} /> Agent handoff</span>}
        description="A complete bootstrap prompt for Codex, Claude Code or another agent. It never contains a live key."
        actions={<>
          <Button type="button" variant="ghost" size="sm" aria-expanded={showSetup} onClick={() => setShowSetup((value) => !value)}>
            <ChevronDown size={14} className={showSetup ? "rotate180" : undefined} /> {showSetup ? "Hide" : "Show"}
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => void copyText(agentSetupInstructions(), "Copied agent handoff")}><Clipboard size={14} /> Copy</Button>
        </>}
      >
        {showSetup ? <pre className="codeBlock">{agentSetupInstructions()}</pre> : null}
      </Section>
    </div>
  );
}
