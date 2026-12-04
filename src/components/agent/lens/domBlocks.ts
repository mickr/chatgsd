import { sentencesIn } from "../../../lib/agent/lens/blocks";
import type { LensBlock } from "../../../lib/agent/lens/types";

export interface DomTextRun {
  node: Text;
  start: number;
  end: number;
}

export interface DomLensBlock extends LensBlock {
  element: HTMLElement;
  runs: DomTextRun[];
}

const BLOCK_TAGS = new Set(["P", "LI", "TD", "TH", "BLOCKQUOTE"]);
const NESTED_CONTAINERS = new Set(["P", "LI", "TD", "TH", "BLOCKQUOTE", "UL", "OL", "TABLE", "DL"]);
const SKIP_SELECTOR =
  '[data-markdown="code-block"], pre, [data-markdown="math"], [data-markdown="math-display"], [data-markdown="mermaid"], math, .katex, .agent-ui, [data-lens-ignore], script, style, svg';

function isSkippedElement(el: Element): boolean {
  return el.matches(SKIP_SELECTOR);
}

/** Collects a block's direct text runs without descending into skipped subtrees or nested blocks. */
function collectRuns(root: HTMLElement): { text: string; runs: DomTextRun[] } {
  const runs: DomTextRun[] = [];
  let text = "";

  const walk = (node: Node) => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === Node.TEXT_NODE) {
        const value = (child as Text).data;
        if (!value.length) continue;
        const start = text.length;
        text += value;
        runs.push({ node: child as Text, start, end: text.length });
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        const el = child as Element;
        if (isSkippedElement(el) || NESTED_CONTAINERS.has(el.tagName)) continue;
        walk(el);
      }
    }
  };

  walk(root);
  return { text, runs };
}

/**
 * Walks the rendered reply DOM and returns one block per innermost prose block
 * (`p, li, td, th, blockquote`), skipping code blocks, math, and `AgentSpec`
 * output while keeping inline `code` as text.
 */
export function blocksIn(container: HTMLElement): DomLensBlock[] {
  const blocks: DomLensBlock[] = [];

  const visit = (node: Node) => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const el = child as HTMLElement;
      if (isSkippedElement(el)) continue;

      if (BLOCK_TAGS.has(el.tagName)) {
        const { text, runs } = collectRuns(el);
        if (text.trim().length > 0 && runs.length > 0) {
          blocks.push({
            element: el,
            text,
            sentences: sentencesIn(text),
            runs,
          });
        }
      }

      visit(el);
    }
  };

  visit(container);
  return blocks;
}

/** Binary search for the run covering `offset`. When `isEnd` is true, boundaries prefer the earlier run. */
function findRun(runs: DomTextRun[], offset: number, isEnd: boolean): DomTextRun {
  let lo = 0;
  let hi = runs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const run = runs[mid];
    if (isEnd ? offset <= run.end : offset < run.end) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  return runs[lo];
}

/** Builds a DOM Range for `[start, end)` UTF-16 offsets inside `block.text` via binary search. */
export function rangeFor(block: DomLensBlock, start: number, end: number): Range {
  const clampedStart = Math.max(0, Math.min(start, block.text.length));
  const clampedEnd = Math.max(clampedStart, Math.min(end, block.text.length));
  const doc = block.element.ownerDocument;
  const range = doc.createRange();
  if (!block.runs.length) return range;

  const startRun = findRun(block.runs, clampedStart, false);
  const endRun = clampedEnd === clampedStart ? startRun : findRun(block.runs, clampedEnd, true);
  range.setStart(startRun.node, Math.min(startRun.node.data.length, clampedStart - startRun.start));
  range.setEnd(endRun.node, Math.min(endRun.node.data.length, clampedEnd - endRun.start));
  return range;
}
