import type { Node as PMNode } from "@tiptap/pm/model";
import { z } from "zod";

const text = (max: number) => z.string().min(1).max(max);
const quote = text(1200);
export const noteViewProps = z.object({
  heading: text(300),
  kind: z.enum(["checks", "passages"]),
  choices: z.array(z.object({ label: text(100), quote })).max(6),
});
export type NoteViewRequest = z.infer<typeof noteViewProps>;
export type NoteViewData =
  | { kind: "checks"; columns: string[]; rows: string[][] }
  | { kind: "passages"; choices: NoteViewRequest["choices"] };
type Block = { node: PMNode; pos: number };

/** The top-level blocks under the one heading with this text, or null if it isn't unique. */
export function noteSection(doc: PMNode, heading: string) {
  const blocks: Block[] = [];
  doc.forEach((node, pos) => blocks.push({ node, pos }));
  const headings = blocks.filter(
    ({ node }) => node.type.name === "heading" && node.textContent === heading,
  );
  if (headings.length !== 1) return null;
  const [anchor] = headings;
  const blocksBelow: Block[] = [];
  for (const block of blocks.slice(blocks.indexOf(anchor) + 1)) {
    if (
      block.node.type.name === "heading" &&
      block.node.attrs.level <= anchor.node.attrs.level
    )
      break;
    blocksBelow.push(block);
  }
  return { heading: anchor, blocks: blocksBelow };
}

/** The block holding `quote` exactly once, when no other block in the section holds it. */
export function quotedBlock(blocks: Block[], quote: string) {
  const matches = blocks.filter(
    ({ node }) => node.isTextblock && node.textContent.includes(quote),
  );
  if (matches.length !== 1) return null;
  const { textContent } = matches[0].node;
  return textContent.indexOf(quote) === textContent.lastIndexOf(quote)
    ? matches[0]
    : null;
}

export function resolveNoteView(
  doc: PMNode,
  request: NoteViewRequest,
): { pos: number; anchor: PMNode; data: NoteViewData } | null {
  const found = noteSection(doc, request.heading);
  if (!found) return null;
  const { heading, blocks: section } = found;
  if (request.kind === "checks") {
    const tables = section.filter(({ node }) => node.type.name === "table");
    if (tables.length !== 1) return null;
    const { node, pos } = tables[0];
    const cells: string[][] = [];
    node.forEach((row) => {
      const values: string[] = [];
      row.forEach((cell) => values.push(cell.textContent.trim()));
      cells.push(values);
    });
    const [columns, ...rows] = cells;
    if (
      !columns ||
      columns.length < 2 ||
      new Set(columns).size !== columns.length ||
      columns.some((c) => !c) ||
      !rows.length ||
      !rows.every(
        (row) =>
          row.length === columns.length &&
          row[0] &&
          row.slice(1).every((v) => /^(pass|fail)$/i.test(v)),
      )
    )
      return null;
    return {
      pos: pos + node.nodeSize,
      anchor: node,
      data: { kind: "checks", columns, rows },
    };
  }
  if (
    request.choices.length < 2 ||
    new Set(request.choices.map((c) => c.quote)).size !== request.choices.length
  )
    return null;
  // Every quote must still occur exactly once in the section; the view sits after the last.
  let pos = 0;
  for (const { quote } of request.choices) {
    const block = quotedBlock(section, quote);
    if (!block) return null;
    pos = Math.max(pos, block.pos + block.node.nodeSize);
  }
  return {
    pos,
    anchor: heading.node,
    data: { kind: "passages", choices: request.choices },
  };
}

export const noteFindingsProps = z.object({
  findings: z
    .array(
      z.object({
        claim: text(400),
        quote: quote.nullable(),
        source: z
          .object({
            path: text(500),
            line: z.number().int().positive().nullable(),
            excerpt: text(2000),
          })
          .nullable(),
      }),
    )
    .min(1)
    .max(12),
});
export type NoteFindings = z.infer<typeof noteFindingsProps>;

/** Where the one text block holding `quote` starts, or null if no block or several hold it. */
export function quoteInNote(doc: PMNode, quote: string) {
  const blocks: Block[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    blocks.push({ node, pos });
    return false;
  });
  return quotedBlock(blocks, quote)?.pos ?? null;
}
