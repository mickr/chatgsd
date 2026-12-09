import type { Node as PMNode } from "@tiptap/pm/model";
import type { LensRole, PositionedMark } from "./types";

export type FindingKind = LensRole | "risk";

const KIND_ORDER: readonly FindingKind[] = ["main", "cornerstone", "key_fact", "picked", "risk"];

export interface MapFinding {
  from: number;
  to: number;
  kinds: FindingKind[];
  certainty: "solid" | "dotted";
  text: string;
}

export interface MapHeading {
  pos: number;
  level: number;
  text: string;
}

export interface MapSection {
  heading: MapHeading | null;
  findings: MapFinding[];
}

/**
 * The note as the map shows it: every heading in order, with the role and
 * risk marks drawn under it, one finding per line. Lines before the first
 * heading form a section only when something is drawn there.
 */
export function lensMap(doc: PMNode, marks: readonly PositionedMark[]): MapSection[] {
  const byLine = new Map<string, MapFinding>();
  for (const { from, to, mark } of marks) {
    if (mark.kind !== "role" && mark.kind !== "risk") continue;
    const key = `${from}:${to}`;
    const finding =
      byLine.get(key) ??
      byLine.set(key, { from, to, kinds: [], certainty: "dotted", text: doc.textBetween(from, to, " ") }).get(key)!;
    const kind = mark.kind === "risk" ? "risk" : mark.role;
    if (!finding.kinds.includes(kind)) finding.kinds.push(kind);
    if (mark.certainty === "solid") finding.certainty = "solid";
  }
  const findings = [...byLine.values()].sort((a, b) => a.from - b.from);
  for (const finding of findings) finding.kinds.sort((a, b) => KIND_ORDER.indexOf(a) - KIND_ORDER.indexOf(b));

  const sections: MapSection[] = [{ heading: null, findings: [] }];
  doc.descendants((node, pos) => {
    if (node.type.spec.code) return false;
    if (node.type.name !== "heading") return true;
    const text = node.textContent.trim();
    if (text) sections.push({ heading: { pos, level: node.attrs.level, text }, findings: [] });
    return false;
  });
  let section = 0;
  for (const finding of findings) {
    while (section + 1 < sections.length && sections[section + 1].heading!.pos < finding.from) section++;
    sections[section].findings.push(finding);
  }
  return sections[0].findings.length ? sections : sections.slice(1);
}
