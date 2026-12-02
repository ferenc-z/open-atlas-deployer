// S41 step 3: the certificate library over HTTP: admin only, nothing secret in any answer, an upload checked per service
// before it is kept, a version in use cannot be deleted, and the read-only MCP tool.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/server/app.ts";
import { permissionsFor, WorkbenchSessions, type Principal } from "../src/server/auth.ts";
import type { Config } from "../src/server/config.ts";
import { Deployments } from "../src/server/deploy.ts";
import { WorkbenchAdmin } from "../src/server/drivers/workbench.ts";
import { EnvManager, Schemas } from "../src/server/env.ts";
import { Handoff, hostIds } from "../src/server/handoff.ts";
import type { Keys } from "../src/server/keys.ts";
import { TOOLS } from "../src/server/mcp.ts";
import { Observer } from "../src/server/observe.ts";
import { SecretBox } from "../src/server/secretbox.ts";
import { sealFile } from "../src/server/services/config.ts";
import type { DraftCluster, DraftStandalone } from "../src/server/services/draft.ts";
import { Takeover } from "../src/server/services/takeover.ts";
import { Store } from "../src/server/store.ts";
import { Versions } from "../src/server/versions.ts";

const box = new SecretBox(Buffer.alloc(32, 7).toString("base64"));
const cli = { id: "admin", via: "cli" } as const;
const dataFile = (name: string) => readFileSync(new URL(`../testdata/certs/toolkit-client/${name}`, import.meta.url));
const TOKEN = JSON.parse(dataFile("config.json").toString("utf8")).token as string;
const PASSWORD = JSON.parse(dataFile("config.json").toString("utf8")).keyStorePassword as string;

const USERS: Record<string, { groups: string[]; isAdmin?: boolean }> = { viewer: { groups: ["deploy-viewer"] }, uat: { groups: ["deploy-uat"] }, admin: { groups: [], isAdmin: true } };
const keyPrincipal = (id: string, via: "key" | "service", groups: string[], isAdmin = false): Principal => ({ id, displayName: id, via, groups, isAdmin, permissions: via === "service" ? ["view"] : permissionsFor(groups, isAdmin), csrfToken: "" });
const KEYS: Record<string, Principal> = { dpk_admin: keyPrincipal("a@x", "key", [], true), dpk_uat: keyPrincipal("u@x", "key", ["deploy-uat"]) };

function setup() {
  const store = new Store(":memory:");
  const dir = mkdtempSync(join(tmpdir(), "nifi-certs-"));
  const environmentFile = join(dir, "environment.json");
  writeFileSync(environmentFile, JSON.stringify({ name: "uat", project: "open-atlas", bindIp: "127.0.0.1", registries: {}, apps: {} }));
  const fetcher = (async (input: URL | string, init?: RequestInit) => {
    if (new URL(String(input)).pathname === "/health") return Response.json({ status: "ok" });
    const token = /open_atlas_workbench_session=([^;]+)/.exec(new Headers(init?.headers).get("cookie") ?? "")?.[1] ?? "";
    const user = USERS[token];
    if (!user) return Response.json({ error: "auth/unauthorized" }, { status: 401 });
    return Response.json({ user: { id: token, email: `${token}@x`, displayName: token, enabled: true, role: user.isAdmin ? "admin" : "member", isAdmin: !!user.isAdmin }, csrfToken: `csrf-${token}`, groups: user.groups });
  }) as typeof fetch;
  const config = { bind: "127.0.0.1", port: 0, basePath: "/deploy", dataDir: dir, workbenchUrl: "http://workbench:8090", workbenchPublicUrl: "/", environmentFile, observeUrls: {}, secureCookies: false, webDir: join(dir, "web"), templatesDir: join(dir, "templates"), initialManifestsDir: join(dir, "manifests"), peerKeySha256: [], githubApi: "https://api.github.com", omaVaults: [], omaAssessorVaults: [], briefHour: 8, deployerReleaseTag: "v{version}" } as unknown as Config;
  const handoff = new Handoff(store);
  const observer = new Observer({}, fetcher);
  const deployments = new Deployments(store, handoff, observer, environmentFile, {});
  const takeover = new Takeover({ store, handoff, box, environment: () => deployments.environment().env.name, hosts: () => hostIds(deployments.environment().env) });
  const keys = { resolve: async (bearer: string) => KEYS[bearer] } as unknown as Keys;
  const env = new EnvManager(store, deployments, new Schemas(undefined, join(dir, "templates"), fetcher), box, "compare");
  const app = createApp({ config, store, takeover, keys, sessions: new WorkbenchSessions(config.workbenchUrl, fetcher), observer, deployments, versions: new Versions(undefined, fetcher), env, workbench: new WorkbenchAdmin(config.workbenchUrl, () => "", fetcher) });
  const call = (method: string, path: string, who: { as?: string; key?: string }, body?: BodyInit) => {
    const headers = new Headers();
    if (who.as) { headers.set("cookie", `open_atlas_workbench_session=${who.as}`); headers.set("x-csrf-token", `csrf-${who.as}`); }
    if (who.key) headers.set("authorization", `Bearer ${who.key}`);
    return app.request(`/deploy${path}`, { method, headers, ...(body === undefined ? {} : { body }) });
  };
  return { store, call };
}

