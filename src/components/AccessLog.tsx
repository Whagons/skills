// Owner-only access log: recent credential reads (who, what, when, allowed or
// denied), filterable by person, API key and secret. Values never appear here;
// the vault only records which secret was requested.
import { useEffect, useState } from "react";
import { History, RefreshCw } from "lucide-react";
import { useConvex } from "@backend";
import { Button } from "./ui/button";
import { EmptyState, PageHeader } from "./common";
import { timeAgo } from "../lib/format";

const credentialReads = { kind: "query", path: "audit.credentialReads" } as const;

export type CredentialRead = {
  id: number;
  at: string;
  actor_email: string;
  via: string;
  api_key_id: string;
  api_key_name: string;
  api_key_prefix: string;
  client?: string;
  output_masked?: number;
  credential_id: string;
  credential_name: string;
  result: "allowed" | "denied" | "failed";
  detail: string;
};

type Option = { id: string; label: string };

export function AccessLog({ sessionToken, people, keys, secrets }: {
  sessionToken: string;
  people: string[];
  keys: Option[];
  secrets: Option[];
}) {
  const client = useConvex();
  const [person, setPerson] = useState("");
  const [key, setKey] = useState("");
  const [secret, setSecret] = useState("");
  const [maskedOnly, setMaskedOnly] = useState(false);
  const [reload, setReload] = useState(0);
  const [state, setState] = useState<{ status: "loading" | "ready" | "error"; rows: CredentialRead[]; error: string }>({ status: "loading", rows: [], error: "" });

  useEffect(() => {
    let cancelled = false;
    setState((current) => ({ ...current, status: "loading" }));
    client.query<CredentialRead[]>(credentialReads, { sessionToken, actor_email: person, api_key_id: key, credential_id: secret, masked_only: maskedOnly, limit: 200 })
      .then((rows) => { if (!cancelled) setState({ status: "ready", rows, error: "" }); })
      .catch((error: unknown) => { if (!cancelled) setState({ status: "error", rows: [], error: error instanceof Error ? error.message : "Could not load the access log" }); });
    return () => { cancelled = true; };
  }, [client, sessionToken, person, key, secret, maskedOnly, reload]);

  const filtered = person || key || secret || maskedOnly;
  return (
    <div className="page">
      <PageHeader
        title="Access log"
        description="Every time a person or API key asked for a secret's value, newest first. Values are never logged."
        actions={<Button type="button" variant="outline" size="sm" onClick={() => setReload((value) => value + 1)}><RefreshCw size={14} /> Refresh</Button>}
      />
      <div className="tableToolbar accessLogFilters" role="group" aria-label="Filter credential reads">
        <label className="checkOption">
          <input type="checkbox" checked={maskedOnly} onChange={(event) => setMaskedOnly(event.target.checked)} />
          <span>Masked output only</span>
        </label>
        <label className="inlineSelect"><span>Person</span>
          <select className="ui-select" value={person} onChange={(event) => setPerson(event.target.value)}>
            <option value="">Everyone</option>
            {people.map((email) => <option key={email} value={email}>{email}</option>)}
          </select>
        </label>
        <label className="inlineSelect"><span>API key</span>
          <select className="ui-select" value={key} onChange={(event) => setKey(event.target.value)}>
            <option value="">Any key or browser</option>
            {keys.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </label>
        <label className="inlineSelect"><span>Secret</span>
          <select className="ui-select" value={secret} onChange={(event) => setSecret(event.target.value)}>
            <option value="">All secrets</option>
            {secrets.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </label>
      </div>
      {state.status === "error" ? <p className="inlineError" role="alert">Could not load the access log: {state.error}</p> : null}
      {state.status !== "error" && state.rows.length === 0 ? (
        <EmptyState icon={<History size={18} />} title={state.status === "loading" ? "Loading…" : filtered ? "No reads match these filters" : "No credential reads yet"} />
      ) : null}
      {state.rows.length > 0 ? (
        <div className="tableWrap panel">
          <table className="dataTable">
            <thead>
              <tr><th>When</th><th>Who</th><th>Through</th><th>Reported client</th><th>Secret</th><th>Result</th></tr>
            </thead>
            <tbody>
              {state.rows.map((row) => (
                <tr key={row.id}>
                  <td className="nowrap"><time dateTime={row.at} title={new Date(row.at).toLocaleString()}>{timeAgo(row.at)}</time></td>
                  <td>{row.actor_email || "Unknown"}</td>
                  <td>{row.via === "api_key" ? <span className="mono">{row.api_key_name || "API key"}</span> : "Browser"}</td>
                  <td>
                    {row.client === "cli:exec:codex" ? "CLI · Codex" : row.client === "cli:exec:claude" ? "CLI · Claude" : row.client === "cli:exec" ? "CLI" : "—"}
                    {row.output_masked === 1 ? <span className="scopeChip" title="The CLI reported masking matching output before forwarding it.">Output masked</span> : null}
                  </td>
                  <td className="mono">{row.credential_name || row.credential_id || "—"}</td>
                  <td><span className={`resultTag resultTag--${row.result}`} title={row.result === "allowed" ? "" : row.detail}>{row.result}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}
