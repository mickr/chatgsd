import type { SemanticMatch } from "../services/semantic";

/** Lines as the app shows them: `L12–19`, or `L12` for one line. */
export const lineBadge = (start: number, end: number) => (end > start ? `L${start}–${end}` : `L${start}`);

/** Where a passage is and what it says: `Project · § Section · L12–19 · snippet`, leaving out what it lacks. */
export function passageSubtitle(match: SemanticMatch, place: string | null = null): string {
  return [place, match.section && `§ ${match.section}`, lineBadge(match.startLine, match.endLine), match.snippet]
    .filter(Boolean)
    .join(" · ");
}

/** The best passage of each file from `source`, in rank order. */
export function bestPassages(passages: SemanticMatch[], source: SemanticMatch["source"]): Map<string, SemanticMatch> {
  const best = new Map<string, SemanticMatch>();
  for (const match of passages) if (match.source === source && !best.has(match.docId)) best.set(match.docId, match);
  return best;
}