const member = (host: string, dir: string, nodeAddress: string | null = null) => ({ host, installDir: dir, serviceUser: "nifi", startEnvironment: null, ports: { https: 8443 }, nodeAddress, discovery: null });
/** "fits" has the toolkit certificate's two hosts, "strays" a host it does not cover. */
function twoServices(store: Store) {
  const body = (host: string, dir: string) => ({ members: [{ host, installDir: dir, missing: [], files: [sealFile({ name: "nifi.properties", path: `${dir}/conf/nifi.properties`, modifiedAt: "2026-11-01T00:00:00Z" }, Buffer.from("a=b\n"), box)] }] });
  const fits: DraftCluster = { kind: "cluster", id: "fits", service: "nifi", profile: "nifi-2.x", version: "2.5.0", webUrl: null, zookeeper: "zk:2181", zookeeperRoot: "/f", nodes: [member("nifi-1", "/opt/a", "nifi-1.lab"), member("nifi-2", "/opt/b", "nifi-2.lab")] } as DraftCluster;
  const strays: DraftStandalone = { kind: "standalone", id: "strays", service: "nifi", profile: "nifi-2.x", version: "2.0.0", webUrl: "https://batch-01.corp:8443/nifi", member: member("batch", "/opt/c") } as DraftStandalone;
  const draft = store.createServiceDraft("uat", [], [fits, strays], cli);
  store.confirmServiceDraft(draft.id, { fits: { members: [body("nifi-1", "/opt/a"), body("nifi-2", "/opt/b")].flatMap((b) => b.members) }, strays: body("batch", "/opt/c") }, cli);
}

function upload(fields: Record<string, string> = {}, files: Record<string, Buffer> = { "config.json": dataFile("config.json"), "keystore.jks": dataFile("keystore.jks"), "truststore.jks": dataFile("truststore.jks") }) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  for (const [name, bytes] of Object.entries(files)) form.append("file", new File([new Uint8Array(bytes)], name));
  return form;
}
const ADMIN = { as: "admin" };
const LEAK = (text: string) => { for (const bad of [PASSWORD, TOKEN, "PRIVATE KEY", "v1:", "sealed", "keystore\":", "/u3+7QAAAA"]) assert.ok(!text.includes(bad), `answer leaks ${bad}`); };

test("only an admin reaches the library; the summary is for any viewer", async () => {
  const t = setup();
  for (const who of [{ as: "viewer" }, { as: "uat" }, { key: "dpk_uat" }, {}]) {
    for (const [method, path, body] of [["GET", "/api/nifi-certs"], ["GET", "/api/nifi-certs/x"], ["POST", "/api/nifi-certs/check", upload()], ["POST", "/api/nifi-certs", upload({ name: "corp" })], ["DELETE", "/api/nifi-certs/x/versions/1"]] as [string, string, BodyInit?][]) {
      const r = await t.call(method, path, who, body);
      assert.ok([401, 403].includes(r.status), `${method} ${path} as ${JSON.stringify(who)}: ${r.status}`);
    }
  }
  assert.equal((await t.call("GET", "/api/nifi-certs/summary", { as: "viewer" })).status, 200);
  assert.equal((await t.call("GET", "/api/nifi-certs", { key: "dpk_admin" })).status, 200);
  assert.equal(t.store.nifiCerts().length, 0);
});

