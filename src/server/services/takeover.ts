// Service ops §6 steps 3 and 5: taking over what discovery found. A draft is made from each host's newest discovery
// (assess.ts groups and assesses by rules, P1); an administrator edits it and confirms it, which reads every
// installation's configuration files on its host (svc-read on the service executor's read channel), imports them as
// revision 1 and registers the items, in one transaction. The AI review is optional: without OMA, taking over works
// the same.

import { CertSources } from "../certs/services.ts";
import { openUpload } from "../certs/check.ts";
import { CertError, type StoreType } from "../certs/keystore.ts";
import { plainFacts, sealVersion, type ReadUpload } from "../certs/library.ts";
import type { NewCertVersion } from "../store.ts";
import { effectiveProperties } from "./configdoc.ts";
import { randomBytes } from "node:crypto";
import type { Handoff } from "../handoff.ts";
import { newJobId } from "../handoff.ts";
import { sessionOutcome, type OmaSessions } from "../oma.ts";
import type { SecretBox } from "../secretbox.ts";
import { StoreError, type Actor, type Store } from "../store.ts";
import { assessItems, discoveredKey, groupDiscoveries, reviewPrompt, type Discovered, type RegisteredMember, type Skipped } from "./assess.ts";
import { importFile, openFile, type ConfigMember, type ReadFile, type ServiceConfigBody } from "./config.ts";
import { confDirOf, installKey, type DraftItem, type ServiceDraft, type ServiceMember } from "./draft.ts";

export class TakeoverError extends Error {
  readonly status: 400 | 404 | 409 | 503;
  readonly code: string;
  readonly details: string[];
  constructor(status: 400 | 404 | 409 | 503, code: string, message: string, details: string[] = []) { super(message); this.status = status; this.code = code; this.details = details; }
}

export interface TakeoverOptions {
  store: Store;
  handoff: Handoff;
  /** Seals the imported files; without it nothing can be confirmed. */
  box?: SecretBox;
  /** The Onboarding Assessor's sessions, for the optional AI review. */
  oma?: OmaSessions;
  environment: () => string;
  hosts: () => string[];
  /** How long a confirmation waits for the files to be read (default 60 s), and how often it looks. */
  readTimeoutMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** A certificate chosen for an item on confirming: a library version, or the one on the host (kept as it is, 2026-11-29). */
export type CertPick = { cert: string; version: number } | { host: true };

/** The certificate an item's hosts have, as the read files say (no file, password or key in it). */
export type HostCert =
  /** One keystore on every node, opened with the passwords of nifi.properties; matches: the library versions that are this file. */
  | { state: "ok"; sha256: string; subject: string; notAfter: string; matches: { cert: string; version: number }[] }
  /** The nodes have different keystores: kept as they are, the service is marked as using its own certificates, unbound. */
  | { state: "differ"; shas: string[] }
  | { state: "unreadable"; message: string };
type HostCertRead = Exclude<HostCert, { state: "ok" }> | (Extract<HostCert, { state: "ok" }> & { sealed: NewCertVersion });

/** The settings key of the HMAC key discovery fingerprints secrets with (so nodes can be compared, P1). */
export const FINGERPRINT_KEY = "service.fingerprint-key";
const SYSTEM: Actor = { id: "deployer", via: "cli" };
const install = (m: Pick<ServiceMember, "host" | "installDir" | "confDir">) => installKey(m);

export class Takeover {
  private o: TakeoverOptions;
  private sleep: (ms: number) => Promise<void>;
  /** Drafts being confirmed now: a second confirmation of one waits for nothing, it is refused. */
  private confirming = new Set<string>();

