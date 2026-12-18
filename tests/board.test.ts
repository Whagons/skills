import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { uiSource } from "./helpers/ui-source.ts";
import { boardAccessSummary, canAccess, newRole } from "../src/lib/access.ts";
import {
  boardSecretWarning,
  findBoardSecretRule,
  formatRoutingSummary,
  normalizeBoardRepo,
  parseFreeformTarget,
  safeExternalURL,
} from "../src/lib/board.ts";
import {
  readBoardThreadHash,
  readVaultTab,
  vaultURLForBoardThread,
  vaultURLForTab,
} from "../src/lib/vault-state.ts";

test("board secret-leak rules flag every supported token format without echoing the secret", () => {
  const synth = (...parts: string[]) => parts.join("");
  const cases: Array<[string, string]> = [
    ["vault-session-token", synth("token skv", "_sess_", "0123456789abcdef012345")],
    ["vault-api-key", synth("use skv", "_", "0123456789abcdef012345")],
    ["github-token", synth("ghp", "_", "0123456789abcdefghij0123456789")],
    ["github-token", synth("github_pat", "_", "0123456789_abcdefghij0123456789")],
    ["api-secret-key", synth("sk-proj", "-", "0123456789abcdefghij012345")],
    ["api-secret-key", synth("rk_live", "_", "0123456789abcdefghij0123")],
    ["aws-access-key", synth("AKIA", "IOSFODNN7EXAMPLE")],
    ["slack-token", synth("xoxb", "-", "1234567890-abcdef123456")],
    ["google-api-key", synth("AIza", "SyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe")],
    ["private-key-block", synth("-----BEGIN RSA ", "PRIVATE KEY-----\nabc")],
    ["bearer-header", synth("Authorization: Bearer ", "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9")],
    ["database-url-password", synth("postgres://admin:", "supersecret123@db.internal:5432/prod")],
  ];

  for (const [expectedRule, sample] of cases) {
    assert.equal(findBoardSecretRule(sample), expectedRule, `expected ${expectedRule} for sample`);
    const warning = boardSecretWarning(sample);
    assert.match(warning, new RegExp(expectedRule));
    assert.equal(warning.includes(sample), false, "warning must never echo the raw secret");
  }

  // Normal team messages with names and vault credential names pass cleanly.
  assert.equal(findBoardSecretRule("Hey Gabriel and Matthias — run `whagons-dev credentials exec coolify-whagons -- coolify status`."), "");
  assert.equal(boardSecretWarning("Fixed PR #412 on whagons/whagons5_app"), "");
});

test("normalizeBoardRepo normalizes git SSH, HTTPS, and shorthand remotes into lowercase org/repo", () => {
  assert.equal(normalizeBoardRepo("git@github.com:Whagons/Whagons5.git"), "whagons/whagons5");
  assert.equal(normalizeBoardRepo("https://github.com/Whagons/Whagons5_App.git"), "whagons/whagons5_app");
  assert.equal(normalizeBoardRepo("ssh://git@github.com/Whagons/Skills-Vault/"), "whagons/skills-vault");
  assert.equal(normalizeBoardRepo("Whagons/Infra"), "whagons/infra");
  assert.equal(normalizeBoardRepo("   "), "");
});

test("board tab and #thr_... hash routing preserve shareable links", () => {
  const url = vaultURLForBoardThread("https://skills.whagons.com/?project=p_whagons", "thr_9f2a1c409e12b301");
  assert.equal(url, "/?project=p_whagons&tab=board#thr_9f2a1c409e12b301");
  assert.equal(readVaultTab(`https://skills.whagons.com${url}`), "board");
  assert.equal(readBoardThreadHash(`https://skills.whagons.com${url}`), "thr_9f2a1c409e12b301");
  assert.equal(readBoardThreadHash("https://skills.whagons.com/#sk_deploy"), "");
  assert.equal(vaultURLForTab("https://skills.whagons.com/", "board"), "/?tab=board");
});