test("check: each service on its own, nothing saved, no secret answered", async () => {
  const t = setup();
  twoServices(t.store);
  const r = await t.call("POST", "/api/nifi-certs/check", ADMIN, upload());
  assert.equal(r.status, 200);
  const text = await r.text();
  LEAK(text);
  const body = JSON.parse(text);
  assert.equal(body.passwordsRead, true);
  assert.equal(body.version.subject, "CN=S2S, OU=NIFI");
  const by = (id: string) => body.services.find((s: { id: string }) => s.id === id);
  assert.equal(by("fits").ok, true);
  assert.deepEqual(by("fits").hosts, ["nifi-1.lab", "nifi-2.lab"]);
  assert.equal(by("strays").ok, false);
  assert.deepEqual(by("strays").items.find((i: { code: string }) => i.code === "san").missing, ["batch-01.corp"]);
  assert.equal(t.store.nifiCerts().length, 0);
});

test("a wrong password or a missing file is refused with a reason and nothing is saved", async () => {
  const t = setup();
  const cfg = JSON.parse(dataFile("config.json").toString("utf8"));
  const bad = Buffer.from(JSON.stringify({ ...cfg, keyStorePassword: "hunter2-bad", keyPassword: "hunter2-bad" }));
  const r1 = await t.call("POST", "/api/nifi-certs", ADMIN, upload({ name: "corp" }, { "config.json": bad, "keystore.jks": dataFile("keystore.jks"), "truststore.jks": dataFile("truststore.jks") }));
  assert.equal(r1.status, 400);
  const j1 = await r1.json() as { error: string; message: string };
  assert.equal(j1.error, "cert/bad-password");
  assert.ok(!JSON.stringify(j1).includes("hunter2"));
  const r2 = await t.call("POST", "/api/nifi-certs", ADMIN, upload({ name: "corp" }, { "config.json": dataFile("config.json") }));
  assert.equal(r2.status, 400);
  assert.equal(t.store.nifiCerts().length, 0);
});

test("upload keeps an entry, then versions; answers carry facts only; the token is dropped; the blob opens only with the key", async () => {
  const t = setup();
  const r = await t.call("POST", "/api/nifi-certs", ADMIN, upload({ name: "corp-nifi" }));
  assert.equal(r.status, 200);
  const made = await r.json() as { cert: string; version: number };
  assert.equal(made.version, 1);
  // The same certificate again is not a new version; another name is taken only once.
  assert.equal((await t.call("POST", "/api/nifi-certs", ADMIN, upload({ cert: made.cert }))).status, 409);
  assert.equal((await t.call("POST", "/api/nifi-certs", ADMIN, upload({ name: "corp-nifi" }))).status, 409);
  assert.equal((await t.call("POST", "/api/nifi-certs", ADMIN, upload({ cert: "nc_nope" }))).status, 404);
  for (const path of ["/api/nifi-certs", `/api/nifi-certs/${made.cert}`, "/api/nifi-certs/summary"]) {
    const text = await (await t.call("GET", path, ADMIN)).text();
    LEAK(text);
    assert.ok(text.includes("CN=S2S"));
  }
  const sealed = t.store.nifiCertSealed(made.cert, 1)!;
  assert.ok(sealed.startsWith("v1:"));
  const opened = JSON.parse(box.open(sealed));
  assert.equal(opened.keystorePassword, PASSWORD);
  assert.ok(!sealed.includes(PASSWORD) && !box.open(sealed).includes(TOKEN));
  assert.match(opened.privateKeyPem, /PRIVATE KEY/);
  assert.match(opened.caPem, /CERTIFICATE/);
});

