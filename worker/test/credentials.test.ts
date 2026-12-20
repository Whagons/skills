import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret } from "../src/crypto";
import vectors from "./fixtures/go-vectors.json";
import { OWNER_EMAIL, admin, call, fails, login, membershipID, ok, team } from "./helpers";

function vaultStub() {
  return env.VAULT.get(env.VAULT.idFromName("vault"));
}

async function storedValue(id: string): Promise<string> {
  return runInDurableObject(vaultStub(), async (_instance, state) => {
    return String(state.storage.sql.exec("select secret_value from skill_credentials where id = ?", id).one().secret_value);
  });
}

describe("credential encryption", () => {
  it("decrypts ciphertext produced by the Go backend", async () => {
    for (const item of vectors.encv2) {
      const out = await decryptSecret({ current: vectors.key }, item.owner, item.id, item.stored);
      expect(out.value).toBe(item.value);
      expect(out.migrate).toBe(false);
    }
    const rotated = await decryptSecret({ current: vectors.key, previous: vectors.previousKey }, vectors.rotated.owner, vectors.rotated.id, vectors.rotated.stored);
    expect(rotated.migrate).toBe(true);
    const legacy = await decryptSecret({ current: vectors.key }, "x", "y", vectors.encv1.stored);
    expect(legacy).toMatchObject({ value: "legacy fixture", migrate: true, format: "encv1" });
  });

  it("binds ciphertext to its workspace and credential id", async () => {
    const stored = await encryptSecret({ current: vectors.key }, "google:1", "cred-1", "v");
    expect(stored).toMatch(/^encv2:[0-9a-f]{12}:[A-Za-z0-9+/]+$/);
    await expect(decryptSecret({ current: vectors.key }, "google:2", "cred-1", stored)).rejects.toThrow("credential decryption failed");
    await expect(decryptSecret({ current: vectors.key }, "google:1", "cred-2", stored)).rejects.toThrow("credential decryption failed");
  });

  it("fails closed without a key", async () => {
    await expect(encryptSecret({ current: "" }, "o", "i", "v")).rejects.toThrow("SKILLS_SECRET_KEY must be configured");
    await expect(encryptSecret({ current: "abcd" }, "o", "i", "v")).rejects.toThrow("exactly 32 bytes");
  });

  it("stores only ciphertext, never returns values in lists, and audits every read", async () => {
    const { sessionToken } = await login(OWNER_EMAIL, "100");
    const saved = await ok("credentials.save", { sessionToken, name: "coolify-fixture", summary: "token", value: '{"token":"fixture-value"}' });
    expect(saved).not.toHaveProperty("value");
    expect(await storedValue(saved.id)).toMatch(/^encv2:/);
    expect(await storedValue(saved.id)).not.toContain("fixture-value");
    const listed = JSON.stringify(await ok("credentials.list", { sessionToken }));
    expect(listed).not.toContain("fixture-value");
    expect(JSON.stringify(await ok("credentials.sync", { sessionToken, ownerId: "google:100" }))).not.toContain("fixture-value");
    const key = await ok("apiKeys.create", { sessionToken, scopes: ["credentials:read"] });
    expect((await ok("agent.credentials.get", { apiKey: key.apiKey, name: "COOLIFY-FIXTURE" })).value).toBe('{"token":"fixture-value"}');
    await fails("agent.credentials.get", { apiKey: key.apiKey, name: "missing" }, "credential not found");
    const audit = await ok("audit.list", { sessionToken });
    const reads = audit.filter((event: any) => event.action === "credential.read");
    expect(reads.map((event: any) => event.outcome)).toEqual(["error", "ok"]);
    expect(reads[1]).toMatchObject({ via: "api_key", api_key_id: key.record.id, target_name: "coolify-fixture", actor_email: OWNER_EMAIL });
    expect(JSON.stringify(audit)).not.toContain("fixture-value");
  });

  it("migrates legacy and old-key rows on read", async () => {
    const { sessionToken } = await login(OWNER_EMAIL, "100");
    const saved = await ok("credentials.save", { sessionToken, name: "legacy", value: "placeholder" });
    await runInDurableObject(vaultStub(), async (_instance, state) => {
      state.storage.sql.exec("update skill_credentials set secret_value = ? where id = ?", "plain fixture", saved.id);
    });
    expect((await ok("credentials.get", { sessionToken, id: saved.id })).value).toBe("plain fixture");
    expect(await storedValue(saved.id)).toMatch(/^encv2:/);
  });

  it("enforces names, sizes and uniqueness", async () => {
    const { sessionToken } = await login(OWNER_EMAIL, "100");
    await fails("credentials.save", { sessionToken, name: "", value: "x" }, "credential name is required");
    await fails("credentials.save", { sessionToken, name: "x", value: "" }, "credential value is required");
    await fails("credentials.save", { sessionToken, name: "x", value: "v".repeat((256 << 10) + 1) }, "credential value exceeds the 262144-byte limit");
    const first = await ok("credentials.save", { sessionToken, name: "Shared", value: "1" });
    const again = await ok("credentials.save", { sessionToken, name: " shared ", value: "2" });
    expect(again.id).toBe(first.id);
    expect(await ok("credentials.list", { sessionToken })).toHaveLength(1);
    expect(await ok("credentials.delete", { sessionToken, id: first.id })).toEqual({ deleted: true });
  });

  it("lists credential reads for the owner, filterable by person, key and secret", async () => {
    const t = await team();
    const a = await ok("credentials.save", { sessionToken: t.owner, name: "secret-a", value: "va" });
    const b = await ok("credentials.save", { sessionToken: t.owner, name: "secret-b", value: "vb" });
    const limited = await ok("access.saveRole", { sessionToken: t.owner, role: { name: "Only A", scopes: ["credentials:read"], credential_ids: [a.id] } });
    await ok("access.assignRole", { sessionToken: t.owner, id: await membershipID(t.owner, "member@fixtures.invalid"), role_id: limited.id });
    const memberKey = await ok("apiKeys.create", { sessionToken: t.member, name: "member laptop", scopes: ["credentials:read"] });
    await ok("agent.credentials.get", { apiKey: memberKey.apiKey, name: "secret-a" });
    await fails("agent.credentials.get", { apiKey: memberKey.apiKey, name: "secret-b" }, /does not allow/);
    await ok("credentials.get", { sessionToken: t.owner, id: b.id });

    const all = await ok("audit.credentialReads", { sessionToken: t.owner });
    expect(all.map((e: any) => [e.actor_email, e.credential_name, e.result, e.api_key_name])).toEqual([
      [OWNER_EMAIL, "secret-b", "allowed", ""],
      ["member@fixtures.invalid", "secret-b", "denied", "member laptop"],
      ["member@fixtures.invalid", "secret-a", "allowed", "member laptop"],
    ]);
    expect(await ok("audit.credentialReads", { sessionToken: t.owner, actor_email: OWNER_EMAIL })).toHaveLength(1);
    expect(await ok("audit.credentialReads", { sessionToken: t.owner, api_key_id: memberKey.record.id })).toHaveLength(2);
    const onlyB = await ok("audit.credentialReads", { sessionToken: t.owner, credential_id: b.id });
    expect(onlyB.map((e: any) => e.result)).toEqual(["allowed", "denied"]);
    expect(JSON.stringify(all)).not.toMatch(/"va"|"vb"/);
    await fails("audit.credentialReads", { sessionToken: t.member }, "only the workspace owner can read the audit log");
  });
});

