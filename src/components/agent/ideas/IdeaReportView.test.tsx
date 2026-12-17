// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderMermaidSVG } from "beautiful-mermaid";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { IdeaReport, Source } from "../../../lib/agent/ideas/types";
import { IdeaReportView } from "./IdeaReportView";

const openExternalUrl = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("../../../services/agent", () => ({ openExternalUrl, errorMessage: String }));
vi.mock("../AgentMarkdown", () => ({
  MarkdownPreview: ({ text }: { text: string }) => <div data-design>{text}</div>,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const report: IdeaReport = {
  title: "Shared reading queue",
  map: [
    "flowchart TD",
    '  N0["Shared queue"]',
    '  N1["Review reminders"]',
    '  N2["Independently useful"]',
    "  N0 -->|Needs| N1",
  ].join("\n"),
  markdown: "## Design\n\nStore the queue on the device.",
  claims: [
    {
      text: "People forget to return to saved passages.",
      status: "supported",
      reason: "The trial participant described the gap.",
      citations: [{ sourceId: "study", quote: "I forgot to reopen the queue." }],
    },
    {
      text: "A reminder doubles return visits.",
      status: "supported",
      reason: "An earlier report attributed this to the trial.",
      citations: [{ sourceId: "study", quote: "Return visits doubled." }],
      test: "Compare return visits with reminders off and on.",
    },
  ],
  gaps: ["Measure repeat visits."],
};

const sources: Source[] = [
  { id: "study", kind: "url", title: "Trial interview", text: "I forgot to reopen the queue.", origin: "https://example.com/trial", capturedAt: "2026-12-12" },
  { id: "notes", kind: "note", title: "Reading notes", text: "Use a reading queue.", origin: "https://example.com/unverified", capturedAt: "2026-12-12", truncated: true },
  { id: "untrusted", kind: "url", title: "Broken origin", text: "Sample", origin: "javascript:alert(1)", capturedAt: "2026-12-12" },
];

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  openExternalUrl.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(props: Partial<React.ComponentProps<typeof IdeaReportView>> = {}) {
  act(() => root.render(<IdeaReportView report={report} sources={sources} {...props} />));
}

function control(text: string, tag = "button") {
  return [...container.querySelectorAll<HTMLElement>(tag)].find((el) => el.textContent?.includes(text));
}

function click(text: string, tag?: string) {
  const element = control(text, tag);
  expect(element).toBeDefined();
  act(() => element!.click());
}

it("browses branches in both directions and hands the selected idea to Develop", () => {
  const onDevelop = vi.fn();
  render({ onDevelop });
  click("Map", '[role="tab"]');

  expect(container.querySelector('[aria-label="Branches"]')?.textContent).toContain("NeedsReview reminders");
  click("Review reminders");
  expect(document.activeElement?.textContent).toBe("Review reminders");
  expect(container.querySelector('[aria-label="Leads here"]')?.textContent).toContain("Shared queue");
  expect(onDevelop).not.toHaveBeenCalled();
  click("Develop branch");
  expect(onDevelop).toHaveBeenCalledExactlyOnceWith("Review reminders");

  const select = container.querySelector("select")!;
  act(() => {
    select.value = "N2";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  click("Develop branch");
  expect(onDevelop).toHaveBeenLastCalledWith("Independently useful");
});

it("uses accessible keyboard tabs and opens the draft as a preview", () => {
  render();
  const map = control("Map", '[role="tab"]')!;
  const design = control("Design", '[role="tab"]')!;
  const evidence = control("Evidence", '[role="tab"]')!;
  expect(design.getAttribute("aria-selected")).toBe("true");
  map.focus();
  act(() => map.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })));
  expect(document.activeElement).toBe(design);
  expect(design.getAttribute("aria-selected")).toBe("true");
  expect(container.querySelector("[data-design]")?.textContent).toBe(report.markdown);
  act(() => design.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })));
  expect(document.activeElement).toBe(evidence);
  expect(container.querySelector('[role="tabpanel"]:not([hidden])')?.id).toBe(evidence.getAttribute("aria-controls"));
});

it("labels the local capture day independently of the source publication date", () => {
  const time = new Date(2026, 11, 12, 23, 50);
  const localDate = time.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  render({ sources: sources.map(s => ({ ...s, capturedAt: time.toISOString() })) });
  click("Evidence", '[role="tab"]');
  click("People forget", "summary");
  expect(container.querySelector("details[open] figcaption")?.textContent).toBe("Trial interview · Captured " + localDate);
});