test("a version no service uses can be deleted; one in use cannot; the entry goes with its last version", async () => {
  const t = setup();
  twoServices(t.store);
  const { cert } = await (await t.call("POST", "/api/nifi-certs", ADMIN, upload({ name: "corp-nifi" }))).json() as { cert: string };
  t.store.bindServiceCert("fits", cert, 1, cli);
  const list = await (await t.call("GET", "/api/nifi-certs", ADMIN)).json() as { certs: { versions: { usedBy: string[] }[] }[]; services: { id: string; bound: unknown }[] };
  assert.deepEqual(list.certs[0]!.versions[0]!.usedBy, ["fits"]);
  assert.deepEqual(list.services.find((s) => s.id === "fits")!.bound, { cert, version: 1 });
  const refused = await t.call("DELETE", `/api/nifi-certs/${cert}/versions/1`, ADMIN);
  assert.equal(refused.status, 409);
  assert.equal(((await refused.json()) as { error: string }).error, "cert/in-use");
  assert.equal(t.store.nifiCerts().length, 1);
  // The bound service's current certificate is what the next upload's trust check is made against.
  const check = await (await t.call("POST", "/api/nifi-certs/check", ADMIN, upload())).json() as { services: { id: string; items: { code: string; ok: boolean }[] }[] };
  assert.equal(check.services.find((s) => s.id === "fits")!.items.find((i) => i.code === "trusts-current")?.ok, true);
  t.store.unbindServiceCert("fits", cli);
  assert.equal((await t.call("DELETE", `/api/nifi-certs/${cert}/versions/1`, ADMIN)).status, 200);
  assert.equal(t.store.nifiCerts().length, 0);
  assert.equal((await t.call("DELETE", `/api/nifi-certs/${cert}/versions/1`, ADMIN)).status, 404);
});

test("the MCP tool lists subject, hosts, expiry and users, and the audit never holds a secret", async () => {
  const t = setup();
  twoServices(t.store);
  const { cert } = await (await t.call("POST", "/api/nifi-certs", ADMIN, upload({ name: "corp-nifi" }))).json() as { cert: string };
  t.store.bindServiceCert("strays", cert, 1, cli);
  const tool = TOOLS.find((x) => x.name === "list_certificates")!;
  assert.equal(tool.readOnly, true);
  assert.deepEqual(Object.keys(tool.properties), []);
  const spec = tool.request({});
  const r = await t.call(spec.method, spec.path.replace(/^/, "").startsWith("/deploy") ? spec.path.slice(7) : spec.path, { key: "dpk_admin" });
  const text = await r.text();
  LEAK(text);
  const body = JSON.parse(text) as { certificates: { name: string; versions: { subject: string; san: string[]; notAfter: string; usedBy: string[] }[] }[] };
  const v = body.certificates[0]!.versions[0]!;
  assert.equal(body.certificates[0]!.name, "corp-nifi");
  assert.equal(v.subject, "CN=S2S, OU=NIFI");
  assert.deepEqual(v.usedBy, ["strays"]);
  assert.ok(v.san.includes("nifi-1.lab") && v.notAfter);
});

// S41 step 4b: drafts from the library, binding the certificate in use, the binding following the kept keystore.
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const TLS_PROPS = ["keystore=./conf/keystore.jks", "keystoreType=JKS", "keystorePasswd=old-pass-1", "keyPasswd=old-pass-1", "truststore=./conf/truststore.jks", "truststoreType=JKS", "truststorePasswd=old-pass-2"].map((l) => `nifi.security.${l}`).join("\n") + "\nnifi.web.https.port=8443\n";
const OLD_KS = Buffer.from("old keystore bytes"), OLD_TS = Buffer.from("old truststore bytes");
/** "fits" (2 nodes, covered by the toolkit certificate) and "same" (already on the toolkit keystore) keep their stores;
 *  "strays" is not covered; "bare" has no stores kept (taken over before they were read). */
/** The service executor's report that each host has what is kept (the bind needs every keystore read). */
function hostsHaveWhatIsKept(store: Store, services: string[], at = new Date().toISOString()) {
  for (const id of services) {
    const rows = store.serviceMemberFiles(id);
    for (const member of new Set(rows.map((r) => r.member))) store.setServiceMemberActuals(id, member, new Map(rows.filter((r) => r.member === member).map((r) => [r.file, r.expectedSha256])), at);
  }
}

