// 2026-12-02 (owner): rolling out a certificate is one step. The Certificates page asks once, in this dialog, and the
// rest runs from here with the usual endpoints: the hosts' files are adopted when they differ from what is kept (if the
// person says so), the certificate draft (the open one, or a new one) is saved as a revision, its apply is planned and
// started. A plan that would stop the whole cluster is not started from here: it opens on the page to be confirmed there.
// The draft, the revision and the change stay as before, on Drafts, Revisions and Changes. Prototype: KB
// designs/open-atlas-deployer-service-ops/prototype/Certs-rollout.dc.html.
import { useEffect, useRef, useState } from "react";
import * as api from "./api.ts";
import type { ServiceStatus } from "./api.ts";
import type { ChangeDesk } from "./ServiceChanges.tsx";
import { memberName } from "./ServiceChanges.tsx";

export type RolloutTarget = { cert: string; name: string; version: number; notAfter?: string; checks?: api.CertCheckItem[]; draft?: string };

type Drifted = { member: string; files: string[]; missing: string[] };

export const certDraftNote = (name: string, version: number) => `Certificate ${name} v${version}`;

export function CertRollout({ s, target, desk, onClose, onDone }: { s: ServiceStatus; target: RolloutTarget; desk: ChangeDesk; onClose: () => void; onDone: (text: string) => void }) {
  const cluster = s.kind === "cluster";
  const [drifted, setDrifted] = useState<Drifted[] | undefined>();
  const [fromHosts, setFromHosts] = useState(false);
  const [step, setStep] = useState("");
  const [error, setError] = useState("");
  // The revision this dialog saved: a retry (the plan or the start failed) goes on from it instead of a new draft.
  const savedRev = useRef<number | undefined>(undefined);
  useEffect(() => {
    api.serviceDrift(s.id).then((d) => setDrifted(d.members
      .map((m) => ({ member: m.member, files: m.files.filter((f) => f.state === "changed").map((f) => f.name), missing: m.files.filter((f) => f.state === "missing").map((f) => f.name) }))
      .filter((m) => m.files.length || m.missing.length)), (e: Error) => setError(e.message));
  }, [s.id]);
  const held = desk.active;
  const missing = (drifted ?? []).filter((m) => m.missing.length);
  const differ = (drifted ?? []).filter((m) => m.files.length);
  const busy = step !== "";
  const blocked = !drifted || !!held || missing.length > 0 || (differ.length > 0 && !fromHosts);
  const name = `${target.name} v${target.version}`;
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);

  const start = async () => {
    setError("");
    try {
      const note = certDraftNote(target.name, target.version);
      let revision = savedRev.current;
      if (revision === undefined) {
        setStep("Preparing the draft…");
        const open = (await api.configDrafts(s.id, "open")).drafts;
        let draft = open.find((d) => d.id === target.draft) ?? open.find((d) => d.note === note);
        if (draft?.stale) { await api.discardConfigDraft(s.id, draft.id); draft = undefined; }
        let id = draft?.id;
        if (!id) {
          const made = await api.certDrafts(target.cert, target.version, [s.id]);
          id = made.drafts[0]?.draft;
          if (!id) throw new Error(made.skipped.map((x) => x.message).join(" ") || "No draft could be made.");
        }
        // 2026-12-02: the draft first, as making it checks the version for this service (SAN, trust): a version that
        // does not fit stops here, before the hosts' files are recorded. Recording them makes newer revisions, so the
        // draft is then moved onto the newest one.
        if (differ.length && fromHosts) {
          let newest = 0;
          for (const m of differ) {
            setStep(`Recording what ${memberName(s, m.member)} has…`);
            const live = await api.serviceDrift(s.id, m.member);
            const pending = s.members.find((x) => x.key === m.member)?.configPending ?? [];
            for (const f of live.differences?.files ?? []) {
              if (!f.sha256) continue;
              newest = (await api.adoptDrift(s.id, { member: m.member, file: f.name, sha256: f.sha256, ...(pending.includes(f.name) ? { replacePending: true } : {}) })).revision;
            }
          }
          if (newest) { setStep("Moving the draft onto the newest revision…"); await api.putConfigDraft(s.id, id, { base: newest }); }
        }
        setStep("Saving it as a revision…");
        try {
          revision = (await api.saveConfigDraft(s.id, id, note)).revision;
        } catch (e) {
          // The newest revision has this version already (saved by an earlier try): drop the empty draft, apply that one.
          if (!(e instanceof api.ApiError && e.code === "config-draft/no-change")) throw e;
          const base = (await api.configDrafts(s.id, "open")).drafts.find((d) => d.id === id)?.base;
          await api.discardConfigDraft(s.id, id);
          if (base === undefined) throw e;
          revision = base;
        }
        savedRev.current = revision;
      }
      const saved = { revision };
      const request: api.ChangeRequest = { kind: "apply", revision };
      setStep("Working out the plan…");
      const plan = await api.planChange(s.id, request);
      if (plan.empty) { onDone(`${name} is saved as r${saved.revision}; the hosts already have it.`); return; }
      if (plan.mode === "full") {
        desk.plan(request);
        onDone(`${name} is saved as r${saved.revision}. Applying it stops the whole cluster: the plan is open above, confirm it there.`);
        return;
      }
      setStep("Starting…");
      await api.startChange(s.id, request, plan.planHash, note);
      desk.refresh();
      onDone(`Rolling out ${name} (r${saved.revision}). Its progress is shown above.`);
    } catch (e) {
      setError((e as Error).message);
      setStep("");
    }
  };

  return (
    <dialog ref={ref} className="confirm cert-rollout" aria-labelledby="cert-rollout-title" onCancel={(e) => { e.preventDefault(); if (!busy) onClose(); }}>
      <div className="confirm-body">
        <h3 id="cert-rollout-title">Roll out {name} to {s.id}</h3>
        {target.draft && <p className="muted small">Uses the open draft {target.draft}. No second draft is made.</p>}
        {!drifted && !error && <p className="muted">Looking at the files on the hosts…</p>}
        {held && <div className="banner bad inline">Change {held.id} is {held.state}. Finish or close it on Changes first.</div>}
        {missing.length > 0 && <div className="banner bad inline">{missing.map((m) => `${memberName(s, m.member)} has no ${m.missing.join(", ")}`).join("; ")}. Look at Drift first: a file that is gone cannot be the starting point.</div>}
        {!held && !missing.length && differ.length > 0 && (fromHosts
          ? <div className="banner ok inline">✓ Starts from what the hosts have now (recorded as a new revision when you start).</div>
          : <div className="banner bad inline cert-rollout-drift">
              <strong>{differ.map((m) => cluster ? memberName(s, m.member) : s.id).join(", ")} {differ.length === 1 ? "has" : "have"} files Deployer did not write</strong>
              <span>{differ.map((m) => `${cluster ? `${memberName(s, m.member)}: ` : ""}${m.files.join(", ")}`).join("; ")} differ from what Deployer keeps, for example after an apply that did not finish. Pick where the rollout starts from.</span>
              <div className="row"><button className="primary" disabled={busy} onClick={() => setFromHosts(true)}>Start from what the hosts have</button></div>
              <span className="small">This records the hosts' files as a new revision. Nothing on a host changes until you start the rollout. To look at the differences first, close this and open Drift.</span>
            </div>)}
        <dl className="cert-rollout-facts">
          <dt>Files</dt><dd>keystore and truststore on {cluster ? `each of the ${s.members.length} nodes` : "the host"}; the old files are backed up beside them.</dd>
          <dt>nifi.properties</dt><dd>the store paths, types and passwords (<span className="mono">nifi.security.keystore…</span>, <span className="mono">truststore…</span>).</dd>
          <dt>Restart</dt><dd>{cluster ? "Rolling, one node at a time; the cluster stays up on the others. If the plan needs the whole cluster to stop, it is not started here: it opens for you to confirm." : "NiFi restarts and is down until it is back."}</dd>
          {target.checks && <><dt>Checks</dt><dd>{target.checks.map((i) => <div key={i.code} className={i.ok ? "cert-ok" : "cert-bad"}>{i.ok ? "✓" : "✕"} {i.message}</div>)}</dd></>}
          <dt>If a node fails</dt><dd>The change stops there and that node gets its old files back. You decide on Changes what happens next.</dd>
        </dl>
        {step && <p className="muted">{step}</p>}
        {error && <div className="banner bad inline">{error}</div>}
        <div className="confirm-actions">
          <button disabled={busy} onClick={onClose}>Cancel</button>
          <button className="primary" disabled={busy || blocked} onClick={() => void start()}>Start rollout</button>
        </div>
      </div>
    </dialog>
  );
}
