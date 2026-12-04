import type { LensMark } from "../../../lib/agent/lens/types";

const owners = new Map<string, Map<string, Range[]>>();

export function highlightNameFor(mark: LensMark): string {
  if (mark.kind === "backing") return `lens-${mark.verdict}`;
  return `lens-${mark.label}-${mark.certainty}`;
}

function priorityFor(name: string): number {
  if (name === "lens-missing") return 30;
  if (name === "lens-unknown") return 25;
  if (name === "lens-found") return 20;
  if (name.endsWith("-solid")) return 10;
  return 5;
}

function registry(): HighlightRegistry | null {
  const css = typeof globalThis !== "undefined" ? globalThis.CSS : undefined;
  if (!css?.highlights || typeof globalThis.Highlight === "undefined") return null;
  return css.highlights;
}

function rebuild(reg: HighlightRegistry, name: string): void {
  const ranges: Range[] = [];
  for (const ownerRanges of owners.values()) {
    const list = ownerRanges.get(name);
    if (list?.length) ranges.push(...list);
  }
  if (!ranges.length) {
    reg.delete(name);
    return;
  }
  const highlight = new globalThis.Highlight(...ranges);
  if ("priority" in highlight) {
    highlight.priority = priorityFor(name);
  }
  reg.set(name, highlight);
}

/**
 * Replaces every highlight range owned by `ownerId` and rebuilds each affected
 * named `Highlight` in `CSS.highlights`. No-op when `CSS.highlights` is absent.
 */
export function setMarks(ownerId: string, ranges: Map<string, Range[]>): void {
  const affected = new Set<string>();
  const previous = owners.get(ownerId);
  if (previous) {
    for (const name of previous.keys()) affected.add(name);
  }

  const next = new Map<string, Range[]>();
  for (const [name, list] of ranges) {
    if (!list.length) continue;
    next.set(name, [...list]);
    affected.add(name);
  }

  if (next.size) owners.set(ownerId, next);
  else owners.delete(ownerId);

  const reg = registry();
  if (!reg) return;
  for (const name of affected) rebuild(reg, name);
}

/** Removes all ranges owned by `ownerId` and updates `CSS.highlights`. */
export function clearMarks(ownerId: string): void {
  const previous = owners.get(ownerId);
  if (!previous) return;
  const affected = [...previous.keys()];
  owners.delete(ownerId);

  const reg = registry();
  if (!reg) return;
  for (const name of affected) rebuild(reg, name);
}