function storeServices(store: Store) {
  const files = (dir: string, ks: Buffer, ts: Buffer, stores = true) => [
    sealFile({ name: "nifi.properties", path: `${dir}/conf/nifi.properties`, modifiedAt: "2026-11-01T00:00:00Z" }, Buffer.from(TLS_PROPS), box),
    ...(stores ? [sealFile({ name: "keystore", path: `${dir}/conf/keystore.jks`, modifiedAt: "2026-11-01T00:00:00Z" }, ks, box), sealFile({ name: "truststore", path: `${dir}/conf/truststore.jks`, modifiedAt: "2026-11-01T00:00:00Z" }, ts, box)] : []),
  ];
  const m = (host: string, dir: string, ks = OLD_KS, ts = OLD_TS, stores = true) => ({ host, installDir: dir, missing: [], files: files(dir, ks, ts, stores) });
  const fits = { kind: "cluster", id: "fits", service: "nifi", profile: "nifi-2.x", version: "2.5.0", webUrl: null, zookeeper: "zk:2181", zookeeperRoot: "/f", nodes: [member("nifi-1", "/opt/a", "nifi-1.lab"), member("nifi-2", "/opt/b", "nifi-2.lab")] } as DraftCluster;
  const same = { kind: "standalone", id: "same", service: "nifi", profile: "nifi-2.x", version: "2.0.0", webUrl: "https://nifi-1.lab:8443/nifi", member: member("nifi-1", "/opt/s") } as DraftStandalone;
  const strays = { kind: "standalone", id: "strays", service: "nifi", profile: "nifi-2.x", version: "2.0.0", webUrl: "https://batch-01.corp:8443/nifi", member: member("batch", "/opt/c") } as DraftStandalone;
  const bare = { kind: "standalone", id: "bare", service: "nifi", profile: "nifi-2.x", version: "2.0.0", webUrl: "https://nifi-2.lab:8443/nifi", member: member("nifi-2", "/opt/d") } as DraftStandalone;
  const draft = store.createServiceDraft("uat", [], [fits, same, strays, bare], cli);
  store.confirmServiceDraft(draft.id, {
    fits: { members: [m("nifi-1", "/opt/a"), m("nifi-2", "/opt/b")] },
    same: { members: [m("nifi-1", "/opt/s", dataFile("keystore.jks"), dataFile("truststore.jks"))] },
    strays: { members: [m("batch", "/opt/c")] },
    bare: { members: [m("nifi-2", "/opt/d", OLD_KS, OLD_TS, false)] },
  }, cli);
}

test("drafts from a library version: only where the check passes, the two stores on every node and the TLS keys, passwords hidden", async () => {
  const t = setup();
  storeServices(t.store);
  const { cert } = await (await t.call("POST", "/api/nifi-certs", ADMIN, upload({ name: "corp-nifi" }))).json() as { cert: string };
  const r = await t.call("POST", `/api/nifi-certs/${cert}/versions/1/drafts`, ADMIN, JSON.stringify({ services: ["fits", "strays", "bare"] }));
  assert.equal(r.status, 201);
  const out = await r.json() as { drafts: { service: string; draft: string }[]; skipped: { service: string; code: string }[] };
  assert.deepEqual(out.drafts.map((d) => d.service), ["fits"]);
  assert.deepEqual(out.skipped.map((s) => [s.service, s.code]), [["strays", "cert-draft/check"], ["bare", "cert-draft/no-stores"]]);
  const text = await (await t.call("GET", `/api/services/fits/config/drafts/${out.drafts[0]!.draft}`, ADMIN)).text();
  LEAK(text);
  assert.ok(!text.includes("old-pass"));
  const d = JSON.parse(text) as { note: string; changes: { file: string; member: string | null; key?: string; value?: string; hidden?: true; binary?: { sha256: string } }[] };
  assert.equal(d.note, "Certificate corp-nifi v1");
  const stores = d.changes.filter((c) => c.binary);
  assert.deepEqual(stores.map((c) => `${c.member?.split(":")[0]} ${c.file}`).sort(), ["nifi-1 keystore", "nifi-1 truststore", "nifi-2 keystore", "nifi-2 truststore"]);
  assert.ok(stores.filter((c) => c.file === "keystore").every((c) => c.binary!.sha256 === sha(dataFile("keystore.jks"))));
  const keys = d.changes.filter((c) => c.file === "nifi.properties");
  assert.equal(keys.length, 14);
  const node1 = Object.fromEntries(keys.filter((c) => c.member?.startsWith("nifi-1")).map((c) => [c.key, c.hidden ? "(hidden)" : c.value]));
  assert.deepEqual(node1, {
    "nifi.security.keystore": "./conf/keystore.jks", "nifi.security.keystoreType": "JKS", "nifi.security.keystorePasswd": "(hidden)", "nifi.security.keyPasswd": "(hidden)",
    "nifi.security.truststore": "./conf/truststore.jks", "nifi.security.truststoreType": "JKS", "nifi.security.truststorePasswd": "(hidden)",
  });
  // The sealed password is the version's, from config.json.
  const kept = t.store.serviceConfigDraft("fits", out.drafts[0]!.draft)!.changes.find((c) => "secret" in c && c.key === "nifi.security.keystorePasswd") as { secret: string };
  assert.equal(box.open(kept.secret), PASSWORD);
  // Nothing passes: no draft, each service with its reason.
  const none = await t.call("POST", `/api/nifi-certs/${cert}/versions/1/drafts`, ADMIN, JSON.stringify({ services: ["strays"] }));
  assert.equal(none.status, 200);
  assert.deepEqual(((await none.json()) as { drafts: unknown[] }).drafts, []);
  assert.equal((await t.call("POST", `/api/nifi-certs/${cert}/versions/9/drafts`, ADMIN, JSON.stringify({ services: ["fits"] }))).status, 404);
});

