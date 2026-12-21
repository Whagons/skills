import { describe, expect, it } from "vitest";
import { admin, fails, ok, team } from "./helpers";

describe("owner CLI audit log", () => {
  it("requires an explicit owner key and limits the response to safe metadata", async () => {
    const t = await team();
    await fails("apiKeys.create", { sessionToken: t.member, scopes: ["audit:read"] }, /unsupported/);
    await fails("access.saveRole", { sessionToken: t.owner, role: { name: "Custom", scopes: ["audit:read"] } }, /unsupported/);
    const owner = await ok("apiKeys.create", { sessionToken: t.owner, scopes: ["keys:read", "credentials:read"] });
    await fails("agent.audit.list", { apiKey: owner.apiKey }, /missing required scope audit:read/);
    const reader = await ok("apiKeys.create", { sessionToken: t.owner, scopes: ["audit:read"] });
    const apiKey = reader.apiKey;
    await fails("agent.credentials.list", { apiKey }, /missing required scope credentials:read/);
    for (const invalid of [{ limit: 101 }, { limit: 0 }, { before_id: -1 }, { before_id: 1.5 }, { outcome: "allowed" }]) {
      await fails("agent.audit.list", { apiKey, ...invalid });
    }
    const name = "synthetic-credential";
    await ok("credentials.save", { sessionToken: t.owner, name, value: "private-fixture" });
    const agent = await ok("apiKeys.create", { sessionToken: t.member, name: "Development laptop", scopes: ["credentials:read"] });
    const first = await ok("agent.credentials.get", { apiKey: agent.apiKey, name, client: "cli:exec:codex" });
    expect(first.audit_id).toBeGreaterThan(0);
    const other = await ok("agent.credentials.get", { apiKey: agent.apiKey, name, client: "arbitrary-sensitive-label" });
    expect(other.audit_id).toBeUndefined();
    await fails("agent.credentials.get", { apiKey: agent.apiKey, name: "private-typo" }, /not found/);
    const filters = { apiKey, action: "credential.read", outcome: "ok", credential: name, limit: 1 };
    const newest = await ok("agent.audit.list", filters);
    expect(newest.events).toHaveLength(1);
    expect(newest.events[0].client).toBe("");
    expect(newest.next_cursor).toEqual(newest.events[0].id);
    const older = await ok("agent.audit.list", { ...filters, before_id: newest.next_cursor });
    expect(older.next_cursor).toBeNull();
    expect(older.events).toEqual([{
      id: first.audit_id, at: expect.any(String), action: "credential.read", target_type: "credential",
      actor_email: "member@fixtures.invalid", via: "api_key", api_key_id: agent.record.id,
      key_name: "Development laptop", client: "cli:exec:codex", target_name: name, outcome: "ok", output_masked: 0,
    }]);
    expect(JSON.stringify(await ok("agent.audit.list", { apiKey }))).not.toMatch(/private-fixture|private-typo|arbitrary-sensitive-label|skv_/);
    await ok("apiKeys.revoke", { sessionToken: t.owner, id: reader.record.id });
    await fails("agent.audit.list", { apiKey }, /invalid api key/);
  });

  it("binds masking reports to the calling key and preserves the flag on restore", async () => {
    const t = await team();
    const { apiKey } = await ok("apiKeys.create", { sessionToken: t.owner, scopes: ["audit:read", "credentials:read"] });
    const other = await ok("apiKeys.create", { sessionToken: t.owner, scopes: ["credentials:read"] });
    await ok("credentials.save", { sessionToken: t.owner, name: "fixture", value: "hidden-value" });
    const { audit_id } = await ok("agent.credentials.get", { apiKey, name: "fixture", client: "cli:exec:claude" });
    await ok("agent.credentials.reportMask", { apiKey: other.apiKey, audit_id });
    expect((await ok("agent.audit.list", { apiKey, masked_only: true })).events).toEqual([]);
    await fails("agent.credentials.reportMask", { apiKey, audit_id: -1 }, /invalid audit id/);
    for (let n = 0; n < 2; n++) await ok("agent.credentials.reportMask", { apiKey, audit_id });
    const events = (await ok("agent.audit.list", { apiKey, masked_only: true })).events;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ id: audit_id, client: "cli:exec:claude", output_masked: 1 });
    const exported = await admin("export", { query: "?audit=1" });
    expect(exported.status).toBe(200);
    const result = await admin("import", { body: exported.body.result, query: "?replace=1" });
    expect(result.status).toBe(200);
    const browser = await ok("audit.credentialReads", { sessionToken: t.owner, masked_only: true });
    expect(browser).toHaveLength(1);
    expect(browser[0]).toMatchObject({ client: "cli:exec:claude", output_masked: 1 });
  });
});
