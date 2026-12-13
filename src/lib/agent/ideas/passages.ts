import { contentTerms } from "../provenance";
import type { IdeaReport } from "./types";

const SOURCE_BUDGET = 1600;
const PASSAGE_SIZE = 480;

// The enclosing section can be many paragraphs away from the cited sentence.
export function citationSection(text: string, offset: number) {
  let section: string | undefined;
  for (const heading of text.matchAll(/^(#{1,6})[ \t]+([^\r\n]{1,180})/gm)) {
    if (heading.index! > offset) break;
    section = heading[1].length === 1 ? undefined : heading[2].split("[¶]")[0].trim();
  }
  return section;
}

// Keep offsets into the original capture. A quote must never straddle two search results.
function passages(text: string) {
  const spans: { start: number; end: number; heading: string }[] = [];
  let heading = "";
  let start = 0;
  let end = 0;
  const flush = () => {
    if (end > start) spans.push({ start, end, heading });
    start = end;
    heading = "";
  };
  for (const line of text.matchAll(/[^\r\n]+/gu)) {
    const title = /^#{1,6}\s+(.+)/u.exec(line[0]);
    const offset = line.index!;
    if (title || offset + line[0].length - start > PASSAGE_SIZE) flush();
    if (title) heading = title[1].split("[")[0];
    if (start === end) start = offset;
    end = offset + line[0].length;
    while (end - start > PASSAGE_SIZE) {
      const prefix = text.slice(start, start + PASSAGE_SIZE).replace(/[\uD800-\uDBFF]$/, "");
      const sentence = prefix.lastIndexOf(". ") + 1;
      const space = prefix.lastIndexOf(" ");
      const length = sentence > PASSAGE_SIZE / 2 ? sentence : space > PASSAGE_SIZE / 2 ? space : prefix.length;
      spans.push({ start, end: start + length, heading });
      start += length;
      heading = "";
    }
  }
  flush();
  return spans;
}

const sentences = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "sentence" }) : null;
const standaloneImage = /^[ \t]*(?:[-*+] *)?!\[[^\]\n]*\]\([^\n]*\)[ \t]*$/gm;

// Use exact text offsets. A short heading, including a numeric result, often
// qualifies the sentence that follows it.
export function researchExcerpts(text: string) {
  const excerpts: string[] = [];
  for (const { start, end } of passages(text)) {
    for (const part of text.slice(start, end).split(standaloneImage)) {
      const block = part.trim();
      if (!block) continue;
      if (!sentences) {
        excerpts.push(block);
        continue;
      }
      let from = 0;
      for (const { index, segment } of sentences.segment(block)) {
        const to = index + segment.length;
        const excerpt = block.slice(from, to).trim();
        if (to < block.length && (excerpt.length < 36 || /^#{1,6}[^\n]*$/.test(excerpt))) continue;
        from = to;
        if (excerpt) excerpts.push(excerpt);
      }
    }
  }
  return excerpts;
}

export function passageSearch(idea: string, focus: string, report?: IdeaReport) {
  const weights = new Map<string, number>();
  const wantsPercent = /%|\bpercent(?:age)?s?\b/i.test(idea + " " + focus);
  const review = report ? [report.title, ...report.claims.map(c => c.text), ...report.gaps].join(" ") : "";
  for (const [text, weight] of [[review, 1], [idea, 4], [focus, 6]] as const) {
    for (const term of contentTerms(text)) weights.set(term, weight);
  }
  function score(text: string) {
    let total = 0;
    for (const term of contentTerms(text)) total += weights.get(term) ?? 0;
    return total;
  }
  return (text: string, researchPage = false) => {
    if (text.length <= SOURCE_BUDGET) return { passages: [text], partial: false, score: score(text) };
    const ranked = passages(text).map(({ start, end, heading }, index, spans) => {
      const body = text.slice(start, end).trim();
      // A long first paragraph can put the heading in its own span.
      const title = heading || spans[index - 1]?.heading || "";
      // A product name repeated in image filenames can crowd out actual prose.
      const content = researchPage
        ? body.replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, (link, label) => link.startsWith("!") ? "" : label)
        : body;
      // Word indexing omits symbols and short numbers such as 8%.
      const matchesUnit = researchPage && wantsPercent && /\d\s*(?:%|percent\b)/i.test(content);
      return { body, score: score(content) + 2 * score(title) + (matchesUnit ? 8 : 0) };
    }).sort((a, b) => b.score - a.score);
    const selected = new Set<string>();
    let remaining = SOURCE_BUDGET;
    for (const { body } of ranked) {
      if (!body || body.length > remaining || selected.has(body)) continue;
      selected.add(body);
      remaining -= body.length;
      if (selected.size === 6) break;
    }
    return { passages: [...selected], partial: true, score: ranked[0]?.score ?? 0 };
  };
}
