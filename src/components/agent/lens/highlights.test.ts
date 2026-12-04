// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearMarks, highlightNameFor, setMarks } from "./highlights";

class StubHighlight extends Set<AbstractRange> {
  priority = 0;
  type: HighlightType = "highlight";
  constructor(...ranges: AbstractRange[]) {
    super(ranges);
  }
}

function makeRange(text: string): Range {
  const p = document.createElement("p");
  p.textContent = text;
  document.body.appendChild(p);
  const range = document.createRange();
  range.selectNodeContents(p.firstChild!);
  return range;
}

describe("highlights registry", () => {
  const originalCSS = globalThis.CSS;
  const originalHighlight = globalThis.Highlight;
  let highlightsMap: Map<string, StubHighlight>;

  beforeEach(() => {
    highlightsMap = new Map();
    Object.defineProperty(globalThis, "CSS", {
      value: { highlights: highlightsMap },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "Highlight", {
      value: StubHighlight,
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    clearMarks("owner-a");
    clearMarks("owner-b");
    document.body.replaceChildren();
    Object.defineProperty(globalThis, "CSS", {
      value: originalCSS,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "Highlight", {
      value: originalHighlight,
      configurable: true,
      writable: true,
    });
  });

  it("merges ranges from two owners and preserves the other when one clears", () => {
    const rA1 = makeRange("4.4%");
    const rA2 = makeRange("First claim sentence here.");
    const rB1 = makeRange("18%");

    setMarks(
      "owner-a",
      new Map([
        ["lens-missing", [rA1]],
        ["lens-claim-solid", [rA2]],
      ]),
    );
    setMarks("owner-b", new Map([["lens-missing", [rB1]]]));

    expect([...highlightsMap.get("lens-missing")!]).toEqual([rA1, rB1]);
    expect(highlightsMap.get("lens-missing")!.priority).toBeGreaterThan(
      highlightsMap.get("lens-claim-solid")!.priority,
    );
    expect([...highlightsMap.get("lens-claim-solid")!]).toEqual([rA2]);

    clearMarks("owner-a");

    expect([...highlightsMap.get("lens-missing")!]).toEqual([rB1]);
    expect(highlightsMap.has("lens-claim-solid")).toBe(false);

    clearMarks("owner-b");
    expect(highlightsMap.has("lens-missing")).toBe(false);
  });

  it("is a safe no-op when CSS.highlights is unavailable", () => {
    Object.defineProperty(globalThis, "CSS", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    const r = makeRange("4.4%");
    expect(() => setMarks("owner-a", new Map([["lens-missing", [r]]]))).not.toThrow();
    expect(() => clearMarks("owner-a")).not.toThrow();
  });

  it("maps backing and meaning marks to their highlight names", () => {
    expect(
      highlightNameFor({
        kind: "backing",
        block: 0,
        start: 0,
        end: 4,
        specific: "4.4%",
        verdict: "missing",
        readId: null,
      }),
    ).toBe("lens-missing");
    expect(
      highlightNameFor({
        kind: "meaning",
        block: 0,
        start: 0,
        end: 10,
        label: "concluded",
        certainty: "dotted",
      }),
    ).toBe("lens-concluded-dotted");
  });
});
