// Service ops pages: the managed services (NiFi) of this environment, and taking them over.
// Services: the overview (OverviewPage.tsx, prototype screen 1) and, opened from a card, the service's page (ServiceDetail.tsx).
// Takeover: discover on each host's service executor, make a draft from the newest discoveries (grouped and assessed by
// rules, P1), edit it, confirm it (which imports each installation's configuration files as revision 1). Nothing here
// changes anything on the hosts.

import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "./api.ts";
import { certsForConfirm, moveKey } from "./draft-certs.ts";
import type { DiscoveryView, DraftItem, DraftSummary, Finding, HostView, ServiceDraft, Skipped } from "./api.ts";
import { copyText } from "./clipboard.ts";
import { ask } from "./Confirm.tsx";
import { Markdown } from "./Markdown.tsx";
import { OverviewPage } from "./OverviewPage.tsx";
import { ServiceDetail } from "./ServiceDetail.tsx";
import { ConfCell, confElsewhere, memberKey, SEVERITY, when } from "./svc.tsx";
import { usePageFocus } from "./focus.ts";

type Problem = { message: string; details: string[] };
const problemOf = (e: unknown): Problem => ({ message: (e as Error).message, details: (e as api.ApiError).details ?? [] });

function ProblemLine({ problem }: { problem: Problem | undefined }) {
  if (!problem) return null;
  return <div className="error">{problem.message}{problem.details.length > 0 && <ul>{problem.details.map((d) => <li key={d}>{d}</li>)}</ul>}</div>;
}

export function ServicesPage({ onTakeover, isAdmin, initialOpen, initialDraft }: { onTakeover: () => void; isAdmin: boolean; initialOpen?: string; initialDraft?: string }) {
  const [open, setOpen] = useState<string | undefined>(initialOpen);
  const [openTab, setOpenTab] = useState<string | undefined>();
  usePageFocus("service", open);
  // Another page can send the person to a service's tab (oa:open-service).
  useEffect(() => {
    const on = (e: Event) => { const d = (e as CustomEvent<{ id: string; tab: string }>).detail; if (d.id !== open) { setOpenTab(d.tab); setOpen(d.id); } };
    window.addEventListener("oa:open-service", on);
    return () => window.removeEventListener("oa:open-service", on);
  }, [open]);
  if (open) return <ServiceDetail key={open} id={open} isAdmin={isAdmin} {...(initialDraft && open === initialOpen ? { initialDraft } : {})} {...(openTab ? { initialTab: openTab } : {})} onBack={() => setOpen(undefined)} />;
  return <OverviewPage onOpen={(id) => { setOpenTab(undefined); setOpen(id); }} onTakeover={onTakeover} />;
}

// Takeover.

// The manual step of a takeover (S40, S28): what operations give the NiFi certificate's identity in each NiFi. The
// service executor connects with the certificate chosen for the service from the certificate library (the one NiFi
// itself uses), so there is one identity, its DN, read from the certificate.
const NIFI_POLICIES: [string, string, string][] = [
  ["/flow", "view the user interface", "versions, flow status, bulletins, back pressure"],
  ["/system", "view system diagnostics", "heap, GC, threads, repositories"],
  ["/controller", "view the controller", "cluster nodes and the coordinator"],
  ["/process-groups/<root group id>", "view the component (root group, inherited)", "group, port and processor names in the flow walk"],
  ["/provenance", "query provenance", "FlowFile trace"],
  ["/provenance-data/process-groups/<root group id>", "view provenance (root group, inherited)", "FlowFile trace events"],
  ["/data/process-groups/<root group id>", "view the data (root group, inherited)", "the FlowFile attributes of trace events"],
  ["/controller (write)", "modify the controller", "a cluster's rolling changes: disconnect, offload and connect a node"],
];

