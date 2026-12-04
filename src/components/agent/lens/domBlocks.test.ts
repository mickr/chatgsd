// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { blocksIn, rangeFor } from "./domBlocks";

describe("blocksIn and rangeFor", () => {
  it("extracts innermost prose blocks, keeps inline code, and skips code blocks, math, and AgentSpec", () => {
    const container = document.createElement("div");
    container.innerHTML = `
      <div class="agent-panel-prose">
        <h2>Heading skipped by selector</h2>
        <p>Reviewers should look closely at <code>watcher.rs</code> and <strong>debounce</strong> logic. Sync latency fell to <code>240 ms</code> today.</p>
        <ul>
          <li>Outer tight list item has enough words.
            <ul>
              <li>Nested tight list item also has enough words.</li>
            </ul>
          </li>
          <li>
            <p>Loose list item paragraph has enough words.</p>
            <ul>
              <li><p>Nested loose list paragraph has enough words.</p></li>
            </ul>
          </li>
        </ul>
        <blockquote>
          <p>Quoted paragraph inside blockquote has enough words.</p>
        </blockquote>
        <table>
          <thead><tr><th>Metric name in header cell</th></tr></thead>
          <tbody><tr><td>Monthly churn dropped from 4.1% to 3.2% here.</td></tr></tbody>
        </table>
        <div data-markdown="code-block">
          <div data-markdown="code-header"><span>rust</span><button>Copy</button></div>
          <pre><code>fn skipped_code_block() { let n = 42; }</code></pre>
        </div>
        <pre><code>Bare preformatted code block should also be skipped.</code></pre>
        <div data-markdown="math-display"><p>Displayed math text should be skipped completely.</p></div>
        <div class="agent-ui"><p>Generated AgentSpec paragraph should be skipped completely.</p></div>
      </div>
    `;

    const blocks = blocksIn(container);
    const allSentences = blocks.flatMap((block) =>
      block.sentences.map((sentence) => ({
        expected: sentence.text,
        actual: rangeFor(block, sentence.start, sentence.end).toString(),
      })),
    );

    expect(allSentences.map((entry) => entry.expected)).toEqual([
      "Reviewers should look closely at watcher.rs and debounce logic.",
      "Sync latency fell to 240 ms today.",
      "Outer tight list item has enough words.",
      "Nested tight list item also has enough words.",
      "Loose list item paragraph has enough words.",
      "Nested loose list paragraph has enough words.",
      "Quoted paragraph inside blockquote has enough words.",
      "Metric name in header cell",
      "Monthly churn dropped from 4.1% to 3.2% here.",
    ]);

    for (const entry of allSentences) {
      expect(entry.actual).toBe(entry.expected);
    }
  });

  it("maps arbitrary character sub-ranges spanning multiple inline nodes accurately", () => {
    const container = document.createElement("div");
    container.innerHTML = `<p>Cost fell from <strong>$412,000</strong> to <code>$380,000</code> in May.</p>`;

    const [block] = blocksIn(container);
    const needle = "$412,000 to $380,000";
    const start = block.text.indexOf(needle);
    expect(start).toBeGreaterThan(0);
    expect(rangeFor(block, start, start + needle.length).toString()).toBe(needle);
  });
});
