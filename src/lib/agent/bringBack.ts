import type { Editor } from "@tiptap/core";
import { Fragment, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { closeHistory } from "@tiptap/pm/history";
import { setChangeMeta } from "../../components/editor/AgentChanges";
import { parseDocument } from "./documentTools";
import type { ExternalSource, Moment } from "./ui/externalSource";

/** The source as a Markdown link, or its plain name when it has no address. */
export function sourceLink(source: ExternalSource) {
  const name = [source.key, source.title].filter(Boolean).join(" ").replace(/[[\]]/g, "");
  // Spaces, brackets and angle brackets would end the link early in Markdown.
  const url = source.url?.replace(/[\s()<>]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
  return url ? `[${name}](${url})` : name;
}

const LABELS: Partial<Record<Moment["kind"], string>> = {
  decision: "Decision",
  question: "Open question",
  risk: "Risk",
};

/** One moment as Markdown, carrying where it came from. `quoted` is false when its quote can't be vouched for. */
export function momentMarkdown(source: ExternalSource, moment: Moment, quoted: boolean) {
  const from = sourceLink(source);
  if (moment.kind === "quote" && moment.quote && quoted) {
    const who = [moment.speaker, from, moment.at].filter(Boolean).join(", ");
    return `${moment.quote.split("\n").map((line) => `> ${line}`).join("\n")}\n>\n> — ${who}`;
  }
  return momentLine(moment, from);
}

function momentLine(moment: Moment, from?: string) {
  const owner = moment.owner ? ` (${moment.owner})` : "";
  const label = LABELS[moment.kind];
  const body = `${label ? `**${label}:** ` : ""}${moment.text}${owner}${from ? ` · ${from}` : ""}`;
  return moment.kind === "action" ? `- [ ] ${body}` : `- ${body}`;
}

/** Every moment of the given kinds as one list, with the source named once beneath it. */
export function momentsMarkdown(source: ExternalSource, kinds: Moment["kind"][]) {
  const lines = source.moments.filter((m) => kinds.includes(m.kind)).map((m) => momentLine(m));
  return lines.length ? `${lines.join("\n")}\n\nFrom ${sourceLink(source)}` : "";
}

export type PlaceKind = Moment["kind"] | "link";

export interface PlacementHint {
  kind?: PlaceKind;
  /** Substantive text of the item(s) being placed, without source attribution boilerplate. */
  topic?: string[];
}

interface BlockInfo {
  index: number;
  node: ProseMirrorNode;
  from: number;
  to: number;
  type: string;
  level: number | null;
  text: string;
  empty: boolean;
}

interface SectionInfo {
  heading: BlockInfo | null;
  /** Start of the section's content (the heading itself when present, else first block). */
  from: number;
  /** Insertion point at the end of the section, before trailing empty paragraphs. */
  endPos: number;
  /** Blocks belonging directly to this section scope. */
  blocks: BlockInfo[];
}

const SECTION_HEADINGS: Partial<Record<PlaceKind, RegExp>> = {
  decision: /\b(decisions?|decided|resolutions?|settled|agreements?)\b/i,
  action: /\b(actions?|action items?|next steps?|to[- ]?dos?|tasks?|follow[- ]?ups?)\b/i,
  question: /\b(open questions?|questions?|unresolved|unknowns?|open items?|open issues?|tbd)\b/i,
  risk: /\b(risks?|threats?|security|concerns?|caveats?|mitigations?|watchouts?)\b/i,
  change: /\b(changes?|changelog|updates?|what changed)\b/i,
  link: /\b(sources?|references?|links?|related|meetings?)\b/i,
};

const STOPWORDS = new Set([
  "the", "and", "for", "that", "this", "with", "from", "are", "was", "were", "been",
  "have", "has", "had", "not", "but", "what", "when", "where", "who", "which", "will",
  "would", "could", "should", "can", "may", "might", "into", "onto", "upon", "about",
  "than", "then", "them", "they", "their", "there", "here", "your", "our", "out", "all",
  "any", "some", "such", "only", "also", "just", "like", "yeah", "mean", "think", "going",
  "make", "makes", "made", "need", "needs", "want", "wants", "use", "using", "used",
  "work", "working", "open", "still", "note", "notes", "next", "first", "same", "other",
  "more", "most", "very", "much", "pretty", "literally", "particular", "rather", "instead",
  "via", "able", "else", "decision", "decisions", "action", "actions", "question",
  "questions", "risk", "risks", "quote", "change",
]);

const SHORT_DOMAIN_TOKEN = /^(?:[a-z]\d|\d[a-z]|\d+|js|ts|ui|ux|ai|ml|db|pr|ci|cd|os|qa|id|ip)$/i;

function stem(word: string): string {
  if (word.length <= 4) return word;
  if (word.endsWith("ing") && word.length > 5) {
    const base = word.slice(0, -3);
    return /(.)\1$/.test(base) && !/[lsz]$/.test(base) ? base.slice(0, -1) : base;
  }
  if (word.endsWith("ed") && word.length > 5) {
    const base = word.slice(0, -2);
    return /(.)\1$/.test(base) && !/[lsz]$/.test(base) ? base.slice(0, -1) : base;
  }
  if (word.endsWith("ies") && word.length > 5) return `${word.slice(0, -3)}y`;
  if (word.endsWith("es") && word.length > 5 && /(?:sh|ch|x|z|ss)es$/.test(word)) return word.slice(0, -2);
  if (word.endsWith("s") && !word.endsWith("ss") && word.length > 4) return word.slice(0, -1);
  return word;
}

function tokensOf(text: string): Set<string> {
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const out = new Set<string>();
  for (const raw of words) {
    if (STOPWORDS.has(raw)) continue;
    if (raw.length >= 3 || SHORT_DOMAIN_TOKEN.test(raw)) out.add(stem(raw));
  }
  return out;
}

function isEmptyParagraph(node: ProseMirrorNode): boolean {
  return (
    node.type.name === "paragraph" &&
    node.childCount === 0 &&
    node.textContent.replace(/\u00a0/g, "").trim() === ""
  );
}

function documentBlocks(doc: ProseMirrorNode): BlockInfo[] {
  const blocks: BlockInfo[] = [];
  doc.forEach((node, offset, index) => {
    blocks.push({
      index,
      node,
      from: offset,
      to: offset + node.nodeSize,
      type: node.type.name,
      level: node.type.name === "heading" ? Number(node.attrs.level ?? 1) : null,
      text: node.textContent,
      empty: isEmptyParagraph(node),
    });
  });
  return blocks;
}

/** Trim trailing empty paragraphs from a slice of blocks to find where content ends. */
function contentEndPos(blocks: BlockInfo[], fallbackPos: number): number {
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (!blocks[i].empty) return blocks[i].to;
  }
  return fallbackPos;
}

/**
 * Sections of the note. A lone leading H1 is the note's title rather than a
 * section competing with `##` subheadings; the blocks between it and the first
 * subheading form the opening section.
 */
function documentSections(blocks: BlockInfo[], docSize: number): SectionInfo[] {
  if (!blocks.length) return [];
  const headings = blocks.filter((b) => b.type === "heading");
  const titleHeading =
    headings.length > 1 &&
    headings[0].level === 1 &&
    headings.slice(1).every((h) => (h.level ?? 2) > 1)
      ? headings[0]
      : headings.length === 1 && headings[0].level === 1 && headings[0].index <= 1
        ? headings[0]
        : null;

  const sections: SectionInfo[] = [];
  const sectionHeadings = headings.filter((h) => h !== titleHeading);

  // Opening prose after frontmatter / H1 title and before the first section heading.
  const preambleStartIdx = titleHeading
    ? titleHeading.index + 1
    : blocks[0]?.type === "frontmatter"
      ? 1
      : 0;
  const firstHeadingIdx = sectionHeadings[0]?.index ?? blocks.length;
  if (preambleStartIdx < firstHeadingIdx) {
    const slice = blocks.slice(preambleStartIdx, firstHeadingIdx);
    const nonEmpty = slice.filter((b) => !b.empty);
    if (nonEmpty.length) {
      sections.push({
        heading: null,
        from: slice[0].from,
        endPos: contentEndPos(slice, slice[0].from),
        blocks: slice,
      });
    }
  }

  for (let i = 0; i < sectionHeadings.length; i++) {
    const h = sectionHeadings[i];
    const level = h.level ?? 2;
    let endIdx = blocks.length;
    for (let j = i + 1; j < sectionHeadings.length; j++) {
      if ((sectionHeadings[j].level ?? 2) <= level) {
        endIdx = sectionHeadings[j].index;
        break;
      }
    }
    const slice = blocks.slice(h.index, endIdx);
    sections.push({
      heading: h,
      from: h.from,
      endPos: contentEndPos(slice, h.to),
      blocks: slice,
    });
  }
  if (!sections.length && titleHeading) {
    sections.push({
      heading: null,
      from: titleHeading.to,
      endPos: contentEndPos(blocks, Math.min(titleHeading.to, docSize)),
      blocks: blocks.slice(titleHeading.index + 1),
    });
  }
  return sections;
}

/** Core wording of a list item or moment, stripped of labels and trailing source links. */
function coreText(raw: string): string {
  return raw
    .replace(/^(?:Decision|Open question|Risk):\s*/i, "")
    .replace(/\s*·\s*[^\n]+$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function inferHint(parsed: ProseMirrorNode, hint?: PlacementHint): Required<PlacementHint> {
  let kind: PlaceKind | undefined = hint?.kind;
  const first = parsed.firstChild;
  if (!kind && first) {
    if (first.type.name === "taskList") kind = "action";
    else if (first.type.name === "blockquote") kind = "quote";
    else if (first.type.name === "bulletList") {
      const text = first.firstChild?.textContent.trim() ?? "";
      if (/^Decision:/i.test(text)) kind = "decision";
      else if (/^Open question:/i.test(text)) kind = "question";
      else if (/^Risk:/i.test(text)) kind = "risk";
      else kind = "change";
    } else if (
      first.type.name === "paragraph" &&
      parsed.childCount === 1 &&
      first.childCount === 1 &&
      first.firstChild?.marks.some((m) => m.type.name === "link")
    ) {
      kind = "link";
    }
  }
  const topics: string[] = [...(hint?.topic ?? [])].filter(Boolean);
  if (!topics.length) {
    parsed.forEach((node) => {
      if (node.type.name === "paragraph" && /^From\s+/i.test(node.textContent.trim())) return;
      if (node.type.name === "bulletList" || node.type.name === "taskList") {
        node.forEach((item) => topics.push(coreText(item.textContent)));
      } else {
        topics.push(coreText(node.textContent));
      }
    });
  }
  return { kind: kind ?? "change", topic: topics };
}

function scoreSections(sections: SectionInfo[], queryTokens: Set<string>) {
  if (!queryTokens.size || !sections.length) return [];
  const sectionTokens = sections.map((sec) => ({
    heading: sec.heading ? tokensOf(sec.heading.text) : new Set<string>(),
    all: tokensOf(sec.blocks.map((b) => b.text).join(" ")),
  }));
  const df = new Map<string, number>();
  for (const token of queryTokens) {
    let count = 0;
    for (const sec of sectionTokens) if (sec.all.has(token)) count++;
    if (count > 0) df.set(token, count);
  }
  const total = sections.length;
  return sections.map((section, idx) => {
    const { heading, all } = sectionTokens[idx];
    let score = 0;
    let matched = 0;
    let headingMatched = 0;
    for (const token of queryTokens) {
      if (!all.has(token)) continue;
      matched++;
      const weight = 1 + Math.log((total + 1) / (df.get(token) ?? 1));
      const inHeading = heading.has(token);
      if (inHeading) headingMatched++;
      score += inHeading ? weight * 1.6 : weight;
    }
    return { section, score, matched, headingMatched };
  });
}

function bestBlockAfterPos(section: SectionInfo, queryTokens: Set<string>, expectedListType: string | null): number {
  const trailingBlock = [...section.blocks].reverse().find((b) => !b.empty);
  if (expectedListType && trailingBlock?.type === expectedListType) {
    return section.endPos;
  }
  let bestIdx = -1;
  let bestScore = 0;
  for (let i = 0; i < section.blocks.length; i++) {
    const block = section.blocks[i];
    if (block.empty || block.type === "heading" || block.type === "frontmatter") continue;
    const bt = tokensOf(block.text);
    let hits = 0;
    for (const token of queryTokens) if (bt.has(token)) hits++;
    if (hits > bestScore) {
      bestScore = hits;
      bestIdx = i;
    }
  }
  if (bestScore < 2 || bestIdx < 0) return section.endPos;
  // If a compatible list already sits right under the matching paragraph, join it.
  let pos = section.blocks[bestIdx].to;
  const next = section.blocks[bestIdx + 1];
  if (expectedListType && next && next.type === expectedListType) {
    pos = next.to;
  }
  return pos;
}

/** Remove list items whose core text already lives in the target range `[from, to]`. */
function deduplicateContent(
  doc: ProseMirrorNode,
  content: Fragment,
  from: number,
  to: number,
): { fragment: Fragment; existingPos: number | null } {
  const first = content.firstChild;
  if (!first || (first.type.name !== "bulletList" && first.type.name !== "taskList")) {
    return { fragment: content, existingPos: null };
  }
  const normalizedRange = doc.textBetween(Math.max(0, from), Math.min(doc.content.size, to), "\n").toLowerCase().replace(/\s+/g, " ");
  const kept: ProseMirrorNode[] = [];
  let firstDuplicateCore: string | null = null;
  first.forEach((item) => {
    const core = coreText(item.textContent).toLowerCase();
    if (core.length >= 12 && normalizedRange.includes(core)) {
      if (!firstDuplicateCore) firstDuplicateCore = core;
    } else {
      kept.push(item);
    }
  });
  if (kept.length === first.childCount) return { fragment: content, existingPos: null };
  if (!kept.length) {
    let existingPos: number | null = null;
    if (firstDuplicateCore) {
      doc.nodesBetween(Math.max(0, from), Math.min(doc.content.size, to), (node, pos) => {
        if (existingPos !== null || !node.isTextblock) return;
        if (node.textContent.toLowerCase().replace(/\s+/g, " ").includes(firstDuplicateCore!)) {
          existingPos = pos + 1;
        }
      });
    }
    return { fragment: Fragment.empty, existingPos };
  }
  const rebuiltList = first.type.create(first.attrs, kept);
  const nodes: ProseMirrorNode[] = [rebuiltList];
  for (let i = 1; i < content.childCount; i++) nodes.push(content.child(i));
  return { fragment: Fragment.fromArray(nodes), existingPos: null };
}

function caretAtEnd(doc: ProseMirrorNode, from: number, to: number): { from: number; to: number } {
  let pos = Math.min(to, doc.content.size);
  doc.nodesBetween(Math.max(0, from), Math.min(to, doc.content.size), (node, nodePos) => {
    if (node.isTextblock) pos = nodePos + node.nodeSize - 1;
  });
  return { from: pos, to: pos };
}

interface LastInsertion {
  doc: ProseMirrorNode;
  selFrom: number;
  selTo: number;
  afterTo: number | null;
  endPos: number;
}
const lastInsertions = new WeakMap<Editor, LastInsertion>();

/** Whether the editor's selection is sitting untouched in frontmatter, the note's H1 title, or a trailing empty line. */
function isDefaultCursor(doc: ProseMirrorNode, blocks: BlockInfo[], selPos: number): boolean {
  if (!blocks.length) return true;
  const clamped = Math.min(Math.max(0, selPos), doc.content.size);
  const block = blocks.find((b) => clamped >= b.from && clamped <= b.to);
  if (!block) return true;
  if (block.type === "frontmatter") return true;
  if (block.empty && block.index === blocks.length - 1) return true;
  // Opening H1 title when there are blocks beneath it: default position after setContent.
  const firstContentIdx = blocks[0]?.type === "frontmatter" ? 1 : 0;
  if (
    block.index === firstContentIdx &&
    block.type === "heading" &&
    block.level === 1 &&
    blocks.slice(block.index + 1).some((b) => !b.empty)
  ) {
    return true;
  }
  return false;
}

/**
 * Places brought-back Markdown into the note where it belongs—after an attached
 * selection when the writer highlighted one, into a matching section or list
 * (`## Decisions`, `## Action items`, `## Open questions`, `## Risks`) or
 * topically related section when the note has structure, or after the writer's
 * block—advancing cleanly across consecutive clicks as one atomic undo step.
 */
export function insertIntoNote(
  editor: Editor,
  markdown: string,
  after: { to: number } | null,
  hint?: PlacementHint,
): number {
  const { state } = editor;
  const { doc } = state;
  const parsed = parseDocument(editor, markdown);
  const rawContent = parsed.content;
  if (!rawContent.size) return Math.min(state.selection.to, doc.content.size);

  const blocks = documentBlocks(doc);
  const nonEmptyBlocks = blocks.filter((b) => !b.empty && b.type !== "frontmatter");

  // Completely empty note (only StarterKit's empty paragraph): replace that empty paragraph cleanly.
  if (!nonEmptyBlocks.length) {
    const replaceFrom = blocks[0]?.type === "frontmatter" ? blocks[0].to : 0;
    const tr = closeHistory(state.tr).replaceWith(replaceFrom, doc.content.size, rawContent);
    const arrival = { from: replaceFrom, to: replaceFrom + rawContent.size };
    const caret = caretAtEnd(tr.doc, arrival.from, arrival.to);
    editor.view.dispatch(
      setChangeMeta(tr, { source: "agent", presence: { agent: caret }, arrival: [arrival] }),
    );
    editor.view.dispatch(closeHistory(editor.state.tr).setMeta("addToHistory", false));
    lastInsertions.set(editor, {
      doc: editor.state.doc,
      selFrom: editor.state.selection.from,
      selTo: editor.state.selection.to,
      afterTo: after?.to ?? null,
      endPos: arrival.to,
    });
    return Math.min(arrival.from + 1, editor.state.doc.content.size);
  }

  const resolved = inferHint(parsed, hint);
  const queryTokens = tokensOf(resolved.topic.join(" "));
  const sections = documentSections(blocks, doc.content.size);
  const previous = lastInsertions.get(editor);
  const chained =
    previous &&
    previous.doc.eq(doc) &&
    previous.selFrom === state.selection.from &&
    previous.selTo === state.selection.to &&
    previous.afterTo === (after?.to ?? null)
      ? previous
      : null;

  let targetPos: number;
  let dedupeScope: { from: number; to: number } = { from: 0, to: doc.content.size };

  if (after) {
    // 1. Explicit passage highlighted by the writer.
    if (chained) {
      targetPos = Math.min(chained.endPos, doc.content.size);
    } else {
      const at = Math.min(after.to, doc.content.size);
      const $at = doc.resolve(at);
      targetPos = $at.depth ? $at.after(1) : doc.content.size;
    }
  } else {
    // 2. Dedicated section heading matching this kind of item (e.g. ## Decisions, ## Action items).
    const kindPattern = SECTION_HEADINGS[resolved.kind];
    const kindMatches = kindPattern
      ? sections.filter((s) => s.heading && kindPattern.test(s.heading.text))
      : [];

    if (kindMatches.length === 1) {
      targetPos = kindMatches[0].endPos;
      dedupeScope = { from: kindMatches[0].from, to: kindMatches[0].endPos };
    } else if (kindMatches.length > 1) {
      const scored = scoreSections(kindMatches, queryTokens).sort((a, b) => b.score - a.score);
      const chosen = scored[0].section;
      targetPos = chosen.endPos;
      dedupeScope = { from: chosen.from, to: chosen.endPos };
    } else {
      // 3. Topical section / passage match across the note.
      const scored = scoreSections(sections, queryTokens)
        .filter((entry) => entry.matched >= 2 || entry.headingMatched >= 1)
        .sort((a, b) => b.score - a.score || (b.section.heading?.level ?? 0) - (a.section.heading?.level ?? 0));

      if (scored.length > 0) {
        const chosen = scored[0].section;
        dedupeScope = { from: chosen.from, to: chosen.endPos };
        const firstType = rawContent.firstChild?.type.name ?? null;
        const listType = firstType === "bulletList" || firstType === "taskList" ? firstType : null;
        targetPos = bestBlockAfterPos(chosen, queryTokens, listType);
      } else if (chained) {
        // 4a. Consecutive clicks from the same cursor position stay in forward order.
        targetPos = Math.min(chained.endPos, doc.content.size);
      } else if (!isDefaultCursor(doc, blocks, state.selection.to)) {
        // 4b. Writer placed their cursor inside a body block of the note.
        const at = Math.min(state.selection.to, doc.content.size);
        const $at = doc.resolve(at);
        targetPos = $at.depth ? $at.after(1) : contentEndPos(blocks, doc.content.size);
      } else if (resolved.kind === "action") {
        // 4c. Action item in an unstructured note with an existing task list.
        const taskLists = blocks.filter((b) => b.type === "taskList");
        targetPos = taskLists.length ? taskLists[taskLists.length - 1].to : contentEndPos(blocks, doc.content.size);
      } else {
        // 4d. Cursor untouched at the title: append cleanly at the end of the note, not under # Title.
        targetPos = contentEndPos(blocks, doc.content.size);
      }
    }
  }

  const { fragment: content, existingPos } = deduplicateContent(doc, rawContent, dedupeScope.from, dedupeScope.to);
  if (!content.size) {
    return existingPos ?? Math.min(targetPos, doc.content.size);
  }

  const first = content.firstChild!;
  const prevBlock = blocks.find((b) => b.to === targetPos && b.from >= dedupeScope.from);
  const canMergeIntoPrevList =
    !!prevBlock &&
    (first.type.name === "taskList" || first.type.name === "bulletList") &&
    prevBlock.type === first.type.name;

  const tr = closeHistory(state.tr);
  let arrival: { from: number; to: number };
  let nextEndPos: number;

  if (canMergeIntoPrevList && prevBlock) {
    const insertItemsAt = prevBlock.to - 1;
    tr.insert(insertItemsAt, first.content);
    let end = prevBlock.to + first.content.size;
    if (content.childCount > 1) {
      const rest: ProseMirrorNode[] = [];
      for (let i = 1; i < content.childCount; i++) rest.push(content.child(i));
      const restFragment = Fragment.fromArray(rest);
      tr.insert(end, restFragment);
      end += restFragment.size;
    }
    arrival = { from: insertItemsAt, to: end };
    nextEndPos = end;
  } else {
    tr.insert(targetPos, content);
    arrival = { from: targetPos, to: targetPos + content.size };
    nextEndPos = arrival.to;
  }

  const caret = caretAtEnd(tr.doc, arrival.from, arrival.to);
  editor.view.dispatch(
    setChangeMeta(tr, {
      source: "agent",
      presence: { agent: caret },
      arrival: [arrival],
    }),
  );
  editor.view.dispatch(closeHistory(editor.state.tr).setMeta("addToHistory", false));

  lastInsertions.set(editor, {
    doc: editor.state.doc,
    selFrom: editor.state.selection.from,
    selTo: editor.state.selection.to,
    afterTo: after?.to ?? null,
    endPos: nextEndPos,
  });

  return Math.min(arrival.from + 1, Math.max(0, editor.state.doc.content.size - 1));
}