function NifiPolicies() {
  return (
    <details className="card">
      <summary>Before the takeover: the NiFi certificate and its policies (done by operations)</summary>
      <p className="muted small">Each NiFi server's service executor calls its local NiFi with the certificate chosen for the service from the certificate library (Services &gt; Certificates): the NiFi's own certificate, the one in its keystore. Choose it below for each item, the one on the host (kept as it is, saved to the library on confirming) or one uploaded there: <strong>until a certificate is chosen, the service executor cannot connect to that NiFi</strong> (no nodes, queues, bulletins, trace or rolling changes).</p>
      <p className="muted small">In NiFi, give the certificate's DN these policies (on a cluster once, any node passes it on; the cluster's nodes usually exist as users already). <strong>On a standalone NiFi, first add the DN as a user</strong> (Users). NiFi matches the DN as written: copy it from the draft below, <span className="mono">CN=S2S,OU=NIFI</span> and <span className="mono">CN=S2S, OU=NIFI</span> are two different users. Content is never read; to stop one executor, revoke its executor token, not the policies (the nodes share them).</p>
      <table>
        <thead><tr><th>Resource</th><th>Policy in the NiFi UI</th><th>For</th></tr></thead>
        <tbody>{NIFI_POLICIES.map(([resource, policy, why]) => <tr key={resource}><td className="mono small">{resource}</td><td>{policy}</td><td className="muted small">{why}</td></tr>)}</tbody>
      </table>
    </details>
  );
}
const FINAL = new Set(["succeeded", "failed", "refused", "rolled-back"]);

