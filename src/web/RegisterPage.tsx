// Screen 3 (prototype Register-v2.html, owner-approved 2026-11-29; replaces the left-chat / right-graph layout of
// Register.dc.html): register a business, in one column and three steps from top to bottom. The page makes a registration
// draft when it opens (business-registration.md 7.9) and reads it every 2 seconds, so what the assistant changes shows up.
//   1. Paste the NiFi links of the business's groups: "Read the links" adds them to the draft directly (no AI); refusals
//      show next to the step; the groups found are listed (and can be taken out again).
//   2. Business path: the chain drawn from the draft's preview, gaps as dashed boxes; below it each gap as a question card
//      that works on the draft directly (handoff / place-worker / add the neighbour). Under each gap an optional "Ask the
//      assistant about this gap" opens the embedded Deploy Assistant (same chat as the Ask AI drawer; its page context
//      carries the draft id and the gap id). Without the assistant the button is not there: everything is possible without AI.
//   3. Name and register: the person's click (the assistant never commits).
// Steps 2 and 3 are dimmed and inert until the step before is done (1: the draft has a group; 2: the preview has no gap);
// a done step's number turns into a check mark.
// Fixed text is English; the sentences about the groups come from the server and the AI.

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { biz } from "./biz-data.ts";
import { ApiError } from "./api.ts";
import { AssistantFrame, pageContext, type HostActions } from "./Assistant.tsx";
import { AiMissing } from "./Setup.tsx";
import { canRegister, chainOf, edgeText, groupProblems, handoffOf, isIncoming, parseLinks, previewStale, refusalOf, type GapAnswer } from "./biz-view.ts";
import type { CommitResult, Preview, PreviewGap, RegDraft } from "./biz-types.ts";
import { copyText } from "./clipboard.ts";
import { businessesHref, flowHref } from "./flow-routes.ts";
import "./ops.css";

const STORE_KEY = "deployer.register.draft";
const reasonOf = (e: unknown): string => {
  const x = e as ApiError;
  return x.details?.length ? `${x.message} ${x.details.join(" ")}` : x.message;
};
const remembered = (): string | null => { try { return sessionStorage.getItem(STORE_KEY); } catch { return null; } };
const remember = (id: string | null) => { try { if (id) sessionStorage.setItem(STORE_KEY, id); else sessionStorage.removeItem(STORE_KEY); } catch { /* a convenience only */ } };

/** Who the page re-reads the picture for: the groups, the told hand-overs and the placed workers a preview was not made from. */
const sigOf = (d: RegDraft) => [d.groups.map((g) => g.group.id).sort().join(","), d.handoffs.map((h) => h.id).sort().join(","), d.places.map((p) => `${p.schedule}/${p.worker}`).sort().join(",")].join("|");

const off = (is: boolean) => (is ? ({ inert: "", "aria-disabled": true } as object) : {});
const Num = ({ n, ok }: { n: number; ok: boolean }) => <span className={`rg-n${ok ? " ok" : ""}`} aria-label={ok ? `Step ${n} done` : `Step ${n}`}>{ok ? "✓" : n}</span>;

