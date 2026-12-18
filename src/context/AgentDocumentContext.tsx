import { createContext, useContext } from "react";
import type { Note } from "../types/note";
import { useOptionalNotes } from "./NotesContext";

/** The document the agent works on, and how the panel opens another note. */
export interface AgentDocument {
  currentNote: Note | null;
  notesFolder: string | null;
  /** A file opened directly, with its absolute path as the document ID. */
  standalone?: boolean;
  selectNote: (id: string) => void | Promise<void>;
}

const AgentDocumentContext = createContext<AgentDocument | null>(null);

/** Supplies an explicit document outside the workspace editor. */
export const AgentDocumentProvider = AgentDocumentContext.Provider;

/** The window's own document when one is provided, otherwise the selected note, or null outside providers. */
export function useOptionalAgentDocument(): AgentDocument | null {
  const own = useContext(AgentDocumentContext);
  const notes = useOptionalNotes();
  return own ?? notes ?? null;
}

/** The window's own document when one is provided, otherwise the selected note. */
export function useAgentDocument(): AgentDocument {
  const document = useOptionalAgentDocument();
  if (!document) throw new Error("useAgentDocument must be used within a NotesProvider or AgentDocumentProvider");
  return document;
}