export function TakeoverPage({ isAdmin, onRegistered }: { isAdmin: boolean; onRegistered: () => void }) {
  const [hosts, setHosts] = useState<HostView[] | undefined>();
  const [discoveries, setDiscoveries] = useState<Record<string, DiscoveryView | null>>({});
  const [drafts, setDrafts] = useState<DraftSummary[]>([]);
  const [open, setOpen] = useState<string | undefined>();
  const [made, setMade] = useState<{ skipped: Skipped[]; missing: string[] } | undefined>();
  const [problem, setProblem] = useState<Problem | undefined>();
  const loadDiscovery = useCallback((host: string) => api.discovery(host).then((d) => setDiscoveries((was) => ({ ...was, [host]: d })), () => setDiscoveries((was) => ({ ...was, [host]: null }))), []);
  const refresh = useCallback(() => {
    api.hosts().then((r) => {
      const withService = r.hosts.filter((h) => h.service);
      setHosts(withService);
      for (const h of withService) void loadDiscovery(h.id);
    }, (e) => setProblem(problemOf(e)));
    api.serviceDrafts().then((r) => setDrafts(r.drafts), (e) => setProblem(problemOf(e)));
  }, [loadDiscovery]);
  useEffect(() => { refresh(); }, [refresh]);
  // While a discovery runs, look again every two seconds.
  const running = Object.values(discoveries).some((d) => d && !FINAL.has(d.state));
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => { for (const [h, d] of Object.entries(discoveries)) if (d && !FINAL.has(d.state)) void loadDiscovery(h); }, 2_000);
    return () => clearInterval(t);
  }, [running, discoveries, loadDiscovery]);

  const makeDraft = () => {
    setProblem(undefined);
    api.createServiceDraft().then((r) => { setMade({ skipped: r.skipped, missing: r.missing }); setOpen(r.draft.id); refresh(); }, (e) => setProblem(problemOf(e)));
  };
  if (!hosts) return problem ? <ProblemLine problem={problem} /> : <p className="muted">Loading…</p>;
  const openDrafts = drafts.filter((d) => d.state === "open");
  const closed = drafts.filter((d) => d.state !== "open");
  return (
    <>
      <div className="toolbar">
        <h1>Takeover</h1>
        <span className="muted">1. Discover on each host's service executor (it only reads). 2. Make a draft: the Deployer groups what it found into clusters and standalone instances and lists differences between nodes and risks. 3. Edit the draft and confirm it: each installation's configuration files are read and kept as revision 1. Nothing on the hosts changes.</span>
      </div>
      <ProblemLine problem={problem} />
      <NifiPolicies />
      <h2>1 · Discover</h2>
      {!hosts.length ? <p className="muted">No host has a service executor yet: install one on the NiFi servers and issue its token on the Hosts page.</p> : (
        <table>
          <thead><tr><th>Host</th><th>Service executor</th><th>Newest discovery</th><th>Found</th>{isAdmin && <th></th>}</tr></thead>
          <tbody>{hosts.map((h) => <DiscoveryRow key={h.id} host={h} discovery={discoveries[h.id]} isAdmin={isAdmin} onStarted={() => loadDiscovery(h.id)} onProblem={setProblem} />)}</tbody>
        </table>
      )}
      <h2>2 · Draft</h2>
      {isAdmin && <div className="row">
        <button className="primary" onClick={makeDraft} disabled={running || !hosts.length}>Make a draft from the newest discoveries</button>
        <span className="muted">Installations already registered are left out.</span>
      </div>}
      {made && (made.skipped.length > 0 || made.missing.length > 0) && <div className="banner info">
        {made.missing.length > 0 && <div>No finished discovery on: {made.missing.join(", ")}.</div>}
        {made.skipped.length > 0 && <>Left out:<ul>{made.skipped.map((s) => <li key={`${s.host}:${s.installDir}`}><span className="mono">{s.host}:{s.installDir}</span> {s.reason}</li>)}</ul></>}
      </div>}
      {openDrafts.length > 0 && !open && <table>
        <thead><tr><th>Open draft</th><th>From</th><th>Made</th><th>Changed</th></tr></thead>
        <tbody>{openDrafts.map((d) => <tr key={d.id} className="app" onClick={() => setOpen(d.id)}><td className="mono">{d.id}</td><td className="mono">{d.sources.map((s) => s.host).join(", ")}</td><td className="muted">{when(d.createdAt)} · {d.createdBy}</td><td className="muted">{when(d.updatedAt)} · {d.updatedBy}</td></tr>)}</tbody>
      </table>}
      {!openDrafts.length && !open && <p className="muted">No open draft.</p>}
      {open && <DraftPanel key={open} id={open} isAdmin={isAdmin} onClose={() => { setOpen(undefined); setMade(undefined); refresh(); }} onConfirmed={() => { setOpen(undefined); setMade(undefined); refresh(); onRegistered(); }} />}
      {closed.length > 0 && <details>
        <summary>Earlier drafts ({closed.length})</summary>
        <table><tbody>{closed.map((d) => <tr key={d.id} className="app" onClick={() => setOpen(d.id)}><td className="mono">{d.id}</td><td><span className={`badge ${d.state === "confirmed" ? "ok" : "muted"}`}>{d.state === "confirmed" ? "Confirmed" : "Discarded"}</span></td><td className="muted">{when(d.updatedAt)} · {d.updatedBy}</td></tr>)}</tbody></table>
      </details>}
    </>
  );
}

