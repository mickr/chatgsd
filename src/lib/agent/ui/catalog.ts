import { defineCatalog } from "@json-render/core";
import { schema } from "@json-render/react/schema";
import { z } from "zod";

import { externalSourceProps } from "./externalSource";
import { noteFindingsProps, noteViewProps } from "./noteView";

const tone = z.enum(["info", "warning", "success"]);

/**
 * The UI vocabulary the agent may use: display blocks for replies and inputs for
 * ask_user forms. The registry in components/agent/ui renders each type, and
 * the guide below is generated from these definitions so the two can't drift.
 */
export const componentDefinitions = {
  Stack: {
    props: z.object({
      direction: z.enum(["vertical", "horizontal"]).nullable(),
      gap: z.enum(["sm", "md", "lg"]).nullable(),
    }),
    slots: ["default"],
    description: "Groups child blocks in a column (default) or a row.",
  },
  Card: {
    props: z.object({ title: z.string().nullable() }),
    slots: ["default"],
    description: "A bordered group with an optional title.",
  },
  Heading: {
    props: z.object({ text: z.string() }),
    description: "A short section heading.",
  },
  Text: {
    props: z.object({
      text: z.string(),
      tone: z.enum(["default", "muted"]).nullable(),
    }),
    description: "A paragraph of plain text.",
  },
  List: {
    props: z.object({
      items: z.array(z.string()),
      ordered: z.boolean().nullable(),
    }),
    description: "A bulleted or numbered list of short items.",
  },
  Table: {
    props: z.object({
      columns: z.array(z.string()),
      rows: z.array(z.array(z.string())),
    }),
    description: "Compare a few items side by side. Keep it to 2 to 4 columns.",
  },
  KeyValue: {
    props: z.object({
      items: z.array(z.object({ label: z.string(), value: z.string() })),
    }),
    description: "Labelled facts about one thing (dates, owners, totals).",
  },
  Checklist: {
    props: z.object({
      items: z.array(z.object({ label: z.string(), done: z.boolean() })),
    }),
    description: "Read-only status of tasks or steps.",
  },
  Callout: {
    props: z.object({
      tone,
      title: z.string().nullable(),
      text: z.string(),
    }),
    description: "Highlight a conflict, risk or confirmation.",
  },
  NoteView: {
    props: noteViewProps,
    description: "A reading view for one uniquely named Markdown section of the active note. checks reads a real Pass/Fail table with implementation names in column one. passages compares 2–6 exact quotes in that section; each label names the variant and each quote includes the actual observation. Quotes copy visible text exactly, without Markdown delimiters. Use choices: [] for checks.",
  },
  NoteFindings: {
    props: noteFindingsProps,
    description: "What the active note settles about a question, one finding per claim. quote copies the note's visible text when it settles the claim. source cites a file you read in this conversation: its path, line (or null), and excerpt copied exactly from what your read returned. Leave both null for a claim that stays open.",
  },
  ExternalSource: {
    props: externalSourceProps,
    description: "Something you read or made outside the note (a meeting, pull request, ticket, document or page) and the moments in it that matter to the note. title, key and url are copied from the tool result that returned it. Each moment says in text what it means for the writer; quote copies the result's own words exactly, with speaker and at (a timestamp or line) when the source has them; owner names who an action falls to. Use null for anything the source doesn't give. The writer adds the link, a moment, or all decisions or actions to the note from the card.",
  },
  NoteLink: {
    props: z.object({
      id: z.string(),
      title: z.string(),
      detail: z.string().nullable(),
    }),
    description:
      "A link to another note or a project file by ID (from list_notes, search_notes, read_notes, list_projects or search_projects). Clicking opens it.",
  },
  WritingSuggestion: {
    props: z.object({ id: z.string() }),
    description:
      "An existing writing offer with its grounded passage and native actions: accept or edit a rewrite, answer a question, inspect sources, preview or apply a paragraph move, and Add to chat. Use only the id returned by offer_writing_help. The application owns these actions; inventing an id cannot create an offer.",
  },
  TraceStep: {
    props: z.object({
      offerId: z.string().nullable(),
      step: z.number().int().min(1),
    }),
    description:
      "One grounded step (1-based) of an argument trace from offer_writing_help, with its note or conversation link, role badge, and correction control. Pass offerId when used in a chat reply spec; null inside offer_writing_help's own view.",
  },
  TraceOutcome: {
    props: z.object({
      offerId: z.string().nullable(),
    }),
    description:
      "The convergence diamond of an argument trace from offer_writing_help: what the branches establish and the resulting question or takeaway. Pass offerId in a chat reply spec; null inside offer_writing_help's own view.",
  },
  Suggestions: {
    props: z.object({ items: z.array(z.string()) }),
    description:
      "Replies only. Two to four next moves the user might want, shown as buttons under your reply. Each item is the complete message sent as the user when clicked, in their voice and under 60 characters, such as \"Tighten the second paragraph\". Use it when clear next steps exist, at most once per reply and as its last block.",
  },
  Choice: {
    props: z.object({
      label: z.string(),
      options: z.array(
        z.object({
          value: z.string(),
          label: z.string(),
          description: z.string().nullable(),
        }),
      ),
      multiple: z.boolean().nullable(),
      value: z.union([z.string(), z.array(z.string())]).nullable(),
    }),
    description:
      'ask_user forms only. Pick one option, or several when multiple is true. Bind value: {"$bindState":"/answers/<key>"}.',
  },
  TextField: {
    props: z.object({
      label: z.string(),
      placeholder: z.string().nullable(),
      multiline: z.boolean().nullable(),
      value: z.string().nullable(),
    }),
    description:
      'ask_user forms only. Short free-text answer. Bind value: {"$bindState":"/answers/<key>"}.',
  },
  Toggle: {
    props: z.object({ label: z.string(), value: z.boolean().nullable() }),
    description:
      'ask_user forms only. A yes/no switch. Bind value: {"$bindState":"/answers/<key>"}.',
  },
};