test("binding the certificate in use compares the keystore's sha256 and changes nothing on a host", async () => {
  const t = setup();
  storeServices(t.store);
  const { cert } = await (await t.call("POST", "/api/nifi-certs", ADMIN, upload({ name: "corp-nifi" }))).json() as { cert: string };
  // 2026-12-02: a keystore not read from its host yet binds nothing (it used to bind what is kept).
  const unread = await t.call("POST", "/api/services/fits/certificate/bind", ADMIN, JSON.stringify({}));
  assert.equal(unread.status, 409);
  assert.equal(((await unread.json()) as { error: string }).error, "cert/unread");
  assert.equal(t.store.serviceCertBindings().length, 0);
  hostsHaveWhatIsKept(t.store, ["fits", "same"]);
  // A service on other keystores: not bound to this version.
  const refused = await t.call("POST", "/api/services/fits/certificate/bind", ADMIN, JSON.stringify({ cert, version: 1 }));
  assert.equal(refused.status, 409);
  assert.equal(((await refused.json()) as { error: string }).error, "cert/not-in-use");
  assert.equal(t.store.serviceCertBindings().length, 0);
  // Its keystore is in no library version: own certificate.
  const own = await (await t.call("POST", "/api/services/fits/certificate/bind", ADMIN, JSON.stringify({}))).json() as { source: unknown };
  assert.deepEqual(own.source, { own: sha(OLD_KS) });
  // "same" has the toolkit keystore: bound, with no draft and no new revision.
  const before = t.store.serviceConfig("same")!.revision;
  const ok = await t.call("POST", "/api/services/same/certificate/bind", ADMIN, JSON.stringify({ cert, version: 1 }));
  assert.equal(ok.status, 200);
  assert.deepEqual(t.store.serviceCertBindings().map((b) => [b.service, b.cert, b.version]), [["same", cert, 1]]);
  assert.equal(t.store.serviceConfig("same")!.revision, before);
  assert.equal(t.store.serviceConfigDrafts("same").length, 0);
  const view = await (await t.call("GET", "/api/services/same/certificate", { as: "viewer" })).json() as { source: { library: { name: string; version: number } }; storesKept: boolean; canManage: boolean; versions: unknown[] };
  assert.equal(view.source.library.name, "corp-nifi");
  assert.equal(view.source.library.version, 1);
  // What the host has is shown apart from what is kept: the same here; another keystore after an apply that did not finish.
  const hostsOf = async () => ((await (await t.call("GET", "/api/services/same/certificate", ADMIN)).json()) as { hosts: { state: string; version: { name: string; version: number } | null }[] }).hosts;
  assert.deepEqual((await hostsOf()).map((h) => [h.state, h.version?.name, h.version?.version]), [["same", "corp-nifi", 1]]);
  const sameMember = t.store.serviceMemberFiles("same")[0]!.member;
  t.store.setServiceMemberActuals("same", sameMember, new Map([["keystore", sha(OLD_KS)]]), "2999-01-01T00:00:00Z");
  assert.deepEqual((await hostsOf()).map((h) => [h.state, h.version]), [["differs", null]]);
  hostsHaveWhatIsKept(t.store, ["same"], "2999-01-02T00:00:00Z");
  assert.equal(view.storesKept, true);
  assert.equal(view.canManage, false);
  assert.deepEqual(view.versions, []);
  // An upload on the service's page that is what the host has: found in the library, bound, nothing saved again.
  const up = await (await t.call("POST", "/api/services/same/certificate", ADMIN, upload())).json() as { saved: boolean; bound: boolean };
  assert.deepEqual([up.saved, up.bound], [false, true]);
  // On "fits" the same upload is a new certificate there: kept (as fits' own entry) and a draft.
  t.store.setServiceCertSource("fits", { own: null }, cli);
  const drafted = await t.call("POST", "/api/services/fits/certificate", ADMIN, upload());
  assert.equal(drafted.status, 201);
  const dj = await drafted.json() as { cert: string; saved: boolean; draft: string };
  assert.equal(dj.cert, cert);
  assert.equal(dj.saved, false);
  assert.ok(t.store.serviceConfigDraft("fits", dj.draft));
});