export function RegisterPage({ workbenchUrl, environment, actions, canAsk }: { workbenchUrl: string; environment?: string; actions: HostActions; canAsk: boolean }) {
  const [draft, setDraft] = useState<RegDraft | undefined>();
  const [name, setName] = useState("");
  const typed = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [linkText, setLinkText] = useState("");
  const [linkError, setLinkError] = useState("");
  const [askGap, setAskGap] = useState<string | null>(null);
  // The poll's own trouble (the draft expired, the server is away): kept apart so a good read does not wipe an action's error.
  const [pollError, setPollError] = useState("");
  const [refusal, setRefusal] = useState<ReturnType<typeof refusalOf> | undefined>();
  const [done, setDone] = useState<CommitResult | undefined>();
  const started = useRef(false);
  const lastSig = useRef("");
  const id = draft?.draft;

  const adopt = useCallback((d: RegDraft) => {
    setDraft((was) => (was && was.draft === d.draft && was.updatedAt === d.updatedAt && JSON.stringify(was.preview) === JSON.stringify(d.preview) ? was : d));
    if (!typed.current && d.name) setName(d.name);
  }, []);
  const begin = useCallback(async () => {
    setError("");
    try { const d = await biz.createDraft(); remember(d.draft); lastSig.current = ""; typed.current = false; setName(""); setDraft(d); } catch (e) { setError(reasonOf(e)); }
  }, []);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const old = remembered();
    (old ? biz.draft(old).then((d) => (d.flow ? undefined : d), () => undefined) : Promise.resolve(undefined)).then((d) => { if (d) { setDraft(d); if (d.name) setName(d.name); } else void begin(); });
  }, [begin]);

  // The page follows the draft: every 2 seconds, and at once after something the page itself did.
  const refresh = useCallback(async () => {
    if (!id) return;
    try { adopt(await biz.draft(id)); setPollError(""); } catch (e) { setPollError(e instanceof ApiError && e.status === 404 ? "This draft is gone (drafts are kept for a day). Start over." : reasonOf(e)); }
  }, [id, adopt]);
  useEffect(() => {
    if (!id || done) return;
    const t = setInterval(() => void refresh(), 2000);
    return () => clearInterval(t);
  }, [id, done, refresh]);
  // The picture is made from the groups and hand-overs the draft has now: when the assistant changed them and has not read
  // them again, the page asks for a read itself (once per change), so the path never shows an older chain.
  useEffect(() => {
    if (!draft || done || busy || draft.groups.length === 0) return;
    const sig = sigOf(draft);
    if (sig === lastSig.current) return;
    const first = lastSig.current === "";
    lastSig.current = sig;
    if (first && draft.preview && !previewStale(draft)) return;
    setError("");
    void biz.preview(draft.draft).then(refresh, (e) => setError(reasonOf(e)));
  }, [draft, done, busy, refresh]);

  /** One change to the draft; the page then reads how it connects (the effect above) and the path follows. */
  const change = async (work: () => Promise<unknown>, fail: (m: string) => void = setError): Promise<boolean> => {
    setBusy(true); fail("");
    try { await work(); await refresh(); return true; } catch (e) { fail(reasonOf(e)); return false; } finally { setBusy(false); }
  };
  const readLinks = async () => {
    if (!draft) return;
    if (!linkText.trim()) return setLinkError("Paste at least one link first.");
    const fresh = parseLinks(linkText, draft.groups.flatMap((g) => (g.link ? [g.link] : [])));
    if (fresh.length === 0) return setLinkError("Those links are already in.");
    if (await change(() => biz.addLinks(draft.draft, fresh), setLinkError)) setLinkText("");
  };

  const preview = draft?.preview ?? undefined;
  const register = async () => {
    if (!draft || !preview || !canRegister(preview, name)) return;
    setBusy(true); setError(""); setRefusal(undefined);
    try {
      const r = await biz.commit(draft.draft, name.trim());
      remember(null);
      setDone(r);
    } catch (e) {
      const x = e as ApiError;
      setRefusal(refusalOf({ ...(x.code ? { code: x.code } : {}), message: reasonOf(e), body: x.body }));
      void refresh();
    } finally { setBusy(false); }
  };
  const startOver = async () => {
    const old = draft?.draft;
    setDone(undefined); setRefusal(undefined); setDraft(undefined); setLinkText(""); setLinkError(""); setAskGap(null);
    if (old) await biz.discardDraft(old).catch(() => undefined);
    await begin();
  };

  const chain = useMemo(() => (preview ? chainOf(preview) : []), [preview]);
  const problems = preview ? groupProblems(preview) : [];
  const stale = draft ? previewStale(draft) : false;
  const step1 = (draft?.groups.length ?? 0) > 0;
  const step2 = step1 && preview !== undefined && preview.gaps.length === 0;
  const services = [...new Set(draft?.groups.map((g) => g.service) ?? [])];
  return (
    <div className="fl ops ops-wide">
      <a href={businessesHref()}>← All businesses</a>
      <div className="rg-page">
        <div style={{ display: "flex", alignItems: "baseline", gap: 12, flexWrap: "wrap" }}>
          <h1 style={{ fontSize: 28, margin: 0 }}>Register a business</h1>
          <span className="fl-muted">Registering starts the monitoring; nobody has to approve it.</span>
          <button type="button" className="fl-linkbtn" style={{ marginLeft: "auto" }} onClick={() => void startOver()}>Start over</button>
        </div>
        {/* Registering deletes the draft: a read that was on its way then answers 404, which is no error any more. */}
        {pollError && !done && <p className="fl-error" style={{ margin: 0 }}>{pollError}</p>}
        {!draft && !error && <div className="bz-empty" style={{ textAlign: "center" }}>Opening a draft…</div>}

        <section className="rg-step" aria-label="Paste the links">
          <div className="rg-step-head"><Num n={1} ok={step1} /><b>Paste the NiFi links of the business's groups</b></div>
          <label htmlFor="rg-links" className="fl-muted">One link per line; they can be on different machines. If Deployer cannot place an address, add <code>service=&lt;service id&gt;</code> after that link.</label>
          <textarea id="rg-links" className="fl-input rg-links" rows={3} value={linkText} disabled={busy || !!done} onChange={(e) => { setLinkText(e.target.value); setLinkError(""); }} placeholder={"https://nifi-a1.corp:8443/nifi/#/process-groups/…\nhttps://nifi-b2.corp:8443/nifi/?processGroupId=…"} />
          <div className="fl-row" style={{ gap: 10 }}>
            <button type="button" className="fl-btn primary" disabled={busy || !draft || !!done} onClick={() => void readLinks()}>{busy ? "Reading…" : "Read the links"}</button>
            {linkError && <span className="fl-error" role="alert">{linkError}</span>}
          </div>
          {draft && step1 && (
            <div>
              <p className="fl-muted" style={{ margin: "0 0 4px" }}>Found on <b>{services.join(", ")}</b></p>
              {draft.groups.map((g) => (
                <div key={`${g.service}:${g.group.id}`} className="rg-grow">
                  <span>{g.group.name} <span className="fl-muted">{g.group.id.slice(0, 8)} · {g.service}</span></span>
                  {!done && <button type="button" className="fl-linkbtn" disabled={busy} onClick={() => void change(() => biz.removeGroups(draft.draft, [{ service: g.service, group: g.group.id }]), setLinkError)}>Remove</button>}
                </div>
              ))}
            </div>
          )}
        </section>

        <section className={`rg-step${step1 ? "" : " off"}`} aria-label="Business path" {...off(!step1)}>
          <div className="rg-step-head"><Num n={2} ok={step2} /><b>Business path</b></div>
          <p className="fl-muted" style={{ margin: 0 }}>Where the data enters, which group hands it to which, and where it leaves. Gaps are hand-overs the page cannot see; answer each one.</p>
          {step1 && <AiMissing use="assistant" what="The Deploy Assistant" />}
          {error && <p className="fl-error" style={{ margin: 0 }}>{error}</p>}
          {step1 && !preview && <div className="bz-empty" style={{ textAlign: "center" }}>The groups are added. Reading how they connect…</div>}
          {preview && (
            <>
              {stale && <p className="fl-muted" style={{ margin: 0 }}>The groups changed after this picture was made; it is being read again.</p>}
              {problems.length > 0 && <div className="rg-problem"><b>Cannot use ({problems.length})</b>{problems.map((p) => <span key={p}>{p}</span>)}</div>}
              <PathLine preview={preview} chain={chain} />
              {preview.gaps.map((g, i) => (
                <div key={`${g.id}:${draft!.handoffs.length}:${draft!.groups.length}:${draft!.places.length}`} className="rg-gapq">
                  <b style={{ fontSize: 13 }}>Gap {i + 1} of {preview.gaps.length}</b>
                  <GapForm gap={g} preview={preview} busy={busy}
                    onHandoff={(a) => { const h = handoffOf(preview, g, a); if (!h) return setError(isIncoming(g.kind) ? "Choose where it comes from, which part sends it, and say it in your words." : "Say which part sends it, where it goes, and say it in your words."); void change(() => biz.declareHandoff(draft!.draft, h)); }}
                    onPlace={(p) => void change(() => biz.placeWorker(draft!.draft, p))}
                    onAdd={() => { const link = g.neighbor?.link; if (link) void change(() => biz.addLinks(draft!.draft, [link])); }} />
                  {canAsk && id && (
                    <div className="fl-row">
                      <button type="button" className="fl-btn small" onClick={() => setAskGap(askGap === g.id ? null : g.id)}>{askGap === g.id ? "Hide the assistant" : "Ask the assistant about this gap"}</button>
                    </div>
                  )}
                  {canAsk && id && askGap === g.id && (
                    <div className="rg-frame">
                      <AssistantFrame workbenchUrl={workbenchUrl} {...(environment ? { environment } : {})} context={pageContext(environment, "register", { draft: id, gap: g.id })} actions={actions} />
                    </div>
                  )}
                </div>
              ))}
              {!canAsk && preview.gaps.length > 0 && <p className="fl-muted" style={{ margin: 0 }}>The assistant is there when you sign in through Workbench. You can answer the gaps here without it.</p>}
              <div className="rg-outside">
                <b>Checked one step outside your groups</b>
                {(preview.notes ?? []).map((n, i) => <span key={i}>{n}</span>)}
                {!preview.gaps.some((g) => g.kind === "exit-unregistered" || g.kind === "entry-unregistered") && <span>No exit leads to a group that is not registered.</span>}
              </div>
              <span className="fl-muted" style={{ fontSize: 12 }}>Hover an arrow for the connection. Gray = seen on the canvas or in the schedule definitions · blue = S2S · green = a shared module · purple dashed = a handoff you described</span>
            </>
          )}
        </section>

        <section className={`rg-step${step2 || done ? "" : " off"}`} aria-label="Name and register" {...off(!step2 && !done)}>
          <div className="rg-step-head"><Num n={3} ok={!!done} /><b>Name and register</b></div>
          {!done && (
            <>
              <div className="fl-row">
                <label htmlFor="rg-name">Name</label>
                <input id="rg-name" className="fl-input" style={{ flex: "1 1 200px" }} value={name} onChange={(e) => { typed.current = true; setName(e.target.value); }} />
                <button type="button" className="fl-btn primary" disabled={busy || stale || !canRegister(preview, name)} onClick={() => void register()}>Register</button>
              </div>
              <span className="fl-muted">{!preview ? "Register is available once the groups are connected." : preview.gaps.length > 0 ? `Settle the ${preview.gaps.length === 1 ? "gap" : "gaps"} first.` : problems.length > 0 ? "Fix the groups that cannot be used first." : !name.trim() ? "Give it a name." : "You can add or remove groups later, from the business page or by telling the assistant."}</span>
              {refusal && <Refusal r={refusal} />}
            </>
          )}
          {done && (
            <div className="rg-done">
              <b>Registered.</b>
              <span>{done.name} is being watched now, on {[...new Set(done.preview.segments.map((s) => s.service))].join(" and ") || "its services"}.</span>
              <a href={flowHref(done.flow)} style={{ fontWeight: 600 }}>Open the business →</a>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

/** The chain on one line (it wraps): where the data enters, the groups layer by layer, where it leaves. A gap is a dashed box after the group it belongs to. */
function PathLine({ preview, chain }: { preview: Preview; chain: ReturnType<typeof chainOf> }) {
  const items: { key: string; node: ReactNode; title?: string }[] = [];
  if (preview.entries.length) items.push({ key: "in", node: <span className="rg-box">{preview.entries.map((e) => e.label).join("、")}</span> });
  chain.forEach((layer, i) => {
    const title = layer.arriving.map(({ edge, from, to }) => `${from.group.name} → ${to.group.name} · ${edgeText(edge)}`).join("\n");
    items.push({
      key: `l${i}`, title, node: <>{layer.segments.map((s, n) => (
        <Fragment key={s.id}>{n > 0 && " + "}<span className={`rg-box${s.role === "shared" ? " shared" : ""}${preview.gaps.some((g) => g.segment === s.id) ? " stuck" : ""}`} title={`${s.service}${s.steps?.length ? ` · ${s.steps.join(" → ")}` : ""}`}>{s.group.name}</span></Fragment>
      ))}</>,
    });
    preview.gaps.forEach((g, gi) => { if (layer.segments.some((s) => s.id === g.segment)) items.push({ key: `g${g.id}`, title: g.text, node: <span className="rg-box gap">? Gap {gi + 1}</span> }); });
  });
  if (preview.exits.length) items.push({ key: "out", node: <span className="rg-box">{preview.exits.map((e) => e.label).join("、")}</span> });
  if (chain.length === 0) return <p className="fl-muted" style={{ margin: 0 }}>None of the links gave a usable group yet.</p>;
  return (
    <div className="rg-path" role="list" aria-label="Business path">
      {items.map((it, i) => (
        <Fragment key={it.key}>
          {i > 0 && <span className="fl-muted" title={it.title}>→</span>}
          <span role="listitem" title={it.title}>{it.node}</span>
        </Fragment>
      ))}
    </div>
  );
}

/** A refused Register: why, in the server's words, and a button that copies one sentence to paste to the assistant (its box cannot be pre-filled). */
export function Refusal({ r }: { r: { message: string; lines: string[]; tell: string } }) {
  const [copied, setCopied] = useState<boolean | undefined>();
  const manual = useRef<HTMLInputElement>(null);
  useEffect(() => { if (copied === false) manual.current?.select(); }, [copied]);
  return (
    <div className="rg-problem" role="alert">
      <b>Not registered</b>
      <span>{r.message}</span>
      {r.lines.length > 0 && <ul style={{ margin: 0, paddingLeft: 18 }}>{r.lines.map((l, i) => <li key={i}>{l}</li>)}</ul>}
      <div className="fl-row" style={{ gap: 10 }}>
        <button type="button" className="fl-btn small" title="Copies one sentence: paste it into the assistant's box" onClick={() => void copyText(r.tell).then(setCopied)}>Tell the AI</button>
        {copied && <span className="fl-muted" role="status">Copied. Paste it into the assistant's box (Ctrl+V).</span>}
      </div>
      {copied === false && <div role="alert"><span className="fl-muted">This browser did not allow copying. The sentence is selected below: press Ctrl+C, then paste it into the assistant's box.</span><input ref={manual} readOnly className="fl-input" value={r.tell} onFocus={(e) => e.currentTarget.select()} aria-label="Sentence to copy" /></div>}
    </div>
  );
}

/** One question, in the person's words. A gap about where data goes in or out: where it comes from (or goes), then Connect;
 *  a worker nobody placed: which group it runs in. For a group that leads to an unregistered neighbour there is also "register that group". */
function GapForm({ gap, preview, busy, onHandoff, onPlace, onAdd }: { gap: PreviewGap; preview: Preview; busy: boolean; onHandoff: (a: GapAnswer) => void; onPlace: (p: { schedule: string; worker: string; quote: string; group?: { service: string; group: string }; outside?: boolean }) => void; onAdd: () => void }) {
  const incoming = isIncoming(gap.kind);
  const sources = preview.segments.filter((s) => s.id !== gap.segment);
  const [a, setA] = useState<GapAnswer>({ from: sources[0]?.id ?? "", component: gap.candidates?.length === 1 ? gap.candidates[0]!.component : "", quote: "", system: "", dir: "in" });
  const [where, setWhere] = useState("");
  const set = (patch: Partial<GapAnswer>) => setA({ ...a, ...patch });
  const id = `gap-${gap.id}`;
  const mine = preview.segments.find((s) => s.id === gap.segment);
  const head = <><b>{mine ? `${mine.service} · ${mine.group.name}` : "A group"}</b><span>{gap.text}</span></>;
  if (gap.kind === "group-missing") return <div className="rg-ask">{head}</div>;
  if (gap.kind === "worker-unplaced" && gap.worker) {
    const w = gap.worker;
    const options = preview.groups.map((g) => ({ key: `${g.service}\0${g.group.id}`, service: g.service, group: g.group.id, label: `${g.service} · ${g.group.name}` }));
    const submit = () => {
      if (!a.quote.trim() || !where) return;
      const base = { schedule: w.schedule, worker: w.name, quote: a.quote.trim() };
      if (where === "outside") onPlace({ ...base, outside: true });
      else { const o = options.find((x) => x.key === where); if (o) onPlace({ ...base, group: { service: o.service, group: o.group } }); }
    };
    return (
      <div className="rg-ask">
        {head}
        <div className="fl-row">
          <label htmlFor={`${id}-where`}>{w.name} runs in</label>
          <select id={`${id}-where`} className="fl-input" value={where} onChange={(e) => setWhere(e.target.value)}>
            <option value="">Choose a group</option>
            {options.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
            <option value="outside">Not in NiFi</option>
          </select>
        </div>
        <label htmlFor={`${id}-q`} className="fl-muted">In your words</label>
        <textarea id={`${id}-q`} className="fl-input" rows={2} value={a.quote} onChange={(e) => set({ quote: e.target.value })} />
        <div className="fl-row"><button type="button" className="fl-btn small primary" disabled={busy || !where || !a.quote.trim()} onClick={submit}>Place it</button></div>
      </div>
    );
  }
  return (
    <div className="rg-ask">
      {head}
      {gap.kind === "disconnected" && (
        <div className="fl-row">
          <label htmlFor={`${id}-dir`}>This part</label>
          <select id={`${id}-dir`} className="fl-input" value={a.dir} onChange={(e) => set({ dir: e.target.value as "in" | "out" })}>
            <option value="in">receives data from the other group</option>
            <option value="out">sends data to the other group</option>
          </select>
        </div>
      )}
      {incoming && sources.length > 0 && (
        <div className="fl-row">
          <label htmlFor={`${id}-from`}>{a.dir === "out" ? "Its data goes to" : "Its data comes from"}</label>
          <select id={`${id}-from`} className="fl-input" value={a.from} onChange={(e) => set({ from: e.target.value })}>
            {sources.map((s) => <option key={s.id} value={s.id}>{s.service} · {s.group.name}</option>)}
          </select>
        </div>
      )}
      <div className="fl-row">
        <label htmlFor={`${id}-comp`}>{incoming && a.dir !== "out" ? "Sent by" : "Leaves from"}</label>
        {gap.candidates && gap.candidates.length > 0
          ? <select id={`${id}-comp`} className="fl-input" value={a.component} onChange={(e) => set({ component: e.target.value })}><option value="">Choose a processor</option>{gap.candidates.map((c) => <option key={c.component} value={c.component}>{c.name}</option>)}</select>
          : <input id={`${id}-comp`} className="fl-input" value={a.component} placeholder="Processor name or id" onChange={(e) => set({ component: e.target.value })} />}
      </div>
      {!incoming && (
        <div className="fl-row">
          <label htmlFor={`${id}-sys`}>It goes to (outside NiFi)</label>
          <input id={`${id}-sys`} className="fl-input" value={a.system} placeholder="e.g. the customer's SFTP" onChange={(e) => set({ system: e.target.value })} />
        </div>
      )}
      <label htmlFor={`${id}-q`} className="fl-muted">In your words</label>
      <textarea id={`${id}-q`} className="fl-input" rows={2} value={a.quote} placeholder="比如：Customs_Save 调 Java service 入库后，PDF 写到共享目录 /data/customs/out" onChange={(e) => set({ quote: e.target.value })} />
      <div className="fl-row" style={{ gap: 10 }}>
        <button type="button" className="fl-btn small primary" disabled={busy} onClick={() => onHandoff(a)}>Connect</button>
        {gap.kind !== "disconnected" && gap.neighbor?.link && gap.neighbor.group && <button type="button" className="fl-btn small" disabled={busy} onClick={onAdd}>Register {gap.neighbor.group.name} too</button>}
      </div>
    </div>
  );
}