export type ComponentType = keyof typeof componentDefinitions;

/** The blocks a preview of an MCP call may use: none that takes input or acts. */
export const previewTypes: ReadonlySet<string> = new Set<ComponentType>([
  "Stack",
  "Card",
  "Heading",
  "Text",
  "List",
  "Table",
  "KeyValue",
  "Checklist",
  "Callout",
]);

/** The blocks an argument trace's custom view may use to group converging branches. */
export const traceViewTypes: ReadonlySet<string> = new Set<ComponentType>([
  "Stack",
  "Card",
  "Heading",
  "Text",
  "List",
  "Table",
  "KeyValue",
  "Checklist",
  "Callout",
  "NoteLink",
  "TraceStep",
  "TraceOutcome",
]);

export const catalog = defineCatalog(schema, {
  components: componentDefinitions,
  actions: {},
});

/** Compact TypeScript-like rendering of a JSON Schema for the guide. */
function describeSchema(node: unknown): string {
  if (!node || typeof node !== "object") return "unknown";
  const schemaNode = node as {
    type?: string | string[];
    enum?: unknown[];
    anyOf?: unknown[];
    items?: unknown;
    properties?: Record<string, unknown>;
  };
  if (schemaNode.enum)
    return schemaNode.enum.map((value) => JSON.stringify(value)).join(" | ");
  if (schemaNode.anyOf)
    return schemaNode.anyOf.map(describeSchema).join(" | ");
  if (schemaNode.type === "array")
    return `${describeSchema(schemaNode.items)}[]`;
  if (schemaNode.type === "object" && schemaNode.properties)
    return `{ ${Object.entries(schemaNode.properties)
      .map(([key, value]) => `${key}: ${describeSchema(value)}`)
      .join(", ")} }`;
  return Array.isArray(schemaNode.type)
    ? schemaNode.type.join(" | ")
    : (schemaNode.type ?? "unknown");
}

