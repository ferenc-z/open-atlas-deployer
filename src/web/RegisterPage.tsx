// Screen 3 (prototype Register-v3.html, owner-approved 2026-11-30; v2 2026-11-29 before it): register a business. The
// steps on the left, one assistant chat for the draft in a column of its own on the right (below the steps on a phone).
// The page makes a registration draft when it opens (business-registration.md 7.9) and reads it every 2 seconds, so what
// the assistant changes shows up.
//   1. Paste the NiFi links of the business's groups: "Read the links" adds them to the draft directly (no AI); refusals
//      show next to the step; the groups found are listed (and can be taken out again). Under them the person may describe
//      the business in their own words (register describe); the assistant reads it before the canvas.
//   2. How this business runs, top to bottom: the result (the assistant's story, else none; one path: the assistant's when
//      it wrote one, else the engine's), the claims to confirm (Yes, or No: the question goes into the chat; a claim the
//      assistant rewrote after a No waits for a Yes again), the hand-overs still to connect (a card per gap, answered on the
//      page; its error under it; "Ask the assistant" puts the question into the chat), what was checked outside the groups.
//      Every Analyze / No / Ask button only fills the one chat (owner 2026-11-30); the Deployer opens no OMA session.
//   3. Name and register: the person's click (the assistant never commits).
// Steps 2 and 3 are dimmed and inert until the step before is done (1: the draft has a group; 2: the preview has no gap
// and every claim of an analysis that is not out of date is confirmed); a done step's number turns into a check mark.
// Fixed text is English; the sentences about the groups come from the server and the AI.

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { biz } from "./biz-data.ts";
import { ApiError } from "./api.ts";
import { AssistantFrame, pageContext, type HostActions } from "./Assistant.tsx";
import { aiPath, analyzeSentence, canRegister, chainOf, claimsSettled, edgeText, gapChoices, groupProblems, handoffOf, isIncoming, parseLinks, previewStale, refusalOf, type GapAnswer } from "./biz-view.ts";
import type { CommitResult, Preview, PreviewGap, RegAnalysis, RegDraft, RegDraftHandoff } from "./biz-types.ts";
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

/** What the one chat is about now: the whole draft (analyze), a claim (its No) or a gap; the question put into its box. */
interface ChatFocus { about: string; label: string; question: string; seq: number; context: Record<string, string> }