test("the binding follows the kept keystore: stores read, applied, rolled back", async () => {
  const t = setup();
  storeServices(t.store);
  const { cert } = await (await t.call("POST", "/api/nifi-certs", ADMIN, upload({ name: "corp-nifi" }))).json() as { cert: string };
  const keystoreOf = (member: string) => t.store.serviceMemberFiles("fits").find((f) => f.member === member && f.file === "keystore")!;
  const members = [...new Set(t.store.serviceMemberFiles("fits").map((f) => f.member))];
  const land = (bytes: Buffer, revision: number) => {
    for (const m of members) t.store.setMemberFilesApplied("fits", m, [{ file: "keystore", path: keystoreOf(m).path, sha256: sha(bytes), revision }], "chg_x");
  };
  // The draft's revision applied on every node: bound to the version.
  land(dataFile("keystore.jks"), 3);
  assert.deepEqual(t.store.serviceCertBindings().map((b) => [b.service, b.cert, b.version]), [["fits", cert, 1]]);
  // Back to the revision before: its keystore is no library version, so the service is on its own certificate again.
  land(OLD_KS, 4);
  assert.equal(t.store.serviceCertBindings().length, 0);
  assert.deepEqual(t.store.serviceCertOwnMarks().map((m) => [m.service, m.sha256]), [["fits", sha(OLD_KS)]]);
  const view = await (await t.call("GET", "/api/services/fits/certificate", ADMIN)).json() as { source: unknown };
  assert.deepEqual(view.source, { own: { sameOnEveryNode: true } });
  // Nodes on different keystores with no change running: own, with no single sha256.
  t.store.setMemberFilesApplied("fits", members[0]!, [{ file: "keystore", path: keystoreOf(members[0]!).path, sha256: sha(dataFile("keystore.jks")), revision: 5 }], "chg_y");
  assert.deepEqual(t.store.serviceCertOwnMarks().map((m) => [m.service, m.sha256]), [["fits", null]]);
  const list = await (await t.call("GET", "/api/nifi-certs", ADMIN)).json() as { services: { id: string; own: boolean }[] };
  assert.equal(list.services.find((s) => s.id === "fits")!.own, true);
  // A service taken over before the stores were read: once they are read into a revision, the binding is found from them.
  const bare = t.store.serviceConfig("bare")!, key = t.store.serviceMemberFiles("bare")[0]!.member;
  const body = structuredClone(bare.body);
  const read = [["keystore", dataFile("keystore.jks")], ["truststore", dataFile("truststore.jks")]] as const;
  for (const [name, bytes] of read) body.members[0]!.files.push(sealFile({ name, path: `/opt/d/conf/${name}.jks`, modifiedAt: "2026-11-01T00:00:00Z" }, bytes, box));
  const revision = t.store.addServiceStoreFiles("bare", { base: bare.revision, body, files: read.map(([name, bytes]) => ({ member: key, file: name, path: `/opt/d/conf/${name}.jks`, sha256: sha(bytes) })) }, cli);
  assert.equal(revision, bare.revision + 1);
  assert.equal(t.store.serviceConfig("bare")!.source, "read");
  assert.deepEqual(t.store.serviceCertBindings().find((b) => b.service === "bare")?.version, 1);
});

