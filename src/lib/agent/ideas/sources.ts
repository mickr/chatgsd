import { invoke } from "@tauri-apps/api/core";
import { resolveNoteReferences, semanticSearch, type ResolvedReference } from "../../../services/semantic";
import type { WorkspaceProfile } from "../workspaceProfile";
import type { Artifact, IdeaIntent, IdeaReport, ResearchAssignment, Source } from "./types";

export type CaptureInput =
  | { kind: "paste"; text: string; title?: string }
  | { kind: "clip"; text: string; title: string; url: string }
  | { kind: "url"; url: string; webAccess: boolean }
  | { kind: "pdf" };
export interface IdeaEntry {
  id: string;
  parentId?: string;
  direction?: string;
  createdAt: string;
  intent: IdeaIntent;
  artifact: Artifact;
  research?: ResearchAssignment;
  idea: string;
  noteHash: string;
  /** Absent on reports saved before the source picker was part of chat. */
  draftSource?: "document" | "selection" | "none";
  report: IdeaReport;
  sources: Source[];
}
export interface History { documentId: string; entries: IdeaEntry[] }

export const capture = (scopeToken: string, input: CaptureInput) =>
  invoke<Source>("agent_capture_source", { scopeToken, input });

export function library(scopeToken: string, action: { kind: "library" } | { kind: "capture"; source: Source } | { kind: "forget"; id: string }) {
  return invoke<Source[]>("agent_ideas", { scopeToken, action });
}

export function history(scopeToken: string, noteId: string, prior?: History, entry?: IdeaEntry) {
  const action = prior && entry
    ? { kind: "save", noteId, documentId: prior.documentId, revision: prior.entries.length, entry }
    : { kind: "history", noteId };
  return invoke<History>("agent_ideas", { scopeToken, action });
}

export async function fingerprint(text: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

const terms = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu)?.filter(
  term => !/^(the|and|are|that|for|with|from|this|will|our|how|was|into|can|its|has|should|would|could|each)$/.test(term),
));

// The same library is ranked on each keystroke. Discard its index with the snapshot.
const captureTerms = new WeakMap<Source, Set<string>>();

export function relatedCaptures(query: string, sources: Source[]) {
  const keywords = terms(query);
  return sources.map(source => {
    const content = captureTerms.get(source) ?? terms(source.title + " " + source.text);
    captureTerms.set(source, content);
    const shared = [...keywords].filter(term => content.has(term));
    return { source, shared };
  }).filter(item => item.shared.length >= Math.min(2, keywords.size || 1))
    .sort((a, b) => b.shared.length - a.shared.length).slice(0, 4);
}

function allowedDocument(id: string, kind: Source["kind"], profile: WorkspaceProfile) {
  return id.startsWith("project:") ? kind === "project" && profile.projects : kind === "note";
}

function wholeFile(docId: string, token: string) {
  // The native resolver clamps the end to the live file length. A previous last
  // line or a relocated anchor would miss new material at either end.
  return { token, docId, title: null, section: null, anchor: null, startLine: 1, endLine: Number.MAX_SAFE_INTEGER };
}

const passageText = (excerpt: string) => excerpt.replace(/^\d+: /gm, "").trim();
const isWhole = (match: ResolvedReference) => match.startLine === 1 && match.endLine === match.totalLines;

export async function snapshot(match: ResolvedReference, text = passageText(match.exactExcerpt), prior?: Source): Promise<Source> {
  const id = prior?.text === text ? prior.id : "passage-" + await fingerprint(match.docId + "\n" + text);
  return {
    id, kind: match.source, origin: match.docId, title: match.title, text,
    capturedAt: new Date().toISOString(), truncated: !isWhole(match),
    startLine: match.startLine, endLine: match.endLine,
  };
}

export async function relatedNotes(query: string, noteId: string, profile: WorkspaceProfile): Promise<Source[]> {
  if (!query.trim()) return [];
  const search = (text: string) => semanticSearch(text, {
    scope: profile.projects ? "all" : "notes", excludeDocId: noteId, limit: 5,
  });
  const text = query.slice(0, 1000);
  let hits = await search(text);
  if (!hits.length) {
    // Whole paragraphs often miss the index's minimum term coverage.
    const sentences = text.split(/[.!?\n]+/).map(line => [...terms(line)]);
    const focused = sentences.filter(words => words.length >= 3).slice(0, 2)
      .map(words => words.slice(0, 5).join(" ")).filter(q => q !== text.toLowerCase());
    const matches = (await Promise.all(focused.map(search))).flat().sort((a, b) => b.score - a.score);
    hits = matches.filter((hit, i) => matches.findIndex(other => other.docId === hit.docId && other.startLine === hit.startLine) === i).slice(0, 5);
  }
  const allowed = hits.filter(hit => hit.docId !== noteId && allowedDocument(hit.docId, hit.source, profile));
  const tokens = [...new Set(allowed.map(hit => hit.docId))].map(id => wholeFile(id, crypto.randomUUID()));
  if (!tokens.length) return [];
  const matches = await resolveNoteReferences(tokens);
  const normalize = (value: string) => value.trim().replace(/\s+/gu, " ");
  return Promise.all(matches.flatMap(match => {
    if (!tokens.some(token => token.token === match.token && token.docId === match.docId)) return [];
    const text = passageText(match.exactExcerpt);
    const normalized = normalize(text);
    if (!text || !allowed.some(hit => hit.docId === match.docId && match.source === hit.source
      && normalized.includes(normalize(hit.anchor).slice(0, 60)))) return [];
    return [snapshot(match, text)];
  }));
}

