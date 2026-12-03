import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { uiSource } from "./helpers/ui-source.ts";
import { withGonvexProject } from "../src/lib/gonvex-url.ts";

const productionRuntime = "gonvex.whagons.com";
const productionProject = "01f1974b-dcda-6fc3-b16d-9acf5f3b4192";

test("routes the websocket to the synced Gonvex project", () => {
  assert.equal(
    withGonvexProject(`wss://${productionRuntime}/ws`, productionProject),
    `wss://${productionRuntime}/ws?project=${productionProject}`,
  );
});

test("all runtime defaults use the production Gonvex host", async () => {
  for (const path of [
    ".env.example",
    "Dockerfile",
    "gonvex.json",
    "nginx.conf",
    "src/backend/gonvex.tsx",
  ]) {
    const contents = await readFile(new URL(`../${path}`, import.meta.url), "utf8");
    assert.match(contents, new RegExp(productionRuntime.replaceAll(".", "\\.")), path);
    if (path !== "nginx.conf") {
      assert.match(contents, new RegExp(productionProject), path);
    }
    assert.doesNotMatch(contents, /gonvex-unified-dev\.whagons\.com/, path);
  }
});

test("the default build keeps the Gonvex backend; only the Worker build switches", async () => {
  const vite = await readFile(new URL("../vite.config.ts", import.meta.url), "utf8");
  assert.match(vite, /mode === "cloudflare" \? "\/src\/backend\/cloudflare\.tsx" : "\/src\/backend\/gonvex\.tsx"/);
  const app = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.match(app, /from "@backend"/);
  assert.doesNotMatch(await uiSource(), /gonvex\/_generated\/react|from "\.\.?\/backend\//);
  assert.doesNotMatch(app, /gonvex\/_generated\/react/);
  const cloudflare = await readFile(new URL("../src/backend/cloudflare.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(cloudflare, /gonvex\.whagons\.com|@gonvex\/client|_generated\/react/);
});

test("whagons-dev talks to the vault HTTP API, not Gonvex", async () => {
  const cli = await readFile(new URL("../cli/cmd/whagons-dev/main.go", import.meta.url), "utf8");
  assert.match(cli, /defaultAppURL\s+= "https:\/\/skills\.whagons\.com\/"/);
  assert.match(cli, /"\/api\/"/);
  assert.match(cli, /req\.Header\.Set\("Authorization", "Bearer "/);
  assert.doesNotMatch(cli, /websocket|gonvex\.whagons\.com/i);
  const gomod = await readFile(new URL("../cli/go.mod", import.meta.url), "utf8");
  assert.doesNotMatch(gomod, /gorilla\/websocket/);
});
