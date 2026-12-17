import "./LocalCheck.css";
import { useLayoutEffect, useRef, useState } from "react";
import { checkEvidence, type EvidenceVerdict } from "../../../services/evidence";
import { errorMessage } from "../../../services/agent";
import { EvidenceModel } from "../EvidenceModel";

const results: Record<EvidenceVerdict, [string, string]> = {
  supports: ["Appears supported", "Check the scope, dates and exceptions before relying on this passage."],
  unknown: ["Not established", "The passage may leave part of the claim open. Try a narrower claim or a more specific passage."],
  contradicts: ["Possible conflict", "Compare the wording of the claim with the passage, especially any limits or exceptions."],
  tooLong: ["Not checked", "Use up to eight paragraphs and 512 tokens for the claim and passage together. Shorten the text and try again."],
};

// Keep both fields out of the chat prompt, source library and design history.
export function LocalCheck({ token, initialClaim, onClose, back = "Sources" }: {
  token: string; initialClaim: string; onClose: () => void; back?: string;
}) {
  const [claim, setClaim] = useState(initialClaim);
  const [passage, setPassage] = useState("");
  const [answer, setAnswer] = useState<EvidenceVerdict>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);

  function clear() {
    active.current?.abort();
    active.current = null;
    setAnswer(undefined);
    setError("");
    setBusy(false);
  }

  useLayoutEffect(() => () => active.current?.abort(), []);
  async function check() {
    if (active.current || !claim.trim() || !passage.trim()) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError("");
    setAnswer(undefined);
    try {
      const [verdict] = await checkEvidence(token, [{ claim, passage }], controller.signal);
      if (!controller.signal.aborted) setAnswer(verdict);
    } catch (e) {
      if (!controller.signal.aborted) setError(errorMessage(e));
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
      }
    }
  }

  return <section className="local-check" aria-label="Local check" onKeyDown={event => {
    if (event.key === "Escape") { event.stopPropagation(); onClose(); }
  }}>
    <div className="local-check-heading">
      <button type="button" className="agent-panel-link" onClick={onClose}>‹ {back}</button>
      <span className="local-check-muted">On this device</span>
    </div>
    <div className="local-check-scroll">
      <EvidenceModel>
        <label className="local-check-label" htmlFor="local-claim">Claim</label>
        <textarea id="local-claim" rows={3} spellCheck={false} value={claim} placeholder="One statement to check…"
          onChange={e => { clear(); setClaim(e.target.value); }} />
        <label className="local-check-label" htmlFor="local-passage">Source passage</label>
        <textarea id="local-passage" rows={6} spellCheck={false} value={passage} placeholder="Paste the evidence, including any limits or exceptions…"
          onChange={e => { clear(); setPassage(e.target.value); }} />
        <div className="local-check-row">
          <button type="button" className="agent-panel-primary" disabled={!claim.trim() || !passage.trim() || busy}
            onClick={() => void check()}>{busy ? "Checking…" : "Check locally"}</button>
          {busy && <button type="button" className="agent-panel-link" onClick={clear}>Stop</button>}
        </div>
        {error && <p role="alert">{error}</p>}
        {answer && <div role="status"><strong>{results[answer][0]}</strong><p>{results[answer][1]}</p></div>}
        <p className="local-check-muted">This check uses only these two fields. It sends nothing to your provider and saves nothing to report history.</p>
      </EvidenceModel>
    </div>
  </section>;
}