  constructor(o: TakeoverOptions) {
    this.o = o;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** The key the service executors fingerprint secret values with; made on first use, never shown. */
  /** Opens a sealed configuration file, for comparing secrets between nodes server-side (S24); undefined without the key. */
  unsealer(): ((sealed: string) => string) | undefined {
    const box = this.o.box;
    return box ? (sealed) => box.open(sealed) : undefined;
  }

  /** What configuration files are sealed with (configuration drafts, §16.3); undefined without the key. */
  get box(): SecretBox | undefined { return this.o.box; }

  fingerprintKey(): string {
    const kept = this.o.store.setting(FINGERPRINT_KEY);
    if (kept) return kept;
    const key = randomBytes(24).toString("base64url");
    this.o.store.setSetting(FINGERPRINT_KEY, key, SYSTEM);
    return key;
  }

  /** The instances of each host's newest succeeded discovery; the hosts without one are named. */
  discoveries(hosts?: string[]): { found: Discovered[]; sources: { job: string; host: string }[]; missing: string[] } {
    const found: Discovered[] = [], sources: { job: string; host: string }[] = [], missing: string[] = [];
    for (const host of hosts ?? this.o.hosts()) {
      const id = this.o.store.latestExecutorJob(host, "service", "svc-discover");
      const job = id ? this.o.store.executorJob(id) : undefined;
      const result = job?.status?.state === "succeeded" ? (job.status.result as unknown as { instances?: Record<string, any>[] }) : undefined;
      if (!id || !result) { missing.push(host); continue; }
      sources.push({ job: id, host });
      for (const instance of result.instances ?? []) found.push({ job: id, host, instance });
    }
    return { found, sources, missing };
  }

  /** The discoveries behind a draft's members (by the job each member names). */
  private foundFor(items: DraftItem[]): Discovered[] {
    const out: Discovered[] = [];
    const jobs = new Map<string, Record<string, any>[]>();
    for (const item of items) {
      for (const m of item.kind === "cluster" ? item.nodes : [item.member]) {
        const ref = m.discovery;
        if (!ref) continue;
        if (!jobs.has(ref.job)) {
          const job = this.o.store.executorJob(ref.job);
          jobs.set(ref.job, job?.status?.state === "succeeded" ? ((job.status.result as unknown as { instances?: Record<string, any>[] }).instances ?? []) : []);
        }
        const want = installKey({ host: ref.host, installDir: ref.installDir, confDir: ref.confDir ?? m.confDir });
        const instance = jobs.get(ref.job)!.find((i) => discoveredKey({ host: ref.host, instance: i }) === want);
        if (instance) out.push({ job: ref.job, host: ref.host, instance });
      }
    }
    return out;
  }

  private registered(): RegisteredMember[] {
    const s = this.o.store;
    return [
      ...s.standalones().map((x) => ({ service: x.service, profile: x.profile, member: x.member })),
      ...s.clusters().flatMap((c) => c.nodes.map((n) => ({ service: c.service, profile: c.profile, member: n }))),
    ];
  }

  private registeredIds(): string[] {
    return [...this.o.store.standalones().map((x) => x.id), ...this.o.store.clusters().map((x) => x.id)];
  }

  /** A new draft from the newest discoveries of the given hosts (all of the environment's by default). */
  createDraft(actor: Actor, hosts?: string[]): { draft: ServiceDraft; skipped: Skipped[]; missing: string[] } {
    const known = this.o.hosts();
    const unknown = (hosts ?? []).filter((h) => !known.includes(h));
    if (unknown.length) throw new TakeoverError(404, "host/unknown", `Not hosts of this environment: ${unknown.join(", ")}.`);
    const { found, sources, missing } = this.discoveries(hosts);
    if (!sources.length) throw new TakeoverError(409, "draft/no-discovery", "No host has a finished discovery yet: discover first.", missing);
    const { items, skipped } = groupDiscoveries(found, { registered: (h, d, conf) => this.o.store.serviceUsing(h, d, conf), takenIds: this.registeredIds() });
    if (!items.length) throw new TakeoverError(409, "draft/nothing-new", "Discovery found nothing that is not registered already.", skipped.map((s) => `${installKey(s)}: ${s.reason}`));
    const draft = this.o.store.createServiceDraft(this.o.environment(), sources, assessItems(items, found, this.registered()), actor);
    return { draft, skipped, missing };
  }

  /** The rules again over the draft as it is now (after an edit, or a new discovery of the same installations). */
  reassess(draftId: string, actor: Actor): ServiceDraft {
    const draft = this.draft(draftId);
    const items = draft.items.map(({ updatedAt: _a, updatedBy: _b, ...i }) => i as DraftItem);
    this.o.store.reassessServiceDraft(draftId, assessItems(items, this.foundFor(items), this.registered()), actor);
    return this.o.store.serviceDraft(draftId)!;
  }

  /** An edited item, with the draft assessed again. */
  putItem(draftId: string, item: DraftItem, actor: Actor): { result: "added" | "changed"; draft: ServiceDraft } {
    const result = this.o.store.putServiceDraftItem(draftId, item, actor);
    return { result, draft: this.reassess(draftId, actor) };
  }

  removeItem(draftId: string, itemId: string, actor: Actor): ServiceDraft {
    this.o.store.removeServiceDraftItem(draftId, itemId, actor);
    return this.reassess(draftId, actor);
  }

  draft(id: string): ServiceDraft {
    const d = this.o.store.serviceDraft(id);
    if (!d) throw new TakeoverError(404, "draft/unknown", `No takeover draft ${id}.`);
    return d;
  }

  /** The checks before reading, and the reads (svc-read on each member's host), with the files imported per item. */
  private async readFiles(draftId: string, draft: ServiceDraft, actor: Actor): Promise<{ reads: { id: string; item: string; m: ServiceMember }[]; byItem: Map<string, ConfigMember[]>; problems: string[] }> {
    const members = draft.items.flatMap((item) => (item.kind === "cluster" ? item.nodes : [item.member]).map((m) => ({ item: item.id, m })));
    const used = members.map(({ m }) => [m, this.o.store.serviceUsing(m.host, m.installDir, m.confDir)] as const).filter(([, s]) => s);
    if (used.length) throw new TakeoverError(409, "service/install-used", "An installation is already registered.", used.map(([m, s]) => `${install(m)} is in ${s}`));
    const offline = [...new Set(members.map(({ m }) => m.host))].map((h) => this.o.handoff.executor(h, "service")).filter((e) => !e.online || !e.heartbeat?.kinds?.includes("svc-read"));
    if (offline.length) throw new TakeoverError(409, "confirm/executor", "The service executor of a host is offline or cannot read files (upgrade it).", offline.map((e) => `${e.host}: ${e.online ? `version ${e.heartbeat?.version} has no svc-read` : e.reason}`));
    // Read where discovery saw the files: the conf directory, and bootstrap.conf where the bootstrap read it. An older
    // service executor would ignore both and read <installDir>/conf, so one that does not name svc-read@2 gets none (§15.2).
    const found = new Map(this.foundFor(draft.items).map((d) => [discoveredKey(d), d]));
    const requests = members.map(({ item, m }) => {
      const files = (found.get(install(m))?.instance.files ?? []) as { name: string; path?: string }[];
      const bootstrapFile = files.find((f) => f.name === "bootstrap.conf")?.path;
      const request = {
        kind: "svc-read", installDir: m.installDir, ...(m.confDir ? { confDir: m.confDir } : {}), ...(typeof bootstrapFile === "string" ? { bootstrapFile } : {}),
        timeoutSeconds: 30, requestedBy: actor.id, draft: draftId,
      };
      return { item, m, request, missing: this.o.handoff.missing(m.host, request, "service") };
    });
    const old = requests.filter((r) => r.missing.length);
    if (old.length) throw new TakeoverError(409, "confirm/executor", "The service executor of a host cannot read an installation's conf directory where discovery saw it (upgrade it).", old.map((r) => `${install(r.m)}: version ${this.o.handoff.executor(r.m.host, "service").heartbeat?.version} does not name ${r.missing.join(", ")}`));

    const reads = requests.map(({ item, m, request }) => {
      const id = newJobId("svc-read");
      this.o.handoff.submit(id, request, m.host, "service");
      return { id, item, m };
    });
    this.o.store.audit(actor, "service.draft-reading", draftId, { reads: reads.map((r) => ({ job: r.id, installation: install(r.m) })) });
    const end = Date.now() + (this.o.readTimeoutMs ?? 60_000);
    while (reads.some((r) => !isFinal(this.o.handoff.status(r.id)?.state)) && Date.now() < end) await this.sleep(this.o.pollMs ?? 250);

    const problems: string[] = [];
    const byItem = new Map<string, ConfigMember[]>();
    for (const r of reads) {
      const status = this.o.handoff.status(r.id);
      const content = this.o.handoff.envContent(r.id);
      if (status?.state !== "succeeded") { problems.push(`${install(r.m)}: ${status ? `${status.state}${status.message ? `: ${status.message}` : ""}` : "not read in time (is the service executor running?)"}`); continue; }
      if (!content) { problems.push(`${install(r.m)}: the files did not arrive`); continue; }
      let sent: { files: ReadFile[] };
      try { sent = JSON.parse(content); } catch { problems.push(`${install(r.m)}: unreadable answer`); continue; }
      // The assessment was made on what discovery saw: a file changed since then needs a new discovery and draft.
      const discovered = (found.get(install(r.m))?.instance.files ?? []) as { name: string; sha256: string; path?: string }[];
      // Read somewhere else than discovery saw it (a service executor too old for confDir): not the same file.
      const elsewhere = sent.files.filter((f) => discovered.some((d) => d.name === f.name && d.path && f.path && d.path !== f.path)).map((f) => f.name);
      if (elsewhere.length) { problems.push(`${install(r.m)}: read ${elsewhere.join(", ")} elsewhere than discovery found them (upgrade the service executor)`); continue; }
      const seen = new Map(discovered.map((f) => [f.name, f.sha256]));
      const changed = sent.files.filter((f) => seen.has(f.name) && seen.get(f.name) !== f.sha256).map((f) => f.name);
      if (changed.length) { problems.push(`${install(r.m)}: changed since discovery: ${changed.join(", ")}; discover again and make a new draft`); continue; }
      try {
        const files = sent.files.map((f) => importFile(f, this.o.box!));
        const missing = ((status.result as unknown as { missing?: string[] }).missing ?? []);
        byItem.set(r.item, [...(byItem.get(r.item) ?? []), { host: r.m.host, installDir: r.m.installDir, confDir: confDirOf(r.m), files, missing }]);
      } catch (error) { problems.push(`${install(r.m)}: ${(error as Error).message}`); }
    }
    return { reads, byItem, problems };
  }

  /**
   * The certificate on each item's hosts (2026-11-29), for the draft page before confirming: the files are read as
   * confirming reads them (svc-read), the keystore is opened with nifi.properties' passwords, and compared with the
   * library. keystores: the keystore file's sha256 of every library version ("cert#version"). Nothing is kept.
   */
  async hostCerts(draftId: string, actor: Actor): Promise<{ items: Record<string, HostCert>; keystores: Record<string, string | null> }> {
    if (!this.o.box) throw new TakeoverError(503, "confirm/no-key", "DEPLOYER_CREDENTIAL_ENCRYPTION_KEY is not set: the files read hold secrets and cannot be opened.");
    const draft = this.draft(draftId);
    if (draft.state !== "open") throw new TakeoverError(409, "draft/closed", `Takeover draft ${draftId} is ${draft.state}.`);
    if (!draft.items.length) throw new TakeoverError(409, "draft/empty", `Takeover draft ${draftId} has no items.`);
    const { byItem, problems } = await this.readFiles(draftId, draft, actor);
    if (problems.length) throw new TakeoverError(409, "confirm/read", "The files could not be read from every installation.", problems);
    const sources = new CertSources(this.o.store, this.o.box);
    const items: Record<string, HostCert> = {};
    for (const [item, ms] of byItem) {
      const h = this.hostCert(ms, sources);
      if (h.state === "ok") { const { sealed: _s, ...view } = h; items[item] = view; } else items[item] = h;
    }
    const keystores = Object.fromEntries(this.o.store.nifiCerts().flatMap((c) => c.versions.map((v) => [`${c.id}#${v.version}`, sources.keystoreSha(c.id, v.version)])));
    return { items, keystores };
  }

  /** One item's certificate as its read files have it: opened as the upload of the library opens one (openUpload). */
  private hostCert(ms: ConfigMember[], sources: CertSources): HostCertRead {
    const box = this.o.box!;
    const unreadable = (message: string): HostCertRead => ({ state: "unreadable", message: `${message}; upload its keystore, truststore and config.json under Services > Certificates first, then choose it` });
    const lacking = ms.filter((m) => !m.files.some((f) => f.name === "keystore")).map((m) => m.host);
    if (lacking.length) return unreadable(`no keystore was read on ${lacking.join(", ")} (nifi.properties names none, or the service executor is older than 0.9.9)`);
    const shas = [...new Set(ms.map((m) => m.files.find((f) => f.name === "keystore")!.sha256))];
    if (shas.length > 1) return { state: "differ", shas };
    const m = ms[0]!;
    const file = (name: string) => { const f = m.files.find((x) => x.name === name); const o = f && openFile(f, box); return o?.ok ? o.bytes : undefined; };
    const keystore = file("keystore"), truststore = file("truststore"), props = file("nifi.properties");
    if (!keystore) return unreadable(`the keystore read on ${m.host} cannot be opened`);
    if (!truststore) return unreadable(`no truststore was read on ${m.host}`);
    if (!props) return unreadable(`nifi.properties was not read on ${m.host}`);
    const have = effectiveProperties(props);
    const v = (k: string) => (have.get(k)?.value ?? "").trim();
    const prot = ["keystorePasswd", "keyPasswd", "truststorePasswd"].filter((k) => v(`nifi.security.${k}.protected`));
    if (prot.length) return unreadable(`nifi.properties has the store passwords encrypted (${prot.map((k) => `nifi.security.${k}.protected`).join(", ")})`);
    const keyStorePassword = v("nifi.security.keystorePasswd");
    if (!keyStorePassword) return unreadable("nifi.properties sets no nifi.security.keystorePasswd");
    const typeOf = (store: "keystore" | "truststore"): StoreType | string => {
      const given = v(`nifi.security.${store}Type`).toUpperCase();
      return given || (v(`nifi.security.${store}`).toLowerCase().endsWith(".jks") ? "JKS" : "PKCS12");
    };
    const kt = typeOf("keystore"), tt = typeOf("truststore");
    const bad = [kt, tt].find((t) => t !== "JKS" && t !== "PKCS12");
    if (bad) return unreadable(`the store type ${bad} is not supported (JKS or PKCS12)`);
    const config = {
      keyStore: "keystore", keyStoreType: kt as StoreType, keyStorePassword, keyPassword: v("nifi.security.keyPasswd") || keyStorePassword,
      trustStore: "truststore", trustStoreType: tt as StoreType, trustStorePassword: v("nifi.security.truststorePasswd"), dn: null,
    };
    const opened = openUpload({
      keystore: { bytes: keystore, type: config.keyStoreType, password: config.keyStorePassword, keyPassword: config.keyPassword },
      truststore: { bytes: truststore, type: config.trustStoreType, password: config.trustStorePassword },
    });
    if (opened.keystore instanceof CertError) return unreadable(`the keystore does not open with the passwords of nifi.properties (${opened.keystore.message})`);
    if (opened.truststore instanceof CertError) return unreadable(`the truststore does not open with the passwords of nifi.properties (${opened.truststore.message})`);
    const upload: ReadUpload = { config, opened, keystoreBytes: keystore, truststoreBytes: truststore };
    const facts = plainFacts(opened.keystore, opened.truststore);
    const sha256 = shas[0]!;
    const matches = this.o.store.nifiCerts().flatMap((c) => c.versions.map((x) => ({ cert: c.id, version: x.version }))).filter((x) => sources.keystoreSha(x.cert, x.version) === sha256);
    return { state: "ok", sha256, subject: facts.subject, notAfter: facts.notAfter, matches, sealed: sealVersion(upload, box) };
  }

  /** The name of a service's own certificate in the library: "<service> (own)", numbered when taken. */
  private ownName(service: string, taken: Set<string>): string {
    const base = `${service.slice(0, 50)} (own`;
    for (let n = 1; ; n++) {
      const name = n === 1 ? `${base})` : `${base} ${n})`;
      if (!taken.has(name)) { taken.add(name); return name; }
    }
  }

  /**
   * Confirms a draft (§6 step 5): every installation's configuration files are read on its host (svc-read), checked
   * against what discovery fingerprinted (the assessment was made on those), sealed, and imported as revision 1 while
   * the items are registered, in one transaction. Nothing on the hosts changes. An item whose certificate is "the one
   * on the host" ({host: true}) gets the keystore, truststore and passwords read saved to the library as its own entry
   * ("<service> (own)", used by it only) and bound; a library version that is that keystore already is bound instead.
   */
  async confirm(draftId: string, actor: Actor, certsIn?: unknown): Promise<{ draft: ServiceDraft; registered: string[]; reads: string[]; unbound: string[]; saved: { service: string; cert: string; version: number }[] }> {
    if (!this.o.box) throw new TakeoverError(503, "confirm/no-key", "DEPLOYER_CREDENTIAL_ENCRYPTION_KEY is not set: the imported files hold secrets and cannot be kept unsealed.");
    const draft = this.draft(draftId);
    if (draft.state !== "open") throw new TakeoverError(409, "draft/closed", `Takeover draft ${draftId} is ${draft.state}.`);
    if (!draft.items.length) throw new TakeoverError(409, "draft/empty", `Takeover draft ${draftId} has no items.`);
    const certs = this.certChoice(draft, certsIn);
    if (this.confirming.has(draftId)) throw new TakeoverError(409, "confirm/running", `Takeover draft ${draftId} is being confirmed already.`);
    this.confirming.add(draftId);
    try {
      const { reads, byItem, problems } = await this.readFiles(draftId, draft, actor);
      // S41 step 6: a keystore read from a host must be the chosen version's file (the executor and NiFi use one certificate).
      const hosts = new Map<string, HostCertRead>();
      const unreadable: string[] = [];
      if (!problems.length) {
        const sources = new CertSources(this.o.store, this.o.box);
        for (const [item, ms] of byItem) {
          const c = certs.get(item)!;
          if ("host" in c) {
            const h = this.hostCert(ms, sources);
            if (h.state === "unreadable") unreadable.push(`${item}: ${h.message}`); else hosts.set(item, h);
            continue;
          }
          const want = sources.keystoreSha(c.cert, c.version);
          for (const m of ms) {
            const k = m.files.find((f) => f.name === "keystore");
            if (k && want && k.sha256 !== want) problems.push(`${item} ${m.host}: the keystore on the host (sha256 ${k.sha256.slice(0, 12)}) is not ${this.o.store.nifiCert(c.cert)?.name ?? c.cert} v${c.version} (sha256 ${want.slice(0, 12)}); a takeover keeps what runs: choose the certificate on the host, then replace it on the Certificates page after the takeover`);
          }
        }
      }
      if (problems.length) throw new TakeoverError(409, "confirm/read", "The configuration could not be imported from every installation; nothing was registered.", problems);
      if (unreadable.length) throw new TakeoverError(409, "confirm/host-cert", "The certificate on the host cannot be kept as it is; nothing was registered.", unreadable);
      const configs: Record<string, ServiceConfigBody> = Object.fromEntries([...byItem].map(([item, ms]) => [item, { members: ms }]));
      const taken = new Set(this.o.store.nifiCerts().map((c) => c.name));
      const names = new Map([...hosts].filter(([, h]) => h.state === "ok" && !h.matches.length).map(([item]) => [item, this.ownName(item, taken)]));
      try {
        const registered = this.o.store.confirmServiceDraft(draftId, configs, actor, draft.updatedAt);
        // S40: the chosen certificates; a service without one is registered, but its executor cannot call its NiFi yet.
        const bound = new Set<string>(), saved: { service: string; cert: string; version: number }[] = [];
        for (const [item, c] of certs) {
          if (!("host" in c)) { this.o.store.bindServiceCert(item, c.cert, c.version, actor); bound.add(item); continue; }
          const h = hosts.get(item)!;
          // Different keystores on the nodes: no one library version is the service's; marked as its own, like sync does.
          if (h.state !== "ok") { this.o.store.setServiceCertSource(item, { own: null }, actor); continue; }
          const to = h.matches[0] ?? this.o.store.addNifiCert(names.get(item)!, item, h.sealed, actor);
          if (!h.matches.length) saved.push({ service: item, ...to });
          this.o.store.bindServiceCert(item, to.cert, to.version, actor);
          bound.add(item);
        }
        return { draft: this.o.store.serviceDraft(draftId)!, registered, reads: reads.map((r) => r.id), unbound: registered.filter((s) => !bound.has(s)), saved };
      } catch (error) {
        if (error instanceof StoreError) throw new TakeoverError(409, error.code, error.message, error.details);
        throw error;
      }
    } finally {
      this.confirming.delete(draftId);
    }
  }

  /** S40: {<item id>: {cert, version} | {host: true}} checked against the draft's items and the certificate library. */
  private certChoice(draft: ServiceDraft, value: unknown): Map<string, CertPick> {
    const out = new Map<string, CertPick>();
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TakeoverError(400, "confirm/certs", "certs maps item ids to {cert, version} or {host: true}.");
    const items = new Set(draft.items.map((i) => i.id));
    for (const [item, c] of Object.entries(value as Record<string, unknown>)) {
      if (c === null) continue;
      if (!items.has(item)) throw new TakeoverError(400, "confirm/certs", `${item} is not an item of draft ${draft.id}.`);
      const { cert, version, host } = (c ?? {}) as { cert?: unknown; version?: unknown; host?: unknown };
      if (host !== undefined) {
        if (host !== true || cert !== undefined || version !== undefined) throw new TakeoverError(400, "confirm/certs", `${item}: the certificate on the host is {host: true}, without cert or version.`);
        out.set(item, { host: true });
        continue;
      }
      if (typeof cert !== "string" || !Number.isInteger(version)) throw new TakeoverError(400, "confirm/certs", `${item}: a certificate is {cert, version}, or {host: true} for the one on the host.`);
      if (!this.o.store.nifiCert(cert)?.versions.some((v) => v.version === version)) throw new TakeoverError(400, "cert/unknown", `${item}: certificate ${cert} has no version ${String(version)}.`);
      out.set(item, { cert, version: version as number });
    }
    const none = draft.items.filter((i) => !out.has(i.id)).map((i) => i.id);
    if (none.length) throw new TakeoverError(400, "confirm/certs", `Choose a certificate for every item (certs: a library version, or the one on the host): missing for ${none.join(", ")}.`);
    return out;
  }

  /** Asks the Onboarding Assessor to explain the findings (P1, optional): 503 without OMA, and taking over goes on. */
  async review(draftId: string, actor: Actor): Promise<ServiceDraft> {
    if (!this.o.oma) throw new TakeoverError(503, "review/unavailable", "The AI review needs OMA (DEPLOYER_OMA_ASSESSOR_AGENT and the OMA connection); the rules' findings and confirming work without it.");
    const draft = this.draft(draftId);
    if (draft.state !== "open") throw new TakeoverError(409, "draft/closed", `Takeover draft ${draftId} is ${draft.state}.`);
    if (draft.review?.state === "running") return draft;
    const requestedAt = new Date().toISOString();
    try {
      const session = await this.o.oma.open(`Deployer takeover assessment · ${draftId}`, draftId, reviewPrompt(draftId, draft.environment, draft.items));
      this.o.store.setServiceDraftReview(draftId, { state: "running", session, requestedAt, requestedBy: actor.id });
    } catch (error) {
      this.o.store.setServiceDraftReview(draftId, { state: "failed", session: null, requestedAt, requestedBy: actor.id, finishedAt: new Date().toISOString(), error: (error as Error).message });
    }
    this.o.store.audit(actor, "service.draft-review", draftId, null);
    return this.o.store.serviceDraft(draftId)!;
  }

  /** A draft with its AI review brought up to date (one look at the session while it runs). */
  async withReview(draftId: string): Promise<ServiceDraft> {
    const draft = this.draft(draftId);
    const r = draft.review;
    if (!this.o.oma || r?.state !== "running" || !r.session) return draft;
    try {
      const outcome = sessionOutcome(await this.o.oma.events(r.session));
      if (outcome.error) this.o.store.setServiceDraftReview(draftId, { ...r, state: "failed", finishedAt: new Date().toISOString(), error: outcome.error });
      else if (outcome.ended && outcome.text) this.o.store.setServiceDraftReview(draftId, { ...r, state: "done", finishedAt: new Date().toISOString(), text: outcome.text });
    } catch { /* OMA unreachable for now: the review stays running, the draft is still usable. */ }
    return this.o.store.serviceDraft(draftId)!;
  }
}

const isFinal = (state: string | undefined) => state === "succeeded" || state === "failed" || state === "refused" || state === "rolled-back";
