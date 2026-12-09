// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { lensMap } from "./map";
import type { LensMark, PositionedMark } from "./types";

const editors: Editor[] = [];
afterEach(() => editors.splice(0).forEach((editor) => editor.destroy()));

function doc(html: string) {
  const editor = new Editor({ extensions: [StarterKit], content: html });
  editors.push(editor);
  return editor.state.doc;
}

function markOver(node: ReturnType<typeof doc>, text: string, mark: Partial<LensMark> & Pick<LensMark, "kind">): PositionedMark {
  let found: PositionedMark | null = null;
  node.descendants((child, pos) => {
    if (found || !child.isTextblock || !child.textContent.includes(text)) return !found;
    const from = pos + 1 + child.textContent.indexOf(text);
    found = { from, to: from + text.length, mark: { block: 0, start: 0, end: 0, certainty: "solid", ...mark } as LensMark };
    return false;
  });
  return found!;
}

describe("lensMap", () => {
  it("lists every heading in order and puts each finding under the heading before it", () => {
    const note = doc("<p>We ship in March.</p><h2>Why</h2><p>Latency spiked.</p><h2>Empty</h2><p>Nothing here.</p><h3>Risks</h3><p>Rollback is untested.</p>");
    const sections = lensMap(note, [
      markOver(note, "Rollback is untested.", { kind: "risk" }),
      markOver(note, "We ship in March.", { kind: "role", role: "main" }),
      markOver(note, "Latency spiked.", { kind: "role", role: "key_fact", certainty: "dotted" }),
    ]);

    expect(sections.map((section) => [section.heading?.text ?? null, section.findings.map((finding) => finding.text)])).toEqual([
      [null, ["We ship in March."]],
      ["Why", ["Latency spiked."]],
      ["Empty", []],
      ["Risks", ["Rollback is untested."]],
    ]);
    expect(sections[3].heading?.level).toBe(3);
    expect(sections[1].findings[0].certainty).toBe("dotted");
  });

  it("makes one finding of a line with a role and a risk, role first", () => {
    const note = doc("<p>Failover loses writes.</p>");
    const risk = markOver(note, "Failover loses writes.", { kind: "risk", certainty: "dotted" });
    const main = markOver(note, "Failover loses writes.", { kind: "role", role: "main" });
    const sections = lensMap(note, [risk, main]);

    expect(sections).toHaveLength(1);
    expect(sections[0].findings).toEqual([
      { from: main.from, to: main.to, kinds: ["main", "risk"], certainty: "solid", text: "Failover loses writes." },
    ]);
  });

  it("leaves out meaning and backing marks and has no opening section when nothing is drawn before the first heading", () => {
    const note = doc("<p>Intro line.</p><h2>Plan</h2><p>Book the room.</p>");
    const sections = lensMap(note, [
      markOver(note, "Intro line.", { kind: "meaning", label: "padding" }),
      markOver(note, "Book the room.", { kind: "role", role: "picked" }),
    ]);
    expect(sections.map((section) => section.heading?.text)).toEqual(["Plan"]);
    expect(sections[0].findings.map((finding) => finding.kinds)).toEqual([["picked"]]);
  });
});