function reference(source: Source) {
  // Earlier snapshots and paged tool reads only cover their original range.
  if (!source.truncated) return wholeFile(source.origin ?? "", source.id);
  return {
    token: source.id, docId: source.origin ?? "", title: null, section: null,
    startLine: source.startLine ?? 1, endLine: source.endLine ?? source.text.split("\n").length,
    anchor: source.text.slice(0, 200),
  };
}

export async function recheck(source: Source, profile: WorkspaceProfile, web: boolean): Promise<Source | null> {
  if (!source.origin) return null;
  if (source.kind === "url" && web && profile.research) {
    const fresh = await capture(profile.token, { kind: "url", url: source.origin, webAccess: true });
    return fresh.id === source.id ? fresh : { ...fresh, startLine: 1 };
  }
  if (!allowedDocument(source.origin, source.kind, profile)) return null;
  const [match] = await resolveNoteReferences([wholeFile(source.origin, source.id)]);
  if (!match || match.token !== source.id || match.docId !== source.origin || match.source !== source.kind
    || !isWhole(match)) throw new Error("The source is unavailable.");
  const text = passageText(match.exactExcerpt);
  if (!text) throw new Error("The passage is empty.");
  return snapshot(match, text, source);
}

// A tool can return only a page of a long note or URL. Resolve the same document
// before judging quotes, without turning a changed response into the original read.
export async function completeReads(reads: Source[], selected: Source[], profile: WorkspaceProfile,
  web: boolean, signal: AbortSignal) {
  const results: Source[] = [];
  for (const read of reads) {
    signal.throwIfAborted();
    if (!read.truncated || !read.origin || !["url", "note", "project"].includes(read.kind)) {
      results.push(read);
      continue;
    }
    const matches = (s: Source) => !s.truncated && s.kind === read.kind && s.origin === read.origin && s.text.includes(read.text);
    const full = selected.find(matches) ?? results.find(matches) ?? await recheck(read, profile, web).catch(() => null);
    signal.throwIfAborted();
    results.push(full && matches(full) ? full : read);
  }
  return results;
}

export async function changedPassages(sources: Source[], profile: WorkspaceProfile) {
  const local = sources.filter(source => source.kind === "note" || source.kind === "project");
  const tokens = local.filter(source => source.origin && allowedDocument(source.origin, source.kind, profile)).map(reference);
  if (!tokens.length) return local.map(source => source.title);
  const matches = await resolveNoteReferences(tokens).catch(() => []);
  return local.filter(source => !matches.some(match => match.token === source.id && match.docId === source.origin
    && match.source === source.kind && (source.truncated || isWhole(match))
    && passageText(match.exactExcerpt) === source.text)).map(source => source.title);
}

export function sourceChoices(shelf: Source[], passages: Source[], prior: Source[], profile: WorkspaceProfile,
  related: ReturnType<typeof relatedCaptures>, picked: string[], excluded: string[]) {
  const local = passages.filter(hit => hit.origin && allowedDocument(hit.origin, hit.kind, profile)).map(hit => prior.find(old =>
    old.origin === hit.origin && old.kind === hit.kind && old.text === hit.text) ?? hit);
  const candidates = new Map([...shelf, ...local].map(source => [source.id, source]));
  const checked = new Set([...picked, ...local.map(source => source.id), ...related.map(match => match.source.id)]);
  const documents = new Map(local.map(hit => [hit.origin, hit.id]));
  const omitted = new Set(excluded);
  for (const source of prior) {
    if (source.kind === "service" && !profile.mcp) continue;
    if (source.kind === "note" || source.kind === "project") {
      if (!source.origin || !allowedDocument(source.origin, source.kind, profile)) continue;
      const current = documents.get(source.origin);
      if (current) {
        if (omitted.has(source.id)) omitted.add(current);
        continue;
      }
      documents.set(source.origin, source.id);
    }
    const saved = candidates.get(source.id);
    if (!saved) {
      if (source.kind === "paste" || source.kind === "pdf" || (source.kind === "url" && !source.startLine)) continue;
      candidates.set(source.id, source);
    } else if (saved.truncated && !source.truncated && saved.kind === source.kind && saved.origin === source.origin
      && source.text.startsWith(saved.text)) {
      // Old captures hashed the whole input but stored only its beginning.
      candidates.set(source.id, source);
    }
    if (source.kind !== "service") checked.add(source.id);
  }
  const all = [...candidates.values()];
  const selected = all.filter(source => checked.has(source.id) && !omitted.has(source.id));
  // Previous prose can contain a paraphrase of an omitted source.
  const reuseReport = prior.every(old => selected.some(source => source.id === old.id));
  return { all, selected, reuseReport };
}