function DiscoveryRow({ host, discovery, isAdmin, onStarted, onProblem }: { host: HostView; discovery: DiscoveryView | null | undefined; isAdmin: boolean; onStarted: () => void; onProblem: (p: Problem | undefined) => void }) {
  // Installations to read as well (not running, or not in a scanned directory): each an install directory, with its
  // conf directory when that is elsewhere and bootstrap.conf's conf.dir does not say so.
  const [dirs, setDirs] = useState<{ install: string; conf: string }[]>([{ install: "", conf: "" }]);
  const e = host.service!;
  const busy = discovery ? !FINAL.has(discovery.state) : false;
  const setDir = (i: number, field: "install" | "conf", value: string) => setDirs(dirs.map((d, j) => (j === i ? { ...d, [field]: value } : d)));
  const start = () => {
    onProblem(undefined);
    const list: api.DiscoverDir[] = dirs.map((d) => ({ install: d.install.trim(), conf: d.conf.trim() })).filter((d) => d.install)
      .map((d) => (d.conf ? { install: d.install, conf: d.conf } : d.install));
    api.discover(host.id, list).then(onStarted, (err) => onProblem(problemOf(err)));
  };
  const r = discovery?.result;
  return (
    <tr>
      <td className="mono">{host.id}</td>
      <td>{e.online ? <span className="badge ok">Online</span> : <span className="badge bad" title={e.reason}>Offline</span>} <span className="muted">{e.heartbeat?.version}{e.heartbeat && !e.heartbeat.isRoot ? ` · runs as ${e.heartbeat.user ?? "a user"}, sees only that user's NiFi` : ""}</span></td>
      <td>{discovery === undefined ? <span className="muted">…</span> : discovery === null ? <span className="muted">None yet</span> : <>
        <span className={`badge ${discovery.state === "succeeded" ? "ok" : FINAL.has(discovery.state) ? "bad" : "info"}`}>{discovery.state}</span> <span className="muted">{when(discovery.finishedAt ?? discovery.startedAt)}</span>
        {discovery.message && discovery.state !== "succeeded" && <div className="error small">{discovery.message}</div>}
      </>}</td>
      <td className="small">{r ? <>
        {r.instances.map((i) => <div key={`${String(i.installDir)}:${String(i.confDir ?? "")}`}><span className="mono">{String(i.installDir)}</span>{typeof i.confDir === "string" && confElsewhere({ installDir: String(i.installDir), confDir: i.confDir }) && <span className="mono muted"> · conf {i.confDir}</span>} NiFi {String(i.version ?? "?")} {i.running ? <span className="badge ok">running</span> : <span className="badge muted">stopped</span>}{i.cluster?.isNode ? <span className="badge info">node</span> : null}</div>)}
        {!r.instances.length && <span className="muted">No NiFi found</span>}
        {r.dirs.filter((d) => !d.found).map((d) => <div key={`${d.dir}:${d.conf ?? ""}`} className="error">{d.dir}{d.conf ? ` (conf ${d.conf})` : ""}: {d.error ?? "no NiFi there"}</div>)}
        {r.skipped.length > 0 && <div className="muted">{r.skipped.length} process(es) of other users not read</div>}
      </> : <span className="muted">—</span>}</td>
      {isAdmin && <td>
        {dirs.map((d, i) => (
          <div className="row" key={i}>
            <input value={d.install} onChange={(ev) => setDir(i, "install", ev.target.value)} placeholder="Install directory (optional)"
              title="Absolute path of a NiFi installation (bin/, lib/) that is not running or not in a scanned directory" />
            <input value={d.conf} onChange={(ev) => setDir(i, "conf", ev.target.value)} placeholder="Conf directory (if elsewhere)"
              title="Where its nifi.properties is, when not <install>/conf and not named by conf.dir in <install>/conf/bootstrap.conf" />
            {dirs.length > 1 && <button className="link" onClick={() => setDirs(dirs.filter((_, j) => j !== i))} title="Remove this row">Remove</button>}
          </div>
        ))}
        <div className="row">
          {dirs.length < 32 && <button className="link" onClick={() => setDirs([...dirs, { install: "", conf: "" }])}>Add another</button>}
          <button onClick={start} disabled={busy || !e.online}>{busy ? "Discovering…" : "Discover"}</button>
        </div>
      </td>}
    </tr>
  );
}

const plain = (item: ServiceDraft["items"][number]): DraftItem => { const { updatedAt: _a, updatedBy: _b, ...rest } = item; return rest as DraftItem; };