export function RegisterPage({ workbenchUrl, environment, actions, canAsk }: { workbenchUrl: string; environment?: string; actions: HostActions; canAsk: boolean }) {
  const [draft, setDraft] = useState<RegDraft | undefined>();
  const [name, setName] = useState("");
  const typed = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [linkText, setLinkText] = useState("");
  const [linkError, setLinkError] = useState("");
  const [desc, setDesc] = useState<string | null>(null);
  const [descError, setDescError] = useState("");
  const [focus, setFocus] = useState<ChatFocus | null>(null);
  const [gapError, setGapError] = useState<{ gap: string; message: string } | null>(null);
  // The poll's own trouble (the draft expired, the server is away): kept apart so a good read does not wipe an action's error.
  const [pollError, setPollError] = useState("");
  const [refusal, setRefusal] = useState<ReturnType<typeof refusalOf> | undefined>();
  const [done, setDone] = useState<CommitResult | undefined>();
  const started = useRef(false);
  const lastSig = useRef("");
  const panel = useRef<HTMLElement>(null);
  const id = draft?.draft;

  const adopt = useCallback((d: RegDraft) => {
    setDraft((was) => (was && was.draft === d.draft && was.updatedAt === d.updatedAt && JSON.stringify(was.preview) === JSON.stringify(d.preview) ? was : d));
    // Step 3 starts with the draft's name, else the one the assistant suggests; what the person typed stays.
    const suggested = d.name ?? d.analysis?.name;
    if (!typed.current && suggested) setName(suggested);
  }, []);
  const begin = useCallback(async () => {
    setError("");
    try { const d = await biz.createDraft(); remember(d.draft); lastSig.current = ""; typed.current = false; setName(""); setDesc(null); setDraft(d); } catch (e) { setError(reasonOf(e)); }
  }, []);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const old = remembered();
    (old ? biz.draft(old).then((d) => (d.flow ? undefined : d), () => undefined) : Promise.resolve(undefined)).then((d) => { if (d) { setDraft(d); const n = d.name ?? d.analysis?.name; if (n) setName(n); } else void begin(); });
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
  const saved = draft?.description ?? "";
  const descText = desc ?? saved;
  const saveDesc = async () => { if (draft && (await change(() => biz.describe(draft.draft, descText), setDescError))) setDesc(null); };

  /** Puts a question into the one chat and shows it (below the steps on a phone). */
  const askChat = (f: Omit<ChatFocus, "seq">) => {
    setFocus((was) => ({ ...f, seq: (was?.seq ?? 0) + 1 }));
    if (window.matchMedia?.("(max-width: 760px)").matches) panel.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const preview = draft?.preview ?? undefined;
  const register = async () => {
    if (!draft || !preview || !canRegister(preview, name) || !claimsSettled(draft.analysis)) return;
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
    setDone(undefined); setRefusal(undefined); setDraft(undefined); setLinkText(""); setLinkError(""); setDesc(null); setDescError(""); setFocus(null); setGapError(null);
    if (old) await biz.discardDraft(old).catch(() => undefined);
    await begin();
  };

  const chain = useMemo(() => (preview ? chainOf(preview) : []), [preview]);
  const problems = preview ? groupProblems(preview) : [];
  const stale = draft ? previewStale(draft) : false;
  const step1 = (draft?.groups.length ?? 0) > 0;
  const analysis = draft?.analysis ?? null;
  const step2 = step1 && preview !== undefined && preview.gaps.length === 0 && claimsSettled(analysis);
  const services = [...new Set(draft?.groups.map((g) => g.service) ?? [])];
  const chat = canAsk && id && !done;
  const unscheduled = preview?.unscheduled ?? [];

  const gaps = preview && preview.gaps.length > 0 && (
    <div className="rg-sec">
      <div className="fl-row" style={{ gap: 10 }}><b>Still to connect</b><span className="fl-pill">{preview.gaps.length === 1 ? "1 hand-over" : `${preview.gaps.length} hand-overs`}</span></div>
      {preview.gaps.map((g, i) => (
        <div key={`${g.id}:${draft!.handoffs.length}:${draft!.groups.length}:${draft!.places.length}`} className={`rg-gapq${focus?.about === `gap:${g.id}` ? " asking" : ""}`}>
          <b style={{ fontSize: 13 }}>Gap {i + 1} of {preview.gaps.length}</b>
          <GapForm gap={g} preview={preview} busy={busy}
            onHandoff={(a) => { setGapError(null); const h = handoffOf(preview, g, a); if (!h) return setGapError({ gap: g.id, message: isIncoming(g.kind) ? "Choose where it comes from, which part sends it, and say it in your words." : "Say which part sends it, where it goes, and say it in your words." }); void change(() => biz.declareHandoff(draft!.draft, h), (m) => setGapError(m ? { gap: g.id, message: m } : null)); }}
            onPlace={(p) => { setGapError(null); void change(() => biz.placeWorker(draft!.draft, p), (m) => setGapError(m ? { gap: g.id, message: m } : null)); }}
            onAdd={() => { const link = g.neighbor?.link; if (link) void change(() => biz.addLinks(draft!.draft, [link])); }}
            error={gapError?.gap === g.id ? gapError.message : ""}
            onAsk={chat ? () => askChat({ about: `gap:${g.id}`, label: `Gap ${i + 1}`, question: `About ${g.id} (${g.text.slice(0, 120)}): `, context: { gap: g.id } }) : undefined} />
        </div>
      ))}
    </div>
  );

  return (
    <div className="fl ops ops-wide">
      <a href={businessesHref()}>← All businesses</a>
      <div className={`rg-layout${chat ? " with-chat" : ""}`}>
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
            {draft && step1 && !done && (
              <div className="rg-sec">
                <label htmlFor="rg-desc"><b>Describe the business</b> <span className="fl-muted">optional · the assistant reads this first</span></label>
                <textarea id="rg-desc" className="fl-input" rows={4} value={descText} maxLength={4000} onChange={(e) => { setDesc(e.target.value); setDescError(""); }} placeholder="What comes in, what each group does, how they hand over, when it counts as done" />
                <div className="fl-row" style={{ gap: 10 }}>
                  <button type="button" className="fl-btn small" disabled={busy || descText.trim() === saved.trim()} onClick={() => void saveDesc()}>Save</button>
                  <span className="fl-muted" role="status">{descText.trim() !== saved.trim() ? "Not saved" : saved ? "Saved with the draft" : ""}</span>
                  {descError && <span className="fl-error" role="alert">{descError}</span>}
                </div>
              </div>
            )}
          </section>

          <section className={`rg-step${step1 ? "" : " off"}`} aria-label="How this business runs" {...off(!step1)}>
            <div className="rg-step-head"><Num n={2} ok={step2} /><b>How this business runs</b></div>
            {error && <p className="fl-error" style={{ margin: 0 }}>{error}</p>}
            {step1 && !preview && <div className="bz-empty" style={{ textAlign: "center" }}>The groups are added. Reading how they connect…</div>}
            {chat && step1 && (
              <Understanding analysis={analysis} busy={busy} focus={focus}
                onAnalyze={() => askChat({ about: "analyze", label: "the whole draft", question: analyzeSentence(id!), context: {} })} />
            )}
            {unscheduled.length > 0 && (
              <div className="rg-notice" role="note">
                Schedule definitions are not read for <b>{unscheduled.map((u) => u.service).join(", ")}</b>{unscheduled.some((u) => u.reason === "failed")
                  ? " (reading them failed), so the path is not drawn: without them the manager/worker hand-overs cannot be seen, and the canvas links alone would give a wrong path. An admin fixes the service's e2e_trace source (a Studio graph); then preview again."
                  : ", so hand-overs made by the schedule table cannot be seen. An admin connects them (the service's e2e_trace source, a Studio graph). Until then, tell such a hand-over in your words."}
              </div>
            )}
            {problems.length > 0 && <div className="rg-problem"><b>Cannot use ({problems.length})</b>{problems.map((p) => <span key={p}>{p}</span>)}</div>}
            {preview && stale && <p className="fl-muted" style={{ margin: 0 }}>The groups changed after this picture was made; it is being read again.</p>}
            {preview && (analysis ? <AiPathLine preview={preview} analysis={analysis} handoffs={draft!.handoffs} /> : <PathLine preview={preview} chain={chain} />)}
            {chat && analysis && <Claims analysis={analysis} busy={busy} focus={focus} onConfirm={(claim) => void change(() => biz.confirmClaim(id!, claim))}
              onNo={(c) => askChat({ about: `claim:${c.id}`, label: "a claim", question: `About ${c.id} ("${c.sentence.slice(0, 120)}"): `, context: { claim: c.id } })} />}
            {gaps}
            {!canAsk && preview && preview.gaps.length > 0 && <p className="fl-muted" style={{ margin: 0 }}>The assistant is there when you sign in through Workbench. You can answer the gaps here without it.</p>}
            {preview && (
              <div className="rg-outside">
                <b>Checked one step outside your groups</b>
                {(preview.notes ?? []).map((n, i) => <span key={i}>{n}</span>)}
                {!preview.gaps.some((g) => g.kind === "exit-unregistered" || g.kind === "entry-unregistered") && <span>No exit leads to a group that is not registered.</span>}
                <span className="fl-muted" style={{ fontSize: 12 }}>Hover an arrow for the connection. Gray = seen on the canvas or in the schedule definitions · blue = S2S · green = a shared module · purple dashed = a handoff you described</span>
              </div>
            )}
          </section>

          <section className={`rg-step${step2 || done ? "" : " off"}`} aria-label="Name and register" {...off(!step2 && !done)}>
            <div className="rg-step-head"><Num n={3} ok={!!done} /><b>Name and register</b></div>
            {!done && (
              <>
                <div className="fl-row">
                  <label htmlFor="rg-name">Name</label>
                  <input id="rg-name" className="fl-input" style={{ flex: "1 1 200px" }} value={name} onChange={(e) => { typed.current = true; setName(e.target.value); }} />
                  <button type="button" className="fl-btn primary" disabled={busy || stale || !canRegister(preview, name) || !claimsSettled(analysis)} onClick={() => void register()}>Register</button>
                </div>
                <span className="fl-muted">{!preview ? "Register is available once the groups are connected." : preview.gaps.length > 0 ? `Settle the ${preview.gaps.length === 1 ? "gap" : "gaps"} first.` : !claimsSettled(analysis) ? `Answer the assistant's ${analysis!.open === 1 ? "claim" : `${analysis!.open} claims`} in step 2 first.` : problems.length > 0 ? "Fix the groups that cannot be used first." : !name.trim() ? "Give it a name." : "You can add or remove groups later, from the business page or by telling the assistant."}</span>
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

        {chat && (
          <aside ref={panel} className="rg-chat-panel" aria-label="Deploy Assistant">
            <div className="rg-chat-head">
              <div className="fl-row" style={{ justifyContent: "space-between", gap: 8 }}><b>Deploy Assistant</b><span className="fl-muted" style={{ fontSize: 12 }}>one chat for this draft</span></div>
              <span className="rg-ctx">About: <b>{focus?.label ?? "the whole draft"}</b></span>
              {focus ? <SendHint sentence={focus.question} /> : <span className="fl-muted" style={{ fontSize: 12 }}>Analyze, No and Ask put their question into the box below; you press send.</span>}
            </div>
            <AssistantFrame workbenchUrl={workbenchUrl} {...(environment ? { environment } : {})} conversation={`register.${id}`} {...(focus ? { ask: focus.question, askSeq: focus.seq } : {})} context={pageContext(environment, "register", { draft: id!, ...(focus?.context ?? {}) })} actions={actions} />
          </aside>
        )}
      </div>
    </div>
  );
}

/** Step 2's head with the assistant (7.9, owner 2026-11-29/30): analyze (the question goes into the one chat), whether the
 *  analysis is out of date, and its story. */
function Understanding({ analysis, busy, focus, onAnalyze }: { analysis: RegAnalysis | null; busy: boolean; focus: ChatFocus | null; onAnalyze: () => void }) {
  const waiting = focus?.about === "analyze";
  const startButton = (label: string) => <button type="button" className={`fl-btn${analysis ? " small" : " primary"}`} disabled={busy} onClick={onAnalyze}>{label}</button>;
  return (
    <div className="rg-ai">
      {!analysis && (
        <>
          <p style={{ margin: 0 }}>The assistant reads your description and the groups, checks the hand-overs it is not sure of, and writes down how the business runs. You only confirm.</p>
          <div className="fl-row" style={{ gap: 10 }}>
            {startButton("Let the assistant analyze")}
            {waiting && <span className="fl-muted" role="status">Press send in the chat on the right. The analysis shows here when the assistant writes it.</span>}
          </div>
        </>
      )}
      {analysis && (
        <>
          <div className="fl-row" style={{ gap: 10 }}>
            {analysis.stale
              ? <span className="rg-stale" role="status">Out of date: the groups, hand-overs or description changed after the assistant wrote this. Analyze again.</span>
              : <span className="fl-muted" role="status">Written by the assistant{analysis.at ? ` · ${new Date(analysis.at).toLocaleString()}` : ""}</span>}
            {startButton("Analyze again")}
          </div>
          <p className="rg-story">{analysis.story}</p>
        </>
      )}
    </div>
  );
}

/** The assistant's claims: each answered Yes (confirm) or No (the question goes into the chat). A claim it rewrote after a
 *  No waits for a Yes again (owner 2026-11-30). */
function Claims({ analysis, busy, focus, onConfirm, onNo }: { analysis: RegAnalysis; busy: boolean; focus: ChatFocus | null; onConfirm: (claim: string) => void; onNo: (c: RegAnalysis["claims"][number]) => void }) {
  if (analysis.claims.length === 0) return <span className="fl-muted">The assistant checked every hand-over and has nothing to ask.</span>;
  return (
    <div className="rg-claims">
      <div className="fl-row" style={{ gap: 10 }}><b>Is this right?</b>{!analysis.stale && <span className={`fl-pill${analysis.open ? "" : " ok"}`}>{analysis.open ? `${analysis.open} to confirm` : "all confirmed"}</span>}</div>
      {analysis.claims.map((c) => (
        <div key={c.id} className={`rg-claim ${c.state}${focus?.about === `claim:${c.id}` ? " asking" : ""}`}>
          <span>{c.sentence}</span>
          <span className="fl-muted">Why: {c.why}</span>
          {c.state === "confirmed" && <span className="fl-muted">✓ You confirmed this.</span>}
          {c.state === "corrected" && <span className="rg-stale">Rewritten after your answer. Confirm it again.</span>}
          {c.state !== "confirmed" && focus?.about === `claim:${c.id}` && <span className="fl-muted">Tell the assistant what happens instead, in the chat on the right; it re-checks and rewrites this.</span>}
          {c.state !== "confirmed" && !analysis.stale && (
            <div className="fl-row" style={{ gap: 8 }}>
              <button type="button" className="fl-btn small primary" disabled={busy} onClick={() => onConfirm(c.id)}>Yes</button>
              <button type="button" className="fl-btn small" onClick={() => onNo(c)}>No</button>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

/** The assistant's simple path (aiPath): where the data enters, the groups, where it leaves; "→?" where it is not sure. */
function AiPathLine({ preview, analysis, handoffs }: { preview: Preview; analysis: RegAnalysis; handoffs: RegDraftHandoff[] }) {
  const stops = aiPath(preview, analysis, handoffs);
  if (stops.length === 0) return null;
  return (
    <div className="rg-path" role="list" aria-label="Business path">
      {stops.map((s, i) => (
        <Fragment key={s.key}>
          {i > 0 && <span className={`rg-arrow${s.unsure ? " unsure" : ""}`} aria-label={s.unsure ? "Not sure: see below" : "then"}>{s.unsure ? "→?" : "→"}</span>}
          <span role="listitem" className="rg-stop">{s.boxes.map((b) => <span key={b.label} className={`rg-box${b.outside ? " out" : ""}${b.shared ? " shared" : ""}`} title={b.title}>{b.label}</span>)}</span>
        </Fragment>
      ))}
    </div>
  );
}

/** The question in the chat box, with a copy button and the text selectable when copying is not allowed. */
function SendHint({ sentence }: { sentence: string }) {
  const [copied, setCopied] = useState<boolean | undefined>();
  return (
    <div className="fl-row" style={{ gap: 8 }}>
      <span className="fl-muted" style={{ fontSize: 12 }}>It is in the chat box: finish it and press send. If the box is empty, copy it:</span>
      <input readOnly className="fl-input rg-send" value={sentence} onFocus={(e) => e.currentTarget.select()} aria-label="Sentence to send" />
      <button type="button" className="fl-btn small" onClick={() => void copyText(sentence).then(setCopied)}>Copy</button>
      {copied === true && <span className="fl-muted" role="status">Copied. Paste it into the chat (Ctrl+V) and send.</span>}
      {copied === false && <span className="fl-muted" role="status">Copying is not allowed here: select the sentence and press Ctrl+C.</span>}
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
function GapForm({ gap, preview, busy, onHandoff, onPlace, onAdd, error, onAsk }: { gap: PreviewGap; preview: Preview; busy: boolean; onHandoff: (a: GapAnswer) => void; onPlace: (p: { schedule: string; worker: string; quote: string; group?: { service: string; group: string }; outside?: boolean }) => void; onAdd: () => void; error: string; onAsk?: (() => void) | undefined }) {
  const errorLine = error ? <p className="fl-error" role="alert" style={{ margin: 0 }}>{error}</p> : null;
  const askButton = onAsk ? <button type="button" className="fl-btn small" onClick={onAsk}>Ask the assistant</button> : null;
  const incoming = isIncoming(gap.kind);
  const sources = preview.segments.filter((s) => s.id !== gap.segment);
  const [a, setA] = useState<GapAnswer>({ from: sources[0]?.id ?? "", component: !incoming && gap.candidates?.length === 1 ? gap.candidates[0]!.component : "", quote: "", system: "", dir: "in" });
  const choices = gapChoices(preview, gap, a);
  // The form can outlive the picture it started from (gap ids are positions): a processor that is not offered now does not count,
  // and a part that leaves from one processor only has it chosen.
  const offered = choices.length === 0 || choices.some((c) => c.component === a.component);
  const answer: GapAnswer = offered ? a : { ...a, component: !incoming && choices.length === 1 ? choices[0]!.component : "" };
  const [where, setWhere] = useState("");
  // A different group or direction offers other processors: the chosen one no longer applies.
  const set = (patch: Partial<GapAnswer>) => setA({ ...a, ...patch, ...(incoming && (patch.from !== undefined || patch.dir !== undefined) ? { component: "" } : {}) });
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
        {errorLine}
        <div className="fl-row" style={{ gap: 10 }}><button type="button" className="fl-btn small primary" disabled={busy || !where || !a.quote.trim()} onClick={submit}>Place it</button>{askButton}</div>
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
        {choices.length > 0
          ? <select id={`${id}-comp`} className="fl-input" value={answer.component} onChange={(e) => set({ component: e.target.value })}><option value="">Choose a processor</option>{choices.map((c) => <option key={c.component} value={c.component}>{c.name}</option>)}</select>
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
      {errorLine}
      <div className="fl-row" style={{ gap: 10 }}>
        <button type="button" className="fl-btn small primary" disabled={busy} onClick={() => onHandoff(answer)}>Connect</button>
        {askButton}
        {gap.kind !== "disconnected" && gap.neighbor?.link && gap.neighbor.group && <button type="button" className="fl-btn small" disabled={busy} onClick={onAdd}>Register {gap.neighbor.group.name} too</button>}
      </div>
    </div>
  );
}