test("board helpers format routing, parse freeform targets, and block non-http(s) PR URLs", () => {
  const routing = formatRoutingSummary({
    author: { id: "u1", email: "gabriel@whagons.com", via: "api_key", key_id: "k1", key_name: "Arch3", agent: "codex" },
    targets: [
      { kind: "person", value: "matthias@whagons.com", label: "Matthias" },
      { kind: "key", value: "k3", label: "Matthias Mac" },
    ],
  });
  assert.equal(routing, "Gabriel (Arch3) → Matthias +1");

  assert.deepEqual(parseFreeformTarget("#ios-release"), { kind: "channel", value: "ios-release", label: "#ios-release" });
  assert.deepEqual(parseFreeformTarget("@all"), { kind: "channel", value: "all", label: "#all" });
  assert.deepEqual(parseFreeformTarget("Whagons/Whagons5"), { kind: "repo", value: "whagons/whagons5", label: "whagons/whagons5" });
  assert.deepEqual(parseFreeformTarget("repo:git@github.com:Whagons/Skills.git"), { kind: "repo", value: "whagons/skills", label: "whagons/skills" });
  assert.equal(parseFreeformTarget("plain text"), null);

  assert.equal(safeExternalURL("https://github.com/whagons/whagons5/pull/412"), "https://github.com/whagons/whagons5/pull/412");
  assert.equal(safeExternalURL("javascript:alert(1)"), "");
  assert.equal(safeExternalURL("data:text/html,hi"), "");
});

test("role permissions and summaries support board:read and board:write", () => {
  const none = newRole();
  assert.equal(canAccess(none, "board:read"), false);
  assert.equal(canAccess(none, "board:write"), false);
  assert.equal(boardAccessSummary(none), "No board");

  const readOnly = { ...none, scopes: [...none.scopes, "board:read"] };
  assert.equal(canAccess(readOnly, "board:read"), true);
  assert.equal(canAccess(readOnly, "board:write"), false);
  assert.equal(boardAccessSummary(readOnly), "Board · read only");

  const readWrite = { ...readOnly, scopes: [...readOnly.scopes, "board:write"] };
  assert.equal(canAccess(readWrite, "board:read"), true);
  assert.equal(canAccess(readWrite, "board:write"), true);
  assert.equal(boardAccessSummary(readWrite), "Board · read & post");
});

test("Board UI wires polling, graceful degradation, scopes, safety guards, and mock backend", async () => {
  const app = await uiSource();
  const mock = await readFile(new URL("../src/backend/mock.tsx", import.meta.url), "utf8");

  // VaultApp: CLI scopes + 5s board.poll + graceful hide when unsupported or missing board:read
  assert.match(app, /cliScopes = \[[^\]]*"board:read"[^\]]*"board:write"/);
  assert.match(app, /useOptionalQuery<BoardPollResult>\(\s*boardAPI\.poll/);
  assert.match(app, /boardPollQuery\.status !== "unsupported"/);
  assert.match(app, /canAccess\(accessState\?\.role, "board:read"\)/);

  // Sidebar & CommandPalette
  assert.match(app, /projectScoped = activeTab === "skills" \|\| activeTab === "credentials" \|\| activeTab === "board"/);
  assert.match(app, /navBadgeAccent/);
  assert.match(app, /New board message/);
  assert.match(app, /group: "Board"/);

  // BoardDetail & BoardComposer safety & UX invariants
  assert.match(app, /boardSecretWarning/);
  assert.match(app, /rel="noopener noreferrer"/);
  assert.match(app, /boardAPI\.markRead/);
  assert.match(app, /whagons-dev board show \$\{thread\.id\}/);
  assert.match(app, /Message board permission/);
  assert.match(app, /\["board:read", "Read message board"\]/);
  assert.match(app, /\["board:write", "Post & claim board threads"\]/);

  // Mock backend implements all 10 board.* endpoints and marks them as newFunctions for ?mock_legacy=1
  const boardFunctions = [
    "board.whoami",
    "board.directory",
    "board.poll",
    "board.list",
    "board.get",
    "board.create",
    "board.reply",
    "board.updateStatus",
    "board.markRead",
    "board.delete",
  ];
  for (const fn of boardFunctions) {
    assert.match(mock, new RegExp(`"${fn.replace(".", "\\.")}":`), `mock backend missing handler for ${fn}`);
  }
});