it("shows exact captured quotes, downgrades broken support, and develops the inspected claim", () => {
  const onDevelop = vi.fn();
  render({ onDevelop });
  click("Evidence", '[role="tab"]');
  click("People forget", "summary");
  expect(control("People forget", "summary")?.textContent).toContain("Unreviewed");
  expect(container.querySelector("details[open] blockquote")?.textContent).toBe("I forgot to reopen the queue.");
  expect(container.querySelector("details[open] figcaption")?.textContent).toBe("Trial interview · Captured 2026-12-12");
  expect(control("A reminder doubles", "summary")?.textContent).toContain("Unsupported");
  expect(container.querySelector('[aria-label="Gaps"]')?.textContent).toContain("Measure repeat visits.");
  expect(container.querySelector('[aria-label="Sources"]')?.textContent).toContain("Reading notesNote · Excerpt");
  click("Develop claim", "details[open] button");
  expect(onDevelop).toHaveBeenCalledExactlyOnceWith("People forget to return to saved passages.");
  expect(container.textContent).not.toContain("Return visits doubled.");
  expect(control("Reading notes")).toBeUndefined();
  expect(control("Broken origin")).toBeUndefined();
  click("Trial interview");
  expect(openExternalUrl).toHaveBeenCalledExactlyOnceWith("https://example.com/trial");
});

it("shows the counterevidence, exact line and surrounding text and inserts the verdict with the quote", () => {
  const prior = report.claims[0];
  const reason = "The speaker is quoting an assumption they reject.";
  const quote = prior.citations[0].quote;
  const onInsert = vi.fn<(text: string) => void>();
  render({ onInsert, report: { ...report, claims: [{ ...prior, status: "disputed", reason,
    citations: [{ sourceId: "study", quote, review: { verdict: "contradicts", reason } }] }] },
    sources: [{ ...sources[0], kind: "note", startLine: 1, endLine: 3,
      text: "I disagree with this statement.\n" + quote + "\nI always check it." }] });
  click("Evidence", '[role="tab"]');
  click("People forget", "summary");
  expect(container.querySelector("figure")?.textContent).toContain("Contradicts the claim");
  expect(container.querySelector("figcaption")?.textContent).toContain("L2 ·");
  click("Show context", "summary");
  expect(container.querySelector("mark")?.textContent).toBe(quote);
  expect(container.querySelector("figure details")?.textContent).toContain("I always check it.");
  click("Insert full report");
  expect(onInsert.mock.calls[0][0]).toContain("**Contradicts the claim** " + reason);
});

it("inserts the design, checked map, supported evidence and gaps together", () => {
  const onInsert = vi.fn<(markdown: string) => void>();
  render({ onInsert });
  click("Insert full report");
  expect(onInsert).toHaveBeenCalledTimes(1);
  const [[markdown]] = onInsert.mock.calls;
  expect(markdown).toContain(report.markdown);
  const map = /```mermaid\n([\s\S]+?)\n```/.exec(markdown)?.[1];
  expect(map).toBe(report.map);
  expect(renderMermaidSVG(map!)).toContain("Review reminders");
  expect(markdown).toContain("## Evidence");
  expect(markdown).toContain("[Trial interview](<https://example.com/trial>)");
  expect(markdown).toContain("**Unsupported** A reminder doubles");
  expect(markdown).toContain("## Gaps");
  expect(markdown).not.toContain("Return visits doubled");
});