const componentLines = Object.entries(componentDefinitions).map(
  ([name, definition]) => {
    const props = describeSchema(z.toJSONSchema(definition.props));
    const children = "slots" in definition ? " [children]" : "";
    return `- ${name}${children} props ${props}. ${definition.description}`;
  },
);

/** Appended to the agent's instructions; describes spec blocks and ask_user forms. */
export const uiGuide = `Scratch UI blocks: when structure makes an answer clearer (comparing options, several facts about one thing, steps, related notes), add a spec block after your prose. Otherwise answer in plain text. Never invent data: show only what is in the notes, the user's messages or tool results.
A spec block is a fenced block tagged spec with one JSON Patch operation per line that builds a flat tree:
\`\`\`spec
{"op":"add","path":"/root","value":"main"}
{"op":"add","path":"/elements/main","value":{"type":"Card","props":{"title":"Options"},"children":["table"]}}
{"op":"add","path":"/elements/table","value":{"type":"Table","props":{"columns":["Option","Cost"],"rows":[["Train","$40"],["Drive","$25"]]},"children":[]}}
\`\`\`
Every element needs type, props (all listed props, null when unused) and children (element IDs, [] for none).
When a reply leaves clear next moves, end it with a spec block holding one Suggestions element; the user sends one with a click. Leave it out when nothing obvious follows.
For ask_user, pass form as a complete spec object {root, elements, state} instead of patch lines. Bind each input's value to {"$bindState":"/answers/<key>"} and seed state.answers with an initial value per key. Scratch adds the send button and returns the answers object. Use a form when the question has several parts or needs context alongside it; for one simple choice, options alone are enough.
For mcp_call's preview, pass a complete spec object {root, elements} built only from ${[...previewTypes].join(", ")}. Lay the call out the way the user knows the thing it creates or changes, such as a ticket: a Card titled with its summary, KeyValue for its fields, Text for its body. Scratch shows the exact arguments beneath it and adds the buttons.
For a writing proposal, call offer_writing_help first. Its returned id can be shown in either companion surface with {"type":"WritingSuggestion","props":{"id":"<returned id>"},"children":[]}, or its converging branches can be composed in a reply or in offer_writing_help's view using Card/Stack/Callout with TraceStep and TraceOutcome. That card includes the proposal, source links or question, and the appropriate user actions. Do not recreate its action buttons in prose or fabricate offer ids. Add to chat prepares context for the user's next message; it does not send a message or accept an edit.
When part of the active note would be easier to reason through interactively, or the user asks for a reading view, choose only passages where interaction answers a real question, and emit each NoteView as the root of a separate reply spec. The view appears beside its source in the formatted editor; chat notes what it rests on. Do not insert specs or custom syntax into the Markdown, edit the note, or claim a check ran. Explain your choice briefly. If nothing fits, just say why.
When the user asks what a note settles or leaves open, or asks something that turns on what it says, answer with a NoteFindings spec. Where the note leaves a claim open and you know where the thing it describes lives on this Mac, such as code, configuration or documentation, check it: read it with your own file or command tools (the user's permission setting decides whether they're asked) and cite exactly what you read. Read to check; don't change anything. The app flags a citation it can't find in this conversation's tool results, and the panel lists every call and file change under the turn.
When work outside the note matters to it (a meeting transcript, a pull request, a ticket, an architecture document), show what you found as an ExternalSource for each thing you read or made, after a short answer. For a meeting, lead with decisions, actions with owners, open questions and risks, each quoting what was said, with the speaker and time when the transcript has them. After creating or changing something, such as a ticket or a pull request, show it with the key and URL from the tool's result so the writer can link it where the draft was. Don't also copy it into the note unless the writer asks; the card brings it back.
Components:
${componentLines.join("\n")}`;
