import React, { createContext, useContext, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { defineCatalog, type Spec } from "@json-render/core";
import { defineRegistry, JSONUIProvider, Renderer } from "@json-render/react";
import { schema } from "@json-render/react/schema";
import { z } from "zod";
import face from "../../../src/assets/agent-face.png";
import { ImplementationComparison, ScopeReview } from "./experiments";
import "./study.css";

type Rule = "at least" | "more than";
type Replay = "completed" | "blocked" | "compare" | "scope";
type Passage = "threshold" | "example";
type Destination = { replay: Replay; element: string; title: string; detail: string };
const linkedWork: Record<Passage, Destination[]> = {
  threshold: [
    { replay: "completed", element: "file-change", title: "Inspect the code change", detail: "dispatch.ts · line 2" },
    { replay: "completed", element: "example-check", title: "See what was tested", detail: "Three reserved seats" },
    { replay: "scope", element: "scope-review", title: "Review PR #42", detail: "One change has no linked passage" },
  ],
  example: [
    { replay: "compare", element: "comparison", title: "Compare implementations", detail: "Two versions at four seats" },
  ],
};
const turnCopy: Record<Replay, [string, string]> = {
  completed: ["Make the dispatch code match this rule and test the boundary.", "Dispatch at three seats"],
  blocked: ["Make the dispatch code match this rule and test the boundary.", "The check was blocked"],
  compare: ["Do the two implementations agree on the four-seat example?", "Compare the behavior"],
  scope: ["What did the draft PR change that this rule never asked for?", "Review the extra change"],
};
const originalRule: Rule = "at least";
const seats = 3;
const route = "src/dispatch.ts";
const symbol = "shouldDispatch";
const oldBehavior = (count: number) => count > 3;
const newBehavior = (count: number) => count >= 3;
const expected = (rule: Rule, count: number) => rule === "at least" ? count >= 3 : count > 3;
const action = (dispatch: boolean) => dispatch ? "Send" : "Wait";

interface TurnState {
  rule: Rule | null;
  checkedRule: Rule;
  exampleText: string;
  replay: Replay;
  recheck: () => void;
  showPassage: () => void;
}
const Turn = createContext<TurnState | null>(null);
function useTurn() {
  const value = useContext(Turn);
  if (!value) throw new Error("Work components require a turn");
  return value;
}

// Each reference resolves inside this demo turn. Displayed evidence belongs to
// the host. A generated layout can only choose and order its recorded results.
const evidence = { passage: "dispatch-rule", example: "four-seats", compare: "dispatch-options", scope: "review-42", hunk: "threshold-change", check: "three-seats", pr: "draft-42" };
const reference = z.object({ id: z.string() });
const catalog = defineCatalog(schema, {
  components: {
    Turn: { props: z.object({}), slots: ["default"], description: "Work recorded for one turn." },
    SourcePassage: { props: reference, description: "Reveal the passage the turn was based on." },
    FileChange: { props: reference, description: "Inspect a recorded file hunk." },
    ExampleCheck: { props: reference, description: "Compare a checked example with its requirement." },
    PullRequest: { props: reference, description: "Inspect a recorded pull request." },
    ImplementationComparison: { props: reference, description: "Run one input through two recorded implementations." },
    ScopeReview: { props: reference, description: "Review changes against a selected passage." },
  },
  actions: {},
});

function SourcePassage() {
  const { showPassage } = useTurn();
  return <button className="passage-link" onClick={showPassage} title="Show the requirement in the note">
    <span aria-hidden="true">↖</span> Show passage
  </button>;
}

function FileChange() {
  return <details className="file" id="file-change" open>
    <summary><span className="path">{route}</span><span className="line-count"><b>+1</b> <i>−1</i></span></summary>
    <div className="diff" aria-label="Code change">
      <div><span>1</span><code>function {symbol}(seats) {'{'}</code></div>
      <div className="removed"><span>−</span><code>  return seats <strong>&gt;</strong> 3;</code></div>
      <div className="added"><span>+</span><code>  return seats <strong>&gt;=</strong> 3;</code></div>
      <div><span>3</span><code>{'}'}</code></div>
    </div>
  </details>;
}

function ExampleCheck() {
  const { rule, checkedRule, replay, recheck } = useTurn();
  if (replay === "blocked") return <section className="check" id="example-check">
    <div className="section-title"><h3>Boundary check</h3><strong className="state warn">Never ran</strong></div>
    <p>Command permission was denied before the runner started.</p>
    <details><summary>Requested command</summary><pre>node --test dispatch.test.mjs</pre></details>
  </section>;
  const promise = expected(checkedRule, seats);
  const matches = promise === newBehavior(seats);
  const stale = rule !== checkedRule;
  return <section className="check" id="example-check">
    <div className="section-title"><h3>Boundary check</h3>
      <strong role="status" className={'state ' + (stale || !matches ? 'warn' : 'ok')}>
        {stale ? 'Rule changed' : matches ? 'Passed' : 'Failed'}
      </strong>
    </div>
    <table><caption className="sr">Boundary check for the rule “{checkedRule} three”</caption>
      <thead><tr>{["Seats", "Expected", "Before", "After"].map(h => <th key={h}>{h}</th>)}</tr></thead>
      <tbody><tr><td>{seats}</td><td>{action(promise)}</td><td>{action(oldBehavior(seats))}</td><td>{action(newBehavior(seats))}</td></tr></tbody>
    </table>
    <div className="check-footer"><span>Checked “{checkedRule} three”</span>
      {!rule && <span>Review the edited wording before rerunning.</span>}
      <button onClick={recheck} disabled={!stale || !rule}>Check revised rule <span aria-hidden="true">↻</span></button>
    </div>
  </section>;
}

function PullRequest() {
  return <details className="pr">
    <summary><span className="pr-number">#42</span><span>Inspect pull request</span><span className="draft">Draft</span></summary>
    <div className="pr-body"><b>Dispatch at three reserved seats</b>
      <p><code>fix/dispatch-threshold</code> into <code>main</code></p>
      <p>Two changed files · {route} and src/config.ts</p>
      <small>Local PR fixture. Remote checks unavailable.</small>
    </div>
  </details>;
}

const { registry } = defineRegistry(catalog, { components: {
  Turn: ({ children }) => <div className="turn">{children}</div>,
  SourcePassage: ({ props }) => (props.id === evidence.passage || props.id === evidence.example) ? <SourcePassage/> : null,
  FileChange: ({ props }) => props.id === evidence.hunk ? <FileChange/> : null,
  ExampleCheck: ({ props }) => props.id === evidence.check ? <ExampleCheck/> : null,
  ImplementationComparison: ({ props }) => {
    const { exampleText } = useTurn();
    return props.id === evidence.compare ? <ImplementationComparison exampleText={exampleText}/> : null;
  },
  ScopeReview: ({ props }) => props.id === evidence.scope ? <ScopeReview/> : null,
  PullRequest: ({ props }) => props.id === evidence.pr ? <PullRequest/> : null,
}});

function turnSpec(replay: Replay): Spec {
  const children: Record<Replay, string[]> = {
    completed: ["source", "file", "check", "pr"],
    blocked: ["source", "check"],
    compare: ["source", "compare"],
    scope: ["source", "scope", "pr"],
  };
  return {
    root: "result",
    elements: {
      result: { type: "Turn", props: {}, children: children[replay] },
      source: { type: "SourcePassage", props: { id: replay === "compare" ? evidence.example : evidence.passage } },
      file: { type: "FileChange", props: { id: evidence.hunk } },
      check: { type: "ExampleCheck", props: { id: evidence.check } },
      compare: { type: "ImplementationComparison", props: { id: evidence.compare } },
      scope: { type: "ScopeReview", props: { id: evidence.scope } },
      pr: { type: "PullRequest", props: { id: evidence.pr } },
    },
  };
}

const originalPassages: Record<Passage, string> = {
  threshold: "Send the shuttle when at least three seats are reserved.",
  example: "Four reserved seats. Dispatch the shuttle.",
};

function App() {
  const [passages, setPassages] = useState(originalPassages);
  const [checkedRule, setCheckedRule] = useState<Rule>(originalRule);
  const [replay, setReplay] = useState<Replay>("completed");
  const [open, setOpen] = useState(true);
  const [index, setIndex] = useState<Passage | null>(null);
  const [origin, setOrigin] = useState<Passage | null>(null);
  const [pointing, setPointing] = useState<Passage | null>(null);
  const [arrival, setArrival] = useState<{ id: string; keyboard: boolean } | null>(null);
  const avatar = useRef<HTMLImageElement>(null);
  const indexTitle = useRef<HTMLHeadingElement>(null);
  const indexFromKeyboard = useRef(false);
  const rule = (["at least", "more than"] as const).find(candidate =>
    passages.threshold.trim() === originalPassages.threshold.replace(originalRule, candidate)) ?? null;

  React.useLayoutEffect(() => {
    const target = index ? indexTitle.current : arrival ? document.getElementById(arrival.id) : null;
    if (!target) return;
    if (target instanceof HTMLDetailsElement) target.open = true;
    target.scrollIntoView({ block: "nearest", behavior: "instant" });
    if (index ? indexFromKeyboard.current : arrival?.keyboard) {
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
    }
    if (!index && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      target.animate([{ outline: "2px solid #a9d49e" }, { outline: "2px solid transparent" }], 1100);
    }
  }, [arrival, index]);

  function inspect(destination: Destination, keyboard: boolean) {
    setReplay(destination.replay);
    setIndex(null);
    setArrival({ id: destination.element, keyboard });
  }
  function fromNote(id: Passage, keyboard: boolean) {
    setOpen(true);
    setOrigin(id);
    setPointing(null);
    const links = linkedWork[id];
    if (links.length === 1) inspect(links[0], keyboard);
    else {
      indexFromKeyboard.current = keyboard;
      setIndex(id);
      setArrival(null);
      if (index === id) indexTitle.current?.scrollIntoView({ block: "nearest" });
    }
  }
  function showPassage() {
    const id = replay === "compare" ? "example" : "threshold";
    const anchor = document.getElementById('anchor-' + id);
    const cursor = anchor?.querySelector<HTMLElement>('.cursor');
    if (!anchor || !cursor || !avatar.current) return;
    const start = avatar.current.getBoundingClientRect();
    anchor.scrollIntoView({ block: "nearest", behavior: "instant" });
    const target = cursor.getBoundingClientRect();
    cursor.getAnimations().forEach(animation => animation.cancel());
    if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      cursor.animate([
        { transform: 'translate(' + (start.left + 12 - target.left) + 'px,' + (start.top + 12 - target.top) + 'px)' },
        { transform: "translate(0, 0)" }
      ], { duration: 440, easing: "cubic-bezier(.22,.71,.23,1)" });
    }
    setPointing(id);
  }
  function anchoredPassage(id: Passage) {
    const links = linkedWork[id];
    return <div id={'anchor-' + id} className={'anchor ' + id + (pointing === id ? ' targeted' : '')}>
      <button className="margin-link" title={links.length === 1 ? links[0].title : 'Show linked work'}
        aria-label={links.length === 1 ? 'Open the comparison for the four-seat example' : 'Show 3 linked results for the departure threshold'}
        aria-controls="agent-panel" onMouseDown={event => event.preventDefault()} onClick={event => fromNote(id, event.detail === 0)}>
        <span className="bubble">{links.length}</span>
      </button>
      <span className="editable" role="textbox" aria-label={id === "threshold" ? "Departure threshold sentence" : "Four-seat example"}
        contentEditable="plaintext-only" suppressContentEditableWarning spellCheck={false}
        onInput={event => {
          const wording = event.currentTarget.innerText;
          setPassages(current => ({ ...current, [id]: wording }));
          setPointing(null);
        }}>{originalPassages[id]}</span>
      <span aria-hidden="true" className={'cursor' + (pointing === id ? ' visible' : '')}/>
    </div>;
  }
  function closePanel(keyboard: boolean) {
    setOpen(false);
    if (keyboard) document.querySelector<HTMLButtonElement>('#anchor-' + (origin ?? "threshold") + ' button')?.focus();
  }
  const spec = turnSpec(replay);
  return <Turn.Provider value={{ rule, checkedRule, exampleText: passages.example, replay, recheck: () => { if (rule) setCheckedRule(rule); }, showPassage }}>
    <div className={'workspace' + (open ? '' : ' closed')}>
      <main>
        <header className="note-bar"><b>ChatGSD</b><span>/</span>Dispatch rule.md
          {!open && <button className="reopen" onClick={() => setOpen(true)}>Open agent</button>}
        </header>
        <article><p className="notebook">Transit operations</p><h1>Dispatch rule</h1>
          <p className="intro">A shuttle leaves the depot when enough passengers have reserved a seat.</p>
          <h2>Departure threshold</h2>
          {anchoredPassage("threshold")}
          <h2>Acceptance examples</h2>
          <ul><li>Two reserved seats. Keep the shuttle at the depot.</li><li>{anchoredPassage("example")}</li></ul>
        </article>
      </main>
      <aside aria-label="Agent panel" id="agent-panel" hidden={!open}>
        <header className="agent-bar"><img src={face} alt="" ref={avatar}/><b>Agent</b><span>Local prototype</span>
          <button aria-label="Close agent panel" onClick={event => closePanel(event.detail === 0)}>×</button>
        </header>
        <div className="panel">
          {index ? <>
            <h2 ref={indexTitle}>Linked to this passage</h2>
            <blockquote className="source-quote">{passages[index].trim() || "Passage cleared"}</blockquote>
            {passages[index] !== originalPassages[index] && <p className="original">Recorded for “{originalPassages[index]}”</p>}
            <nav aria-label="Linked results">{linkedWork[index].map(link =>
              <button key={link.element} className="destination" onMouseDown={event => event.preventDefault()}
                onClick={event => inspect(link, event.detail === 0)}>
                <span><b>{link.title}</b><small>{link.detail}</small></span><span aria-hidden="true">↗</span>
              </button>)}</nav>
            <button className="inline-action return" onClick={() => { setIndex(null); setOrigin(null); }}>Return to conversation</button>
          </> : <>
            {origin && <button className="inline-action return" onMouseDown={event => event.preventDefault()}
              onClick={event => { indexFromKeyboard.current = event.detail === 0; setIndex(origin); }}>‹ Linked work for this passage</button>}
            <label className="replay">Replay <select aria-label="Replay a turn" value={replay}
              onChange={event => { setReplay(event.target.value as Replay); setOrigin(null); setArrival(null); setPointing(null); }}>
              <option value="completed">Completed turn</option><option value="blocked">Blocked turn</option>
              <option value="compare">Compare implementations</option><option value="scope">Review PR scope</option>
            </select></label>
            <p className="request">{turnCopy[replay][0]}</p>
            <h2>{turnCopy[replay][1]}</h2>
            {replay === "compare" && passages.example !== originalPassages.example && <p className="original">Earlier example: “{originalPassages.example}”</p>}
            <JSONUIProvider registry={registry}><Renderer registry={registry} spec={spec}/></JSONUIProvider>
          </>}
        </div>
      </aside>
    </div>
  </Turn.Provider>;
}
createRoot(document.getElementById("root")!).render(<App/>);
