import { invoke } from "@tauri-apps/api/core";

export type SemanticSource = "note" | "project";
export type SemanticScope = "all" | "notes" | "projects";

/** A passage of a note or project file that matches a search, with its exact lines. */
export interface SemanticMatch {
  /** A note ID, or a `project:` ID for a file in a linked folder. */
  docId: string;
  source: SemanticSource;
  projectName: string | null;
  folderLabel: string | null;
  title: string;
  /** The headings it sits under, joined by ` › `. */
  section: string | null;
  /** 1-based and inclusive. */
  startLine: number;
  endLine: number;
  snippet: string;
  /** Its opening lines, verbatim: what finds it again after the file changes. */
  anchor: string;
  /** Seconds since the Unix epoch. */
  modified: number;
  score: number;
}

/** What an `@[...]` token in the composer points at. */
export interface ReferenceToken {
  /** The token as it appears in the draft. */
  token: string;
  docId: string;
  title: string | null;
  section: string | null;
  startLine: number;
  endLine: number;
  anchor: string | null;
}

/** A reference found in its file as saved now. */
export interface ResolvedReference {
  token: string;
  docId: string;
  source: SemanticSource;
  title: string;
  section: string | null;
  startLine: number;
  endLine: number;
  totalLines: number;
  /** The passage moved since the token was made. */
  relocated: boolean;
  /** Its lines as `12: text`. */
  exactExcerpt: string;
}

export interface SemanticSearchOptions {
  /** At most 50; 12 when unset. */
  limit?: number;
  scope?: SemanticScope;
  /** One project's name. */
  project?: string;
  excludeDocId?: string;
}

/** Passages matching `query` by meaning and wording, best first; the latest changed documents for an empty query. */
export async function semanticSearch(query: string, options: SemanticSearchOptions = {}): Promise<SemanticMatch[]> {
  const found = await invoke<unknown>("semantic_search", {
    request: {
      query,
      limit: options.limit ?? null,
      scope: options.scope ?? null,
      project: options.project ?? null,
      excludeDocId: options.excludeDocId ?? null,
    },
  });
  return Array.isArray(found) ? (found as SemanticMatch[]) : [];
}

/** Each token's passage as its file is now. A token whose file is gone is left out. */
export async function resolveNoteReferences(tokens: ReferenceToken[]): Promise<ResolvedReference[]> {
  if (!tokens.length) return [];
  const resolved = await invoke<unknown>("resolve_note_references", { tokens });
  return Array.isArray(resolved) ? (resolved as ResolvedReference[]) : [];
}