function DraftPanel({ id, isAdmin, onClose, onConfirmed }: { id: string; isAdmin: boolean; onClose: () => void; onConfirmed: () => void }) {
  const [d, setD] = useState<ServiceDraft | undefined>();
  const [problem, setProblem] = useState<Problem | undefined>();
  const [busy, setBusy] = useState("");
  // S40: the certificate library and the version chosen for each item ("cert#version").
  const [library, setLibrary] = useState<api.CertLibrary | null | undefined>();
  const [certs, setCerts] = useState<Record<string, string>>({});
  // 2026-11-29: the certificate on each item's hosts ("host" in certs keeps it as it is); null: it could not be read.
  const [hostCerts, setHostCerts] = useState<Awaited<ReturnType<typeof api.draftHostCerts>> | null | undefined>();
  const [hostProblem, setHostProblem] = useState<Problem | undefined>();
  // rc.20: the items whose id or note was changed but not saved yet (confirming would register the saved id).
  const [unsaved, setUnsaved] = useState<string[]>([]);
  const markUnsaved = useCallback((item: string, on: boolean) => setUnsaved((was) => was.includes(item) === on ? was : on ? [...was, item] : was.filter((i) => i !== item)), []);
  // Renames saved while the hosts' certificates were still being read: applied to what the read returns.
  const renamed = useRef<[string, string][]>([]);
  const load =useCallback(() => { api.serviceDraft(id).then(setD, (e) => setProblem(problemOf(e))); }, [id]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (isAdmin) api.nifiCerts().then(setLibrary, () => setLibrary(null)); }, [isAdmin]);
  const open = isAdmin && d?.state === "open";
  useEffect(() => {
    if (!open) return;
    api.draftHostCerts(id).then((read) => {
      const h = { ...read, items: renamed.current.reduce((items, [from, to]) => moveKey(items, from, to), read.items) };
      setHostCerts(h);
      // The library version that is the host's keystore is chosen; without one, the certificate on the host.
      setCerts((was) => ({ ...Object.fromEntries(Object.entries(h.items).flatMap(([item, c]) => c.state === "ok" ? [[item, c.matches[0] ? `${c.matches[0].cert}#${c.matches[0].version}` : "host"]] : c.state === "differ" ? [[item, "host"]] : [])), ...was }));
    }, (e) => { setHostCerts(null); setHostProblem(problemOf(e)); });
  }, [id, open]);
  // While the AI review runs, look again.
  useEffect(() => {
    if (d?.review?.state !== "running") return;
    const t = setInterval(load, 4_000);
    return () => clearInterval(t);
  }, [d?.review?.state, load]);
  const act = (label: string, p: () => Promise<ServiceDraft | void>) => {
    setProblem(undefined); setBusy(label);
    p().then((next) => { if (next) setD(next); else load(); }, (e) => { setProblem(problemOf(e)); load(); }).finally(() => setBusy(""));
  };
  if (!d) return <section className="card panel">{problem ? <ProblemLine problem={problem} /> : <p className="muted">Loading…</p>}</section>;
  const editable = isAdmin && d.state === "open";
  const errors = d.items.flatMap((i) => (i.findings ?? []) as Finding[]).filter((f) => f.severity === "error").length;
  const unchosen = d.items.filter((i) => !certs[i.id]).map((i) => i.id);
  const mismatched = d.items.filter((i) => mismatchOf(hostCerts, i.id, certs[i.id])).map((i) => i.id);
  const confirm = async () => {
    const what = d.items.map((i) => `${i.kind === "cluster" ? "cluster" : "standalone"} ${i.id}`).join(", ");
    const question = `Confirm draft ${d.id}? It registers ${what}. Each installation's configuration files are read on its host and kept as revision 1; nothing on the hosts changes.${errors ? ` The draft still has ${errors} error finding(s).` : ""}`;
    if (!(await ask(question, { confirm: "Confirm takeover" }))) return;
    setProblem(undefined); setBusy("confirm");
    api.confirmDraft(d.id, certsForConfirm(certs, d.items.map((i) => i.id))).then(() => onConfirmed(), (e) => { setProblem(problemOf(e)); load(); }).finally(() => setBusy(""));
  };
  const discard = async () => {
    if (!(await ask(`Discard draft ${d.id}? Nothing is registered; discover and make a new draft to start again.`, { confirm: "Discard draft", danger: true }))) return;
    act("discard", () => api.discardDraft(d.id));
  };
  const remove = async (item: string) => {
    if (!(await ask(`Remove ${item} from the draft? It is not taken over when the draft is confirmed.`, { confirm: "Remove", danger: true }))) return;
    act("remove", () => api.removeDraftItem(d.id, item));
  };
  // A new id: the item under the new id first would hold the same installations twice, so the old one goes first, and comes back if the new one is refused.
  const rename = (item: ServiceDraft["items"][number], next: string, note: string) => act("save", async () => {
    const was = plain(item);
    const changed = { ...was, id: next, note: note || null } as DraftItem;
    if (next === was.id) return (await api.putDraftItem(d.id, changed)).draft;
    await api.removeDraftItem(d.id, was.id);
    let saved: ServiceDraft;
    try { saved = (await api.putDraftItem(d.id, changed)).draft; } catch (e) { await api.putDraftItem(d.id, was).catch(() => undefined); throw e; }
    // rc.20: the same installations under the new id: its certificate choice and the host's certificate move with it.
    renamed.current.push([was.id, next]);
    setCerts((c) => moveKey(c, was.id, next));
    setHostCerts((h) => h ? { ...h, items: moveKey(h.items, was.id, next) } : h);
    return saved;
  });
  return (
    <section className="card panel">
      <div className="toolbar">
        <h2>Draft <span className="mono">{d.id}</span></h2>
        <span className={`badge ${d.state === "open" ? "info" : d.state === "confirmed" ? "ok" : "muted"}`}>{d.state}</span>
        <span className="muted">from {d.sources.map((s) => s.host).join(", ")} · {when(d.createdAt)} by {d.createdBy}</span>
        <button className="link" onClick={onClose}>Close</button>
      </div>
      {d.items.map((item) => <DraftItemCard key={item.id} item={item} editable={editable} busy={Boolean(busy)} onRemove={() => remove(item.id)} onSave={(next, note) => rename(item, next, note)} onUnsaved={markUnsaved}
        cert={editable ? <CertChoice library={library} service={item.id} host={hostCerts === undefined ? undefined : hostCerts?.items[item.id] ?? null} keystores={hostCerts?.keystores ?? {}} value={certs[item.id] ?? ""} onChange={(v) => setCerts((was) => ({ ...was, [item.id]: v }))} /> : undefined} />)}
      {editable && hostProblem && <><p className="muted small">The certificates on the hosts could not be read: choose one from the library.</p><ProblemLine problem={hostProblem} /></>}
      {!d.items.length && <p className="muted">The draft has no items.</p>}
      {d.review && <div>
        <h3>AI review <span className={`badge ${d.review.state === "done" ? "ok" : d.review.state === "failed" ? "bad" : "info"}`}>{d.review.state}</span></h3>
        {d.review.text && <Markdown text={d.review.text} />}
        {d.review.error && <p className="error">{d.review.error}</p>}
      </div>}
      <ProblemLine problem={problem} />
      {editable && <div className="row">
        <button className="primary" onClick={confirm} disabled={Boolean(busy) || !d.items.length || unsaved.length > 0 || unchosen.length > 0 || mismatched.length > 0} title={unsaved.length ? `Save or undo the changes to ${unsaved.join(", ")} first` : unchosen.length ?`Choose a certificate for ${unchosen.join(", ")} first` : mismatched.length ? `The certificate chosen for ${mismatched.join(", ")} is not the one on the host` : undefined}>{busy === "confirm" ? "Reading the files…" : "Confirm takeover"}</button>
        <button onClick={() => act("assess", () => api.reassessDraft(d.id))} disabled={Boolean(busy)}>Assess again</button>
        <button onClick={() => act("review", () => api.reviewDraft(d.id))} disabled={Boolean(busy) || d.review?.state === "running"} title="Optional: needs OMA">Ask the AI to explain</button>
        <button className="link danger" onClick={discard} disabled={Boolean(busy)}>Discard draft</button>
      </div>}
    </section>
  );
}

