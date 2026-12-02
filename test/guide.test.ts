// The `guide` verb: docs/guide/<id>.md listed (id, title, summary) and read one at a time; the real guide follows the
// file format and names only settings the Deployer has.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/server/app.ts";
import { permissionsFor, WorkbenchSessions, type Principal } from "../src/server/auth.ts";
import type { Config } from "../src/server/config.ts";
import { Deployments } from "../src/server/deploy.ts";
import { WorkbenchAdmin } from "../src/server/drivers/workbench.ts";
import { SETTINGS } from "../src/server/deployer-settings.ts";
import { EnvManager, Schemas } from "../src/server/env.ts";
import { parseGuide } from "../src/server/guide.ts";
import { Handoff } from "../src/server/handoff.ts";
import type { Keys } from "../src/server/keys.ts";
import { Observer } from "../src/server/observe.ts";
import { SecretBox } from "../src/server/secretbox.ts";
import { Store } from "../src/server/store.ts";
import { Versions } from "../src/server/versions.ts";

const bot = (id: string, keyKind: "service" | "checkup"): Principal => ({ id, displayName: id, via: "service", keyKind, groups: [], isAdmin: false, permissions: ["view"], csrfToken: "" });
const KEYS: Record<string, Principal> = {
  dpk_viewer: { id: "v@x", displayName: "v", via: "key", keyKind: "personal", groups: ["deploy-viewer"], isAdmin: false, permissions: permissionsFor(["deploy-viewer"], false), csrfToken: "" },
  dps_assistant: bot("service:assistant", "service"), dpc_checkup: bot("checkup:checkup", "checkup"),
};

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "guide-"));
  const guideDir = join(dir, "guide");
  mkdirSync(guideDir);
  writeFileSync(join(guideDir, "deploy.md"), "# Deploying\n\nHow a version goes to UAT and PROD.\n\nBody of deploy.\n");
  writeFileSync(join(guideDir, "access.md"), "# Access\n\nWho may do what.\n\nBody of access.\n");
  const environmentFile = join(dir, "environment.json");
  writeFileSync(environmentFile, JSON.stringify({ name: "uat", project: "open-atlas", bindIp: "127.0.0.1", registries: {}, apps: {} }));
  const config = { bind: "127.0.0.1", port: 0, basePath: "/deploy", dataDir: dir, workbenchUrl: "http://workbench:8090", workbenchPublicUrl: "/", environmentFile, observeUrls: {}, secureCookies: false, webDir: join(dir, "web"), templatesDir: join(dir, "templates"), guideDir, initialManifestsDir: join(dir, "manifests"), peerKeySha256: [], githubApi: "https://api.github.com", omaVaults: [], omaAssessorVaults: [], briefHour: 8, deployerReleaseTag: "v{version}" } as unknown as Config;
  const fetcher = (async () => Response.json({ error: "auth/unauthorized" }, { status: 401 })) as typeof fetch;
  const store = new Store(":memory:");
  const handoff = new Handoff(store);
  const observer = new Observer({}, fetcher);
  const deployments = new Deployments(store, handoff, observer, environmentFile, {});
  const keys = { resolve: async (bearer: string) => KEYS[bearer] } as unknown as Keys;
  const env = new EnvManager(store, deployments, new Schemas(undefined, join(dir, "templates"), fetcher), new SecretBox(Buffer.alloc(32, 9).toString("base64")), "compare");
  const app = createApp({ config, store, pageSources: {} as never, businessHooks: {} as never, keys, sessions: new WorkbenchSessions(config.workbenchUrl, fetcher), observer, deployments, versions: new Versions(undefined, fetcher), env, workbench: new WorkbenchAdmin(config.workbenchUrl, () => "", fetcher) });
  let id = 0;
  const rpc = async (key: string, method: string, params?: unknown) => (await (await app.request("/deploy/mcp", { method: "POST", headers: new Headers({ "content-type": "application/json", authorization: `Bearer ${key}` }), body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, ...(params ? { params } : {}) }) })).json()) as any;
  const guide = async (key: string, args: Record<string, unknown> = {}) => {
    const body = await rpc(key, "tools/call", { name: "guide", arguments: args });
    return { isError: Boolean(body.result.isError), value: JSON.parse(body.result.content[0].text) };
  };
  return { rpc, guide };
}

test("guide: the list gives id, title and summary; one topic gives its text; an unknown one lists the ids", async () => {
  const t = setup();
  const list = await t.guide("dps_assistant");
  assert.equal(list.isError, false);
  assert.deepEqual(list.value.topics, [
    { id: "access", title: "Access", summary: "Who may do what." },
    { id: "deploy", title: "Deploying", summary: "How a version goes to UAT and PROD." },
  ]);
  const one = await t.guide("dps_assistant", { topic: "deploy" });
  assert.equal(one.isError, false);
  assert.match(one.value.text, /^# Deploying\n\nHow a version goes to UAT and PROD\.\n\nBody of deploy\./);
  const bad = await t.guide("dps_assistant", { topic: "nope" });
  assert.equal(bad.isError, true);
  assert.equal(bad.value.finding.code, "guide/unknown-topic");
  assert.match(bad.value.finding.expected, /access, deploy/);
  assert.equal((await t.guide("dps_assistant", { topic: "../README" })).isError, true);
});

test("guide: personal keys and the assistant see it, the check-up does not", async () => {
  const t = setup();
  const has = async (key: string) => ((await t.rpc(key, "tools/list")).result.tools as { name: string; annotations: { readOnlyHint: boolean } }[]).find((x) => x.name === "guide");
  assert.equal((await has("dpk_viewer"))?.annotations.readOnlyHint, true);
  assert.ok(await has("dps_assistant"));
  assert.equal(await has("dpc_checkup"), undefined);
});

// The real guide: runs when docs/guide has files.
const REAL = join(import.meta.dirname, "..", "docs", "guide");
const files = existsSync(REAL) ? readdirSync(REAL).filter((f) => f.endsWith(".md")) : [];

function srcFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? srcFiles(join(dir, e.name)) : /\.(ts|tsx)$/.test(e.name) ? [join(dir, e.name)] : []);
}

test("real guide: every file follows the format and names only settings the Deployer has", { skip: files.length === 0 }, () => {
  const known = new Set(SETTINGS.map((s) => s.key));
  const source = srcFiles(join(import.meta.dirname, "..", "src")).map((f) => readFileSync(f, "utf8")).join("\n");
  for (const f of files) {
    const text = readFileSync(join(REAL, f), "utf8");
    const topic = parseGuide(f.slice(0, -3), text);
    assert.ok(topic && topic.title && topic.summary, `${f}: line 1 "# Title", a blank line, then a one-sentence summary`);
    assert.ok(!/\n/.test(topic.summary) && !topic.summary.startsWith("#"), `${f}: the summary is one paragraph line`);
    for (const name of new Set(text.match(/DEPLOYER_[A-Z_]+/g) ?? [])) assert.ok(known.has(name) || source.includes(name), `${f} names ${name}, which the Deployer has no setting for`);
  }
});
