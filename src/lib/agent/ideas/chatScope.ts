import type { IdeaEntry } from "./sources";
import type { Artifact, IdeaIntent, ResearchAssignment, Source } from "./types";
import { researchRequest } from "./guided";

/** Choices made for this question. Empty until the writer attaches a source or asks for a report. */
export interface ReportOptions {
  picked?: Source[];
  includeDraft?: boolean;
  web?: boolean;
  intent?: IdeaIntent;
  artifact?: Artifact;
  route?: ResearchAssignment;
  parent?: IdeaEntry;
}

export function reportIntent(question: string, options: ReportOptions): IdeaIntent | undefined {
  if (options.intent) return options.intent;
  const text = question.trim().replace(/^(?:(?:please|can you|could you|help me)\s+)+/i, "");
  const idea = /^(develop|explore|connect|challenge|defend|verify|revisit)\s+(?:(?:this|my|the|these|our|an?)\s+)?(?:ideas?|proposal|hypothesis|argument|approach|design|plan)\b/i.exec(text);
  if (idea) return idea[1].toLowerCase() as IdeaIntent;
  if (options.parent) return options.parent.intent;
  // An introductory reference to the draft can qualify an edit. It doesn't
  // turn "Using only this note, rewrite the last sentence" into a report.
  if (!options.picked?.length && !options.includeDraft && !options.route && !options.artifact && options.web === undefined &&
    /^(?:using|from|based on) (?:only )?(?:the|this|my|our) (?:note|draft|document)[, ]+(?:please )?(?:replace|rewrite|edit|insert|change|add|append|delete|remove|tighten|shorten)\b/i.test(text)) return;
  if (limited.test(text) && (selection.test(text) || attachment.test(text))) return "research";
  if (/^(?:(?:using|from|based on|according to|check|verify) (?:only )?(?:(?:just|the|my|this|our|these) )?(?:note|draft|document|selection|selected passage|attached|attachments?|supplied sources?)\b)/i.test(text)) return "research";
  if (researchRequest(question) || options.picked?.length || options.includeDraft || options.web !== undefined || options.route || options.artifact) return "research";
}

/** Only answer a single, standalone request for a quotation from the saved evidence. */
export function passageNumber(question: string) {
  const match = /^(?:(?:what (?:did|does) )|(?:(?:please |can you )?(?:show(?: me)?|quote|read) ))(?:the )?(?:(?:source|citation) #?(\d+)|(first|second|third|fourth) source)(?: say| show| state)?[.?! ]*$/i.exec(question.trim());
  if (!match) return;
  return match[1] === undefined ? ["", "first", "second", "third", "fourth"].indexOf(match[2].toLowerCase()) : Number(match[1]);
}

const publicSource = String.raw`(?:web(?:sites?)?|internet|online|(?:public|external|outside) (?:sources?|research|search|lookups?)|brows(?:e|ing))`;
const prohibit = new RegExp(String.raw`\b(?:no|never|without|avoid|skip|don['’]?t|do not|must not|can['’]?t|cannot|not to|refrain from)\b[^.!?;\n]{0,64}\b` + publicSource + "\\b", "i");
const requestWeb = new RegExp(String.raw`\b(?:use|check|consult|include|open|read|look (?:it )?up|search|research|verify|compare|find|go|allow|enable|on)\b[^.!?;\n]{0,48}\b` + publicSource + String.raw`\b|\b(?:browse|web search|web research|online search|search online)\b`, "i");
const selection = /\b(?:selection(?! bias)|(?:selected|highlighted) (?:passages?|text|sentences?|paragraphs?|lines?|excerpts?)|(?:what|text|passage) I (?:selected|highlighted))\b/i;
const attachment = /\b(?:attached|attachments?|my notes|these (?:notes|sources)|supplied (?:sources|passages))\b/i;
const current = /\b(?:this|current|the|my|our) (?:note|draft|document|file)\b/i;
const limited = /\b(?:only (?:use |check |read |consider |consult |from |the |my |these |this |our )*(?:attached|supplied|sources?|notes?|draft|document|files?|selection|selected|highlighted|passages?)|(?:notes?|sources?|attachments?|draft|document|file|selection|passage|selected text) only)\b/i;

export function excludesWeb(question: string) {
  return prohibit.test(question) || limited.test(question) ||
    /\b(?:offline|web (?:off|disabled)|no (?:public|external) lookups?|(?:web|internet) (?:access )?(?:is )?(?:forbidden|not allowed))\b/i.test(question);
}

export function sourceScope(question: string, options: ReportOptions, hasSelection: boolean, intent: IdeaIntent, attached: number, hasDraft: boolean) {
  const parent = options.parent;
  // A document snapshot is internal to the previous report, not a second attachment.
  if (parent && savedSnapshot(parent)) attached = Math.max(0, attached - 1);
  const selectedOnly = limited.test(question) && selection.test(question);
  const attachedOnly = limited.test(question) && attachment.test(question);
  const requireSelection = selection.test(question);
  const draftOnly = limited.test(question) && current.test(question) && !attachedOnly && !requireSelection;
  const useSelection = !parent && hasSelection && !draftOnly && !attachedOnly && !options.includeDraft;
  const useDraft = !parent && !useSelection && !attachedOnly && (options.includeDraft ??
    (current.test(question) || (intent !== "research" && !attached && hasDraft)));
  const prior = parent && draftSource(parent);
  if (requireSelection && !useSelection && prior !== "selection") {
    throw new Error("Select the passage in the draft first. No search was started.");
  }
  if (attachment.test(question) && !attached) {
    throw new Error("Attach the requested material with Sources or @ first.");
  }
  if (((selectedOnly || draftOnly) && attached) || (attachedOnly && prior && prior !== "none")) {
    throw new Error("The attached sources conflict with “only”. Review Sources or start a new question.");
  }
  if (draftOnly && (prior ? prior !== "document" : !useDraft)) {
    throw new Error("Choose This note in Sources before checking this draft.");
  }
  const draft = prior ?? (useSelection ? "selection" : useDraft ? "document" : "none");
  const hasSources = !!attached || draft !== "none" || !!parent?.sources.length;
  // A workspace allows a lookup. The writer's sources and this turn determine
  // whether it is needed. A negative instruction overrides every saved role.
  const explicit = options.web ?? parent?.research?.web ?? (options.route?.web === false ? false : undefined);
  const web = !excludesWeb(question) && (explicit ?? (requestWeb.test(question) || (!hasSources && intent === "research")));
  return { draft, web };
}

export const snapshotTitles = { document: "Current draft snapshot", selection: "Selected passage snapshot" } as const;

export function savedSnapshot(entry: IdeaEntry) {
  const draft = draftSource(entry);
  if (draft === "none") return;
  return entry.sources.find(s => s.kind === "paste" &&
    (s.title === snapshotTitles[draft] || (draft === "selection" && s.title === "Editor selection")));
}

export function draftSource(entry: IdeaEntry): NonNullable<IdeaEntry["draftSource"]> {
  if (entry.draftSource) return entry.draftSource;
  // Older research saved the editor text as a titled paste. Ordinary pasted
  // sources in new reports never depend on their title for provenance.
  if (entry.intent !== "research") return "document";
  if (entry.sources.some(s => s.kind === "paste" && [snapshotTitles.selection, "Editor selection"].includes(s.title))) return "selection";
  return entry.sources.some(s => s.kind === "paste" && s.title === snapshotTitles.document) ? "document" : "none";
}