// S40: the step of the draft that says which library certificate the service executor connects with, and the DN to
// give the policies to, as the certificate has it.
/** The library version chosen for an item whose keystore on the host is another file (confirming refuses it). */
function mismatchOf(h: { items: Record<string, api.HostCert>; keystores: Record<string, string | null> } | null | undefined, item: string, ref: string | undefined) {
  const c = h?.items[item];
  const want = ref && ref !== "host" ? h?.keystores[ref] : undefined;
  return c?.state === "ok" && want && want !== c.sha256 ? { host: c.sha256, want } : undefined;
}

// 2026-11-29: or the certificate on the host, kept as it is and saved to the library as the service's own on confirming.
function CertChoice({ library, service, host, keystores, value, onChange }: { library: api.CertLibrary | null | undefined; service: string; host: api.HostCert | null | undefined; keystores: Record<string, string | null>; value: string; onChange: (v: string) => void }) {
  const [copied, setCopied] = useState<boolean | undefined>();
  if (library === undefined) return <p className="muted">Loading the certificate library…</p>;
  if (library === null) return <p className="error">The certificate library cannot be read: the service executor cannot connect to this NiFi until a certificate is chosen.</p>;
  const versions = library.certs.flatMap((c) => c.versions.map((v) => ({ ref: `${c.id}#${v.version}`, name: c.name, version: v.version, label: `${c.name} v${v.version} · ${v.subject} · until ${v.notAfter.slice(0, 10)}`, subject: v.subject })));
  // The host's option only when no library version is its keystore (that version is chosen instead).
  const hostOption = host?.state === "ok" && !host.matches.length ? { ref: "host", label: `The certificate on the host (${host.subject} · until ${host.notAfter.slice(0, 10)})`, subject: host.subject }
    : host?.state === "differ" ? { ref: "host", label: "The certificates on the hosts (the nodes have different keystores)", subject: "" } : undefined;
  const options = [...(hostOption ? [hostOption] : []), ...versions];
  const chosen = options.find((o) => o.ref === value);
  const wrong = mismatchOf(host ? { items: { [service]: host }, keystores } : undefined, service, value);
  const wrongVersion = wrong && versions.find((v) => v.ref === value);
  return (
    <div>
      <div className="row">
        <span>Certificate</span>
        <select value={value} onChange={(e) => { setCopied(undefined); onChange(e.target.value); }} disabled={!options.length}>
          <option value="">{options.length ? "Choose the NiFi's certificate…" : "No certificate in the library"}</option>
          {options.map((o) => <option key={o.ref} value={o.ref}>{o.label}</option>)}
        </select>
      </div>
      {host === undefined && <p className="muted small">Reading the certificate on the host…</p>}
      {host?.state === "unreadable" && <p className="muted small">The certificate on the host cannot be kept as it is: {host.message}.</p>}
      {!options.length && <p className="muted small">Upload the NiFi's keystore, truststore and config.json under Services &gt; Certificates first.</p>}
      {!chosen && options.length > 0 && <p className="muted small">Until a certificate is chosen, the service executor cannot connect to this NiFi.</p>}
      {wrong && wrongVersion && <p className="error small">The keystore on the host (sha256 {wrong.host.slice(0, 12)}) is not {wrongVersion.name} v{wrongVersion.version} (sha256 {wrong.want.slice(0, 12)}). A takeover keeps what runs: choose the certificate on the host, then replace it on the Certificates page after the takeover.</p>}
      {value === "host" && host?.state === "ok" && <p className="small">Kept as it is. On confirm the Deployer saves the keystore, truststore and passwords it read from the host to the library as <span className="mono">{service} (own)</span>, used by this service only, and binds it. Nothing changes on the host.</p>}
      {value === "host" && host?.state === "differ" && <p className="small">Kept as they are. The nodes have {host.shas.length} different keystores, so no one certificate is bound: the service is registered as using its own certificates, and its executor cannot call its NiFi until one certificate is put on every node (Certificates page). Nothing changes on the hosts.</p>}
      {chosen && chosen.subject && !wrong && <p className="small">Give this DN the policies above in NiFi (on a standalone NiFi add it as a user first): <code className="mono">{chosen.subject}</code>{" "}
        <button type="button" className="link" onClick={() => { void copyText(chosen.subject).then(setCopied); }}>Copy</button>
        {copied === true && <span className="muted"> copied</span>}{copied === false && <span className="error"> not copied: select it by hand</span>}</p>}
    </div>
  );
}

function DraftItemCard({ item, editable, busy, onRemove, onSave, onUnsaved, cert }: { item: ServiceDraft["items"][number]; editable: boolean; busy: boolean; onRemove: () => void; onSave: (id: string, note: string) => void; onUnsaved: (item: string, on: boolean) => void; cert?: React.ReactNode }) {
  const [id, setId] = useState(item.id);
  const [note, setNote] = useState(item.note ?? "");
  useEffect(() => { setId(item.id); setNote(item.note ?? ""); }, [item.id, item.note]);
  const members = item.kind === "cluster" ? item.nodes : [item.member];
  const findings = (item.findings ?? []) as Finding[];
  const changed = editable && (id !== item.id || note !== (item.note ?? ""));
  // rc.20: the draft's Confirm waits until a changed id or note is saved (or undone); a card that goes is no longer unsaved.
  useEffect(() => { onUnsaved(item.id, changed); }, [item.id, changed, onUnsaved]);
  useEffect(() => () => onUnsaved(item.id, false), [item.id, onUnsaved]);
  return (
    <div className="card panel">
      <div className="toolbar">
        <h3>{item.kind === "cluster" ? "Cluster" : "Standalone instance"} <span className="mono">{item.id}</span></h3>
        <span className="muted">NiFi <span className="mono">{item.version}</span> · {item.profile}{item.kind === "cluster" ? ` · ZooKeeper ${item.zookeeper ?? "—"} ${item.zookeeperRoot ?? ""}` : ""}</span>
        {editable && <button className="link danger" onClick={onRemove} disabled={busy}>Remove from draft</button>}
      </div>
      <table>
        <thead><tr><th>Host</th><th>Install directory</th><th>Conf directory</th>{item.kind === "cluster" && <th>Node address</th>}<th>User</th><th>Ports</th></tr></thead>
        <tbody>{members.map((m) => (
          <tr key={memberKey(m)}>
            <td className="mono">{m.host}</td><td className="mono">{m.installDir}</td><ConfCell m={m} />{item.kind === "cluster" && <td className="mono">{m.nodeAddress ?? "—"}</td>}
            <td className="mono">{m.serviceUser ?? "—"}</td>
            <td className="mono small">{Object.entries(m.ports).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join(" · ") || "—"}</td>
          </tr>
        ))}</tbody>
      </table>
      {findings.length ? <ul className="findings">{findings.map((f, i) => (
        <li key={i}>
          <span className={`badge ${SEVERITY[f.severity].tone}`}>{SEVERITY[f.severity].mark} {f.severity}</span> <span className="mono small">{f.code}</span> {f.message}
          {f.values && f.values.length > 0 && <ul className="small">{f.values.map((v) => <li key={`${v.host}:${v.installDir}`}><span className="mono">{v.host}:{v.installDir}</span> {v.value ?? <span className="muted">not set</span>}</li>)}</ul>}
        </li>
      ))}</ul> : <p className="ok">No findings</p>}
      {cert}
      {editable && <div className="row">
        <input value={id} onChange={(e) => setId(e.target.value.trim())} placeholder="Id" title="Lowercase letters, digits and dashes: the id it is registered under" style={{ flex: "0 1 220px" }} />
        <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional)" />
        <button onClick={() => onSave(id, note)} disabled={busy || !changed || !id}>Save</button>
      </div>}
      {!editable && item.note && <p className="muted">{item.note}</p>}
    </div>
  );
}
