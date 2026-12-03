import { useState } from "react";

const dispatch = (send: boolean) => send ? "Send" : "Wait";
const threshold = (seats: number) => seats >= 3;
const exact = (seats: number) => seats === 3;

const numberWords = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
function readSeatCount(text: string): number | null {
  const match = text.trim().toLowerCase().match(/^(\w+) reserved seats?\b/);
  if (!match) return null;
  const token = match[1];
  const value = /^\d{1,3}$/.test(token) ? Number(token) : numberWords.indexOf(token);
  return value >= 0 && value <= 100 ? value : null;
}

export function ImplementationComparison({ exampleText }: { exampleText: string }) {
  const [override, setOverride] = useState<number | null>(null);
  const count = override ?? readSeatCount(exampleText);
  const firstDifference = [0, 1, 2, 3, 4, 5, 6].find(n => threshold(n) !== exact(n))!;
  return <section className="check" id="comparison">
    <div className="section-title"><h3>Try both implementations</h3></div>
    <label className="counter">Reserved seats
      <input type="number" min="0" max="100" value={count ?? ""} onChange={event => {
        const value = event.currentTarget.valueAsNumber;
        if (!event.currentTarget.value) setOverride(null);
        else if (Number.isInteger(value) && value >= 0 && value <= 100) setOverride(value);
      }}/>
    </label>
    <small className="comparison-source">{override === null ? "Input from the note" : "Trying a different input"}</small>
    {count !== null ? <>
      <table><thead><tr><th>Implementation</th><th>Result</th></tr></thead>
        <tbody><tr><td><code>seats &gt;= 3</code></td><td>{dispatch(threshold(count))}</td></tr>
          <tr><td><code>seats === 3</code></td><td>{dispatch(exact(count))}</td></tr></tbody></table>
      <p aria-live="polite">{threshold(count) === exact(count) ? "The two versions agree on this input." : "Only the threshold version dispatches the shuttle."}</p>
    </> : <p aria-live="polite">The example needs a seat count. Try “3 reserved seats” in the note.</p>}
    <div className="compare-actions"><button className="inline-action" onClick={() => setOverride(firstDifference)}>Use first differing input</button>
      {override !== null && <button className="inline-action" onClick={() => setOverride(null)}>Use note’s example</button>}
    </div>
  </section>;
}

export function ScopeReview() {
  return <section className="check" id="scope-review">
    <div className="section-title"><h3>Review the scope of PR #42</h3></div>
    <details open><summary>Dispatch threshold · linked to the note</summary>
      <pre>dispatch.ts · seats &gt; 3 → seats &gt;= 3</pre></details>
    <details open><summary>Wait time · no linked passage</summary>
      <pre>config.ts · holdSeconds: 30 → 15</pre>
      <p>The note sets a seat threshold. It says nothing about how long the driver waits.</p></details>
  </section>;
}