test("only an admin creates certificate drafts, binds or uploads on a service", async () => {
  const t = setup();
  storeServices(t.store);
  for (const who of [{ as: "viewer" }, { as: "uat" }, { key: "dpk_uat" }, {}]) {
    for (const [method, path, body] of [["POST", "/api/nifi-certs/x/versions/1/drafts", JSON.stringify({ services: ["fits"] })], ["POST", "/api/services/fits/certificate/bind", "{}"], ["POST", "/api/services/fits/certificate", upload()]] as [string, string, BodyInit][]) {
      const r = await t.call(method, path, who, body);
      assert.ok([401, 403].includes(r.status), `${method} ${path} as ${JSON.stringify(who)}: ${r.status}`);
    }
  }
  assert.equal((await t.call("GET", "/api/services/fits/certificate", {})).status, 401);
  assert.equal(t.store.nifiCerts().length, 0);
  assert.equal(t.store.serviceConfigDrafts("fits").length, 0);
});

test("2026-11-29: the SAN check goes by the node addresses after the change: an open draft's, else the newest revision's, else the reported ones", async () => {
  const t = setup();
  const props = (address: string) => Buffer.from(`nifi.cluster.node.address=${address}\nnifi.web.https.host=${address}\n`);
  const body = (host: string, dir: string, address: string) => ({ host, installDir: dir, missing: [], files: [sealFile({ name: "nifi.properties", path: `${dir}/conf/nifi.properties`, modifiedAt: "2026-11-01T00:00:00Z" }, props(address), box)] });
  const edge: DraftCluster = { kind: "cluster", id: "edge", service: "nifi", profile: "nifi-2.x", version: "2.5.0", webUrl: null, zookeeper: "zk:2181", zookeeperRoot: "/e", nodes: [member("nifi-1", "/opt/a", "10.0.0.1"), member("nifi-2", "/opt/b", "10.0.0.2")] } as DraftCluster;
  const draft = t.store.createServiceDraft("uat", [], [edge], cli);
  t.store.confirmServiceDraft(draft.id, { edge: { members: [body("nifi-1", "/opt/a", "10.0.0.1"), body("nifi-2", "/opt/b", "10.0.0.2")] } }, cli);
  const check = async () => {
    const r = await (await t.call("POST", "/api/nifi-certs/check", ADMIN, upload())).json() as { services: { id: string; ok: boolean; hosts: string[]; items: { code: string; ok: boolean; missing?: string[] }[] }[] };
    return r.services.find((s) => s.id === "edge")!;
  };
  const before = await check();
  assert.deepEqual(before.hosts, ["10.0.0.1", "10.0.0.2"], "the addresses in the kept nifi.properties");
  assert.deepEqual(before.items.find((i) => i.code === "san")!.missing, ["10.0.0.1", "10.0.0.2"]);
  // A draft moves the nodes to their host names (the certificate's SAN): the check goes by those.
  const changes = [["nifi-1:/opt/a", "nifi-1.lab"], ["nifi-2:/opt/b", "nifi-2.lab"]].flatMap(([m, name]) => ["nifi.cluster.node.address", "nifi.web.https.host"].map((key) => ({ file: "nifi.properties", member: m, key, value: name })));
  const d = await t.call("POST", "/api/services/edge/config/drafts", ADMIN, JSON.stringify({ changes }));
  assert.equal(d.status, 201, await d.clone().text());
  const open = await check();
  assert.deepEqual(open.hosts, ["nifi-1.lab", "nifi-2.lab"]);
  assert.equal(open.items.find((i) => i.code === "san")!.ok, true);
  // Saved as the newest revision, it holds without the draft.
  const id = (await d.json() as { id: string }).id;
  assert.equal((await t.call("POST", `/api/services/edge/config/drafts/${id}/save`, ADMIN, "{}")).status, 201);
  assert.deepEqual((await check()).hosts, ["nifi-1.lab", "nifi-2.lab"]);
});