describe("personal and shared credential permissions", () => {
  async function people() {
    const t = await team();
    const role = await ok("access.saveRole", { sessionToken: t.owner, role: { name: "Skills only", scopes: ["skills:read"] } });
    const invite = await ok("team.invite", { sessionToken: t.owner, email: "other@fixtures.invalid", role_id: role.id });
    const { sessionToken: other } = await login("other@fixtures.invalid", "300");
    await fails("credentials.save", { sessionToken: other, name: "pending", value: "dummy" }, "accept or reject");
    await ok("team.invitations.accept", { sessionToken: other, id: invite.id });
    return { ...t, other, role };
  }

  const scopedKey = async (sessionToken: string, scopes = ["credentials:read", "credentials:write"]) =>
    (await ok("apiKeys.create", { sessionToken, scopes })).apiKey as string;

  it("isolates personal names, details and writes, and keeps legacy grants shared", async () => {
    const t = await people();
    const legacy = await ok("credentials.save", { sessionToken: t.owner, name: "token", value: "legacy fixture" });
    await runInDurableObject(vaultStub(), async (_instance, state) => {
      // Even attribution from an older shared-only build does not prove privacy.
      state.storage.sql.exec("update skill_credentials set created_by = 'google:200' where id = ?", legacy.id);
    });
    const memberKey = await scopedKey(t.member);
    const otherKey = await scopedKey(t.other);
    const ownerKey = await scopedKey(t.owner);
    const memberPersonal = await ok("credentials.save", { sessionToken: t.member, id: "credential-token", name: "token", value: "member dummy" });
    const otherPersonal = await ok("agent.credentials.save", { apiKey: otherKey, id: "credential-token", name: "TOKEN", value: "other dummy", created_by: "google:200" });
    expect(new Set([memberPersonal.id, otherPersonal.id, legacy.id]).size).toBe(3);
    expect((await ok("agent.credentials.get", { apiKey: memberKey, name: "token" })).value).toBe("legacy fixture");
    expect((await ok("agent.credentials.get", { apiKey: memberKey, name: "token", visibility: "personal" })).value).toBe("member dummy");
    expect((await ok("agent.credentials.get", { apiKey: otherKey, name: "token" })).value).toBe("other dummy");
    await fails("agent.credentials.get", { apiKey: otherKey, name: "token", visibility: "shared" }, /does not allow/);
    expect((await ok("agent.credentials.list", { apiKey: otherKey })).map((row: any) => row.id)).toEqual([otherPersonal.id]);
    const { state, vault } = await ok("access.snapshot", { sessionToken: t.other });
    expect(state.credential_shared_projects).toEqual([]);
    expect(vault.credentials).toEqual([expect.objectContaining({ id: otherPersonal.id, can_manage: true, visibility: "personal" })]);
    expect(JSON.stringify(vault)).not.toContain("other dummy");
    const ownerRows = await ok("credentials.sync", { sessionToken: t.owner, ownerId: t.workspace });
    expect(ownerRows).toHaveLength(3);
    expect(ownerRows.every((row: any) => !Object.hasOwn(row, "value"))).toBe(true);
    expect((await ok("agent.credentials.get", { apiKey: ownerKey, id: otherPersonal.id })).value).toBe("other dummy");
    const ownerWriter = await scopedKey(t.owner, ["credentials:write"]);
    await fails("agent.credentials.get", { apiKey: ownerWriter, id: otherPersonal.id }, "api key is missing required scope credentials:read");
    const reader = await scopedKey(t.other, ["credentials:read"]);
    await fails("agent.credentials.save", { apiKey: reader, id: otherPersonal.id, name: "token", value: "dummy" }, "api key is missing required scope credentials:write");
    await fails("agent.credentials.delete", { apiKey: reader, id: otherPersonal.id }, "api key is missing required scope credentials:write");

    for (const [prefix, auth] of [["", { sessionToken: t.member }], ["agent.", { apiKey: memberKey }]] as const) {
      expect((await fails(`${prefix}credentials.get`, { ...auth, id: otherPersonal.id }, "credential not found")).status).toBe(404);
      expect((await fails(`${prefix}credentials.save`, { ...auth, id: otherPersonal.id, name: "inaccessible", value: "dummy" }, "credential not found")).status).toBe(404);
      expect(await ok(`${prefix}credentials.delete`, { ...auth, id: otherPersonal.id })).toEqual({ deleted: false });
      for (const selector of [
        { id: legacy.id, name: "replacement" },
        { name: " TOKEN ", visibility: "shared" },
        { id: memberPersonal.id, name: "promotion", visibility: "shared" },
        { name: "new shared", visibility: "shared" },
      ]) {
        await fails(`${prefix}credentials.save`, { ...auth, value: "dummy", ...selector }, "explicit shared credential grant");
      }
      await fails(`${prefix}credentials.delete`, { ...auth, id: legacy.id }, "explicit shared credential grant");
    }
    await fails("apiKeys.create", { sessionToken: t.member, scopes: ["credentials:manage-shared"] }, "requested key permissions exceed your role");
    await fails("credentials.save", { sessionToken: t.other, name: "token", value: "dummy", create_only: true }, /already exists/);
    const renamed = await ok("credentials.save", { sessionToken: t.other, id: otherPersonal.id, name: "renamed", value: "rotated dummy" });
    expect(renamed.visibility).toBe("personal");
    expect(renamed.id).toBe(otherPersonal.id);

    const exported = await admin("export");
    expect(exported.status).toBe(200);
    expect(exported.body.result.tables.skill_credentials).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: memberPersonal.id, created_by: "google:200", visibility: "personal" }),
      expect.objectContaining({ id: otherPersonal.id, created_by: "google:300", visibility: "personal" }),
      expect.objectContaining({ id: legacy.id, visibility: "shared" }),
    ]));
    expect((await admin("import", { body: exported.body.result, query: "?replace=1" })).status).toBe(200);
    expect(await ok("agent.credentials.delete", { apiKey: otherKey, id: otherPersonal.id })).toEqual({ deleted: true });
    expect(await ok("credentials.delete", { sessionToken: t.owner, id: memberPersonal.id })).toEqual({ deleted: true });
    await ok("team.remove", { sessionToken: t.owner, id: await membershipID(t.owner, "other@fixtures.invalid") });
    await fails("credentials.save", { sessionToken: t.other, name: "removed", value: "dummy" }, /membership is no longer active|invalid session/);
    await fails("agent.credentials.save", { apiKey: otherKey, name: "removed", value: "dummy" }, /no longer a workspace member|invalid api key/);
  });

  it("requires a separate shared grant and key scope, including after promotion", async () => {
    const t = await people();
    const memberID = await membershipID(t.owner, "other@fixtures.invalid");
    const role = await ok("access.saveRole", { sessionToken: t.owner, role: {
      name: "Manage shared credentials", scopes: ["credentials:read", "credentials:manage-shared"], all_credentials: true,
    } });
    await ok("access.assignRole", { sessionToken: t.owner, id: memberID, role_id: role.id });
    const narrowKey = await scopedKey(t.other);
    const manageKey = await scopedKey(t.other, ["credentials:read", "credentials:write", "credentials:manage-shared"]);
    const existing = await ok("credentials.save", { sessionToken: t.owner, name: "shared-token", value: "owner dummy" });
    const personal = await ok("credentials.save", { sessionToken: t.other, name: "to-promote", value: "personal dummy" });
    const second = await ok("credentials.save", { sessionToken: t.member, name: "private", value: "private dummy" });
    await fails("access.saveRole", { sessionToken: t.owner, role: { name: "Cannot grant personal", scopes: ["credentials:read"], credential_ids: [second.id] } }, /no longer exists/);
    await fails("agent.credentials.get", { apiKey: manageKey, id: second.id }, "credential not found");
    await fails("agent.credentials.save", { apiKey: narrowKey, id: personal.id, name: "to-promote", visibility: "shared", value: "dummy" }, "explicit shared credential grant");
    await fails("agent.credentials.save", { apiKey: manageKey, id: personal.id, name: "shared-token", visibility: "shared", value: "dummy" }, /already exists/);
    const promoted = await ok("agent.credentials.save", { apiKey: manageKey, id: personal.id, name: "to-promote", visibility: "shared", value: "promoted dummy" });
    expect(promoted).toMatchObject({ id: personal.id, visibility: "shared" });
    expect((await ok("credentials.get", { sessionToken: t.member, id: promoted.id })).value).toBe("promoted dummy");
    await ok("credentials.save", { sessionToken: t.other, id: existing.id, name: "shared-token", value: "authorized rotation" });
    const created = await ok("agent.credentials.save", { apiKey: manageKey, name: "shared-new", visibility: "shared", value: "dummy" });
    expect(await ok("agent.credentials.delete", { apiKey: manageKey, id: created.id })).toEqual({ deleted: true });
    await ok("access.assignRole", { sessionToken: t.owner, id: memberID, role_id: t.role.id });
    await fails("credentials.save", { sessionToken: t.other, id: promoted.id, name: "to-promote", value: "later" }, "explicit shared credential grant");
    await fails("agent.credentials.delete", { apiKey: manageKey, id: promoted.id }, "explicit shared credential grant");
    expect(await ok("credentials.delete", { sessionToken: t.owner, id: promoted.id })).toEqual({ deleted: true });
  });

  it("serializes concurrent inserts in the same personal namespace", async () => {
    const t = await team();
    const results = await Promise.all([
      call("credentials.save", { sessionToken: t.member, name: "race", value: "first", create_only: true }),
      call("credentials.save", { sessionToken: t.member, name: "RACE", value: "second", create_only: true }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    expect(await ok("credentials.list", { sessionToken: t.owner })).toEqual([results.find((result) => result.status === 200)?.result]);
  });
});
