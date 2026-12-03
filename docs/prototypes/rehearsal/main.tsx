import React, { createContext, useContext, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { defineCatalog, type Spec } from "@json-render/core";
import { defineRegistry, JSONUIProvider, Renderer } from "@json-render/react";
import { schema } from "@json-render/react/schema";
import { z } from "zod";
import terminal from "./terminal.html?raw";
import face from "../../../src/assets/agent-face.png";
import { Manifest } from "./manifest";
import "./style.css";

const script = [
  { line: "Open the dispatch desk.", button: "", state: "open" },
  { line: "Load the sample manifest.", button: "load", state: "loaded" },
  { line: "Preview the boarding pass.", button: "preview", state: "previewed" },
  { line: "Export the boarding pass.", button: "export", state: "exported" },
];
type Observation = {
  line: string; passed: boolean; message: string; image?: string; download?: string;
};
function observe(doc: Document, line: string): Observation {
  const action = script.find(s => s.line.toLowerCase() === line.trim().toLowerCase());
  if (!action) return { line, passed: false, message: "The local runner has no action for this wording." };
  const button = action.button ? doc.getElementById(action.button) : null;
  if (action.button && (!button || button.closest("[hidden]"))) {
    return { line, passed: false, message: "This control is unavailable on the current screen." };
  }
  button?.click();
  const status = doc.getElementById("status")!;
  const proof = doc.getElementById("proof")!;
  const download = doc.getElementById("download") as HTMLAnchorElement;
  return {
    line, passed: status.dataset.state === action.state, message: status.textContent!,
    image: proof.hidden ? undefined : "data:image/svg+xml;charset=utf-8," + encodeURIComponent(new XMLSerializer().serializeToString(doc.getElementById("ticket")!)),
    download: download.hidden ? undefined : download.href,
  };
}

type ResultView = { row: Observation; previous?: Observation; takeover: () => void; resumable: boolean; resume: () => void; changed: boolean };
const Result = createContext<ResultView | null>(null);
const catalog = defineCatalog(schema, { components: {
  RehearsalStep: { props: z.object({}), description: "Observed result at a script passage, with a handoff to the live app." },
}, actions: {} });
const spec: Spec = { root: "evidence", elements: { evidence: { type: "RehearsalStep", props: {} } } };
const { registry } = defineRegistry(catalog, { components: {
  RehearsalStep: () => {
    const { row, previous, takeover, resumable, resume, changed } = useContext(Result)!;
    return <div className="card">
      <div className={'state ' + (row.passed ? "ok" : "blocked")}>{row.passed ? '✓  Completed' : 'Ⅱ  Stopped here'}</div>
      <blockquote>{row.line}</blockquote>
      <p role="status">{row.message}</p>
      {row.image && <figure><img src={row.image} alt="Boarding pass as it appeared during this step"/><figcaption>Recorded at this step</figcaption></figure>}
      {previous && !row.passed && <details><summary>Last working step</summary><p>{previous.line} {previous.message}</p>{previous.image && <img src={previous.image} alt="Last working pass preview"/>}</details>}
      {changed && <p className="notice">The note has changed since you asked. This run uses the version attached to your message.</p>}
      {row.download && <a className="primary" download="F12-boarding-pass.svg" href={row.download}>Save boarding pass ↓</a>}
      {!row.passed && <div className="actions"><button className="primary" onClick={takeover}>Take me there ↗</button>
        {resumable && <button onClick={resume}>Resume from here</button>}</div>}
    </div>;
  },
} });

function App() {
  const [lines, setLines] = useState(script.map(s => s.line));
  const [rows, setRows] = useState<Observation[]>([]);
  const [original, setOriginal] = useState<string[]>([]);
  const [attempts, setAttempts] = useState<Observation[]>([]);
  const [selected, select] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const frame = useRef<HTMLIFrameElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const faceRef = useRef<HTMLImageElement>(null);
  const cursor = useRef<HTMLSpanElement>(null);
  const markers = useRef<(HTMLLIElement | null)[]>([]);
  const changed = original.length > 0 && original.some((s, i) => s !== lines[i]);
  const row = rows[selected];
  function point(index: number) {
    const start = faceRef.current?.getBoundingClientRect();
    const end = markers.current[index]?.getBoundingClientRect();
    if (!start || !end || !cursor.current || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    cursor.current.getAnimations().forEach(a => a.cancel());
    cursor.current.animate([
      {transform: `translate(${start.x + 10}px,${start.y + 12}px)`,opacity:0},
      {opacity:1,offset:0.12},
      {transform: `translate(${end.left}px,${end.y + 3}px)`,opacity:1,offset:0.78},
      {transform: `translate(${end.left}px,${end.y + 3}px)`,opacity:0},
    ], {duration:520,easing:"ease-out"});
  }
  function execute(doc: Document, notes: string[], prefix: Observation[]) {
    const next = [...prefix];
    for (const line of notes.slice(prefix.length)) {
      const result = observe(doc, line);
      next.push(result);
      if (!result.passed) break;
    }
    setRows(next); select(next.length - 1);
  }
  async function run() {
    if (busy || !frame.current) return;
    setBusy(true); setError("");
    const target = frame.current;
    const notes = [...lines];
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = window.setTimeout(() => { target.removeEventListener("load", ready); reject(Error("The dispatch desk did not open.")); }, 5000);
        function ready() { clearTimeout(timer); resolve(); }
        target.addEventListener("load", ready, { once: true }); target.srcdoc = terminal;
      });
      setOriginal(notes);
      execute(target.contentDocument!, notes, []);
    } catch (e) { setRows([]); setError(e instanceof Error ? e.message : "Could not open the demo."); }
    finally { setBusy(false); }
  }
  function resume() {
    if (!frame.current?.contentDocument) return;
    setAttempts(history => [...history, rows[rows.length - 1]]);
    execute(frame.current.contentDocument, original, rows.slice(0, -1));
  }
  function takeover() {
    dialog.current?.showModal();
    const doc = frame.current?.contentDocument;
    if (doc?.getElementById("status")?.dataset.state === "blocked") doc.getElementById("departure")?.focus();
    else frame.current?.focus();
  }
  const complete = rows.length === lines.length && rows.every(r => r.passed);
  return <div className="work">
    <main><header><strong>ChatGSD</strong><span>/</span> Field notes</header><article>
      <div className="meta">demo-rehearsal.md</div><h1>The departure demo</h1>
      <p className="intro">Walk the dispatch team through issuing a boarding pass for the morning shuttle.</p>
      <h2>Run of show</h2>
      <ol>{lines.map((_, i) => <li key={i} ref={el => { markers.current[i] = el; }}>
        <span aria-hidden="true" className="ordinal">{i + 1}.</span>
        <span contentEditable="plaintext-only" suppressContentEditableWarning role="textbox" aria-label={`Step ${i + 1}`}
          onInput={e => { const value=e.currentTarget.textContent ?? ""; setLines(old => old.map((s,j) => j === i ? value : s)); }}>{script[i].line}</span>
      </li>)}</ol>
      <Manifest/>
    </article></main>
    <aside><header><img ref={faceRef} src={face} alt=""/><strong>Agent</strong><small>Local rehearsal</small></header>
      <div className="panel" aria-live="polite">
        {!rows.length && <><h2>Agent chat</h2><p>Active note · demo-rehearsal.md</p>
          <button className="primary" disabled={busy} onClick={run}>{busy ? "Opening the desk…" : "Rehearse the demo in my active note ↗"}</button>
          {error && <p role="alert">{error}</p>}</>}
        {row && <><p className="bubble">Rehearse the demo in my active note.</p>
          <details><summary>Context · demo-rehearsal.md</summary><ol className="context-lines">{original.map((line,i) => <li key={i}>{line}</li>)}</ol></details>
          {attempts.map((attempt,i) => <div key={i}><p>{attempt.line} {attempt.message}</p><p className="bubble">Resume from here.</p></div>)}
          <h2>{complete ? "Rehearsal complete" : `Stopped at step ${rows.length}`}</h2>
          <label className="step-select">Inspect step <select value={selected} onChange={event => select(Number(event.target.value))}>{rows.map((r,i) => <option key={i} value={i}>{i + 1}. {r.line}</option>)}</select></label>
          {!changed && <button className="source" onClick={() => { markers.current[selected]?.scrollIntoView({block:"nearest"}); point(selected); }}>Show passage in note ↖</button>}
          <Result.Provider value={{row, previous: rows[selected-1], takeover, resumable: selected===rows.length-1 && !row.passed, resume, changed}}>
            <JSONUIProvider registry={registry}><Renderer spec={spec} registry={registry}/></JSONUIProvider>
          </Result.Provider></>}
      </div>
    </aside>
    <dialog ref={dialog}><div className="dialog-head"><strong>Live dispatch desk</strong><button onClick={() => dialog.current?.close()}>Back to chat ↙</button></div>
      <iframe ref={frame} title="Live dispatch desk" />
    </dialog><span ref={cursor} className="cursor" aria-hidden="true">➤</span>
  </div>;
}
createRoot(document.getElementById("root")!).render(<App/>);