it("keeps unsupported inferences out of research findings and puts reviewer objections before a full draft", () => {
  const onInsert = vi.fn<(markdown: string) => void>();
  const reason = "No raw data was published. This does not rule out a later recount.";
  const text = "No raw data was published.";
  const first = report.claims[0];
  render({ research: true, onInsert, sources: [{ ...sources[0], text }], report: { ...report,
    markdown: "Verification is impossible.",
    claims: [
      { ...first, text, citations: [{ sourceId: "study", quote: text, review: { verdict: "supports", reason: "Direct." } }] },
      { ...first, status: "unsupported", text: "Verification is impossible.",
        citations: [{ sourceId: "study", quote: text, review: { verdict: "partial", reason } }] },
    ],
  } });
  expect(container.querySelector('[role="status"]')?.textContent).toContain(reason);
  click("Append supported findings (1)");
  const finding = onInsert.mock.calls[0][0];
  expect(finding).toContain("https://example.com/trial");
  expect(finding).toContain(text);
  expect(finding).not.toMatch(/impossible|## Evidence|## Idea map/);
  click("Append draft with caveats");
  expect(onInsert.mock.calls[1][0]).toMatch(/^> \*\*Needs review\*\*/);
  expect(onInsert.mock.calls[1][0].split("\n")[0]).toContain(reason);
  click("Evidence", '[role="tab"]');
  expect(control("Append finding with citations")).toBeUndefined();
  expect(control("Append supported findings (1)")).toBeDefined();
});

it("keeps individual insertion next to the evidence when there are multiple supported findings", () => {
  const onInsert = vi.fn();
  const claims = report.claims.map(claim => ({ ...claim, citations: claim.citations.map(citation => ({
    ...citation, review: { verdict: "supports" as const, reason: "Confirmed." },
  })) }));
  render({ research: true, onInsert, report: { ...report, claims }, sources: [{
    ...sources[0], text: claims.map(c => c.citations[0].quote).join(" "),
  }] });
  click("Evidence", '[role="tab"]');
  const buttons = [...container.querySelectorAll("button")].filter(b => b.textContent === "Append finding with citations");
  expect(buttons).toHaveLength(2);
  act(() => buttons[1].click());
  expect(onInsert.mock.calls[0][0]).toContain(claims[1].text);
  expect(onInsert.mock.calls[0][0]).not.toContain(claims[0].text);
  expect(control("Append supported findings (2)")).toBeDefined();
});

it("shows assumptions and proposals in evidence and keeps them out of appended findings", () => {
  const onInsert = vi.fn();
  const sentences = ["The pilot checked two teams.", "We assume one format.", "We should expand."];
  const roles = [undefined, "assumption", "proposal"] as const;
  render({ research: true, onInsert, sources: [{ ...sources[0], text: sentences.join(" ") }], report: {
    ...report, claims: sentences.map((text, i) => ({ text, status: "supported", reason: "", sourceRole: roles[i],
      citations: [{ sourceId: "study", quote: text, review: { verdict: "supports", reason: "Quoted" } }] })),
  } });
  click("Evidence", '[role="tab"]');
  expect(container.textContent).toContain("Assumption");
  expect(container.textContent).toContain("Source proposal");
  expect(container.textContent).not.toContain("Needs review");
  click("Append supported findings (1)");
  expect(onInsert.mock.calls[0][0]).toContain(sentences[0]);
  expect(onInsert.mock.calls[0][0]).not.toMatch(/assume|should/);
});

it("cannot export a historic label without a matching reviewed passage as supported", () => {
  render({ research: true, onInsert: vi.fn() });
  expect(control("Append supported findings")).toBeUndefined();
  expect(control("Append draft with caveats")).toBeDefined();
});

it("keeps preview and stale reports from inserting into the note", () => {
  render();
  expect(control("Insert full report")).toBeUndefined();
  render({ stale: true, onInsert: vi.fn() });
  expect(control("Insert full report")).toBeUndefined();
  expect(container.querySelector('[role="status"]')?.textContent).toContain("Sources changed.");
});

it("keeps unsafe diagram instructions and unchecked report assets out of the preview and note", () => {
  const onInsert = vi.fn<(markdown: string) => void>();
  render({
    onInsert,
    report: {
      ...report,
      map: `${report.map}\n  click N0 href "https://bad.invalid/map"`,
      markdown: `${report.markdown}\n\n![Bad](https://bad.invalid/image)\n\n<img src="https://bad.invalid/other">\n\n[Bad](https://bad.invalid/link)\n\n\`\`\`mermaid\nflowchart TD\n  click N0 href "https://bad.invalid/diagram"\n\`\`\``,
    },
  });
  expect(control("Design", '[role="tab"]')?.getAttribute("aria-selected")).toBe("true");
  click("Map", '[role="tab"]');
  expect(container.querySelector('[role="tabpanel"]:not([hidden])')?.textContent).toContain("Map unavailable.");
  click("Design", '[role="tab"]');
  expect(container.querySelector("[data-design]")?.textContent).toContain("Store the queue on the device.");
  expect(container.querySelector("[data-design]")?.textContent).not.toContain("bad.invalid");
  click("Insert full report");
  const [[markdown]] = onInsert.mock.calls;
  expect(markdown).toContain(report.markdown);
  expect(markdown).not.toContain("mermaid");
  expect(markdown).not.toContain("bad.invalid");
});
