// @vitest-environment jsdom
import { act, StrictMode, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StandaloneFiles } from "../components/notes/StandaloneFiles";
import { NotesProvider, useNotes } from "./NotesContext";
import { useAgentDocument } from "./AgentDocumentContext";
import { onDocumentOpen } from "../services/files";
import { isFolderNote, isStandaloneFile } from "../lib/documentId";

const native = vi.hoisted(() => ({
  pending: [] as string[],
  listeners: new Set<() => Promise<void>>(),
  invoke: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, receive: () => Promise<void>) => {
    if (name === "select-note") native.listeners.add(receive);
    return () => native.listeners.delete(receive);
  },
}));

const file = "/drafts/Sea log.markdown";
let root: Root;
let container: HTMLDivElement;
let notes: ReturnType<typeof useNotes>;
let agent: ReturnType<typeof useAgentDocument>;
function Editor() {
  notes = useNotes();
  agent = useAgentDocument();
  const { openDocuments } = notes;
  useEffect(() => onDocumentOpen(openDocuments), [openDocuments]);
  return <StandaloneFiles />;
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(async () => {
  native.pending = [file];
  native.invoke.mockReset().mockImplementation(async (command, args) => {
    if (command === "take_pending_selections") {
      const id = native.pending;
      native.pending = [];
      return id;
    }
    if (command === "get_notes_folder") return null;
    if (command === "list_notes") return [];
    if (command === "read_note") return { id: args.id, path: args.id, content: "# Draft", title: "Draft", modified: 1 };
    if (command === "save_note") return { status: "saved", note: { ...args, path: args.id } };
    if (command === "create_note") return { id: "Untitled" };
  });
  container = document.createElement("div");
  root = createRoot(container);
  await act(async () => root.render(<StrictMode><NotesProvider><Editor /></NotesProvider></StrictMode>));
});
afterEach(async () => {
  await act(async () => root.unmount());
  expect(native.listeners.size).toBe(0);
});

it("opens a cold launch exactly once before a workspace exists and keeps the file when joining one", async () => {
  expect(agent.currentNote?.id).toBe(file);
  expect(agent.standalone).toBe(true);
  expect(agent.notesFolder).toBeNull();
  await act(async () => notes.setNotesFolder("/notes"));
  expect(agent.notesFolder).toBe("/notes");
  expect(agent.currentNote?.id).toBe(file);
  expect(native.invoke.mock.calls.filter(([name]) => name === "read_note")).toHaveLength(1);
});

it("switches from a file to a project and a note without redirecting a pending save", async () => {
  for (const id of ["project:Work/docs/plan", "Diary"]) {
    native.pending = [id];
    await act(async () => { await Promise.all([...native.listeners].map(receive => receive())); });
    expect(agent.currentNote?.id).toBe(id);
    expect(agent.standalone).toBe(false);
  }
  await act(async () => { await notes.saveNote("# New title", file, "base"); });
  expect(native.invoke).toHaveBeenCalledWith("save_note", { id: file, content: "# New title", expectedHash: "base" });
  expect(agent.currentNote?.id).toBe("Diary");
});

it("rechecks the standalone document on focus and reloads it by its full path", async () => {
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(notes.externalChange?.noteId).toBe(file);
  await act(async () => notes.reloadCurrentNote());
  expect(notes.reloadVersion).toBe(1);
  expect(agent.currentNote?.id).toBe(file);
});

it("never uses the standalone path as the parent of a new note", async () => {
  await act(async () => notes.setNotesFolder("/notes"));
  await act(async () => notes.createNote());
  expect(native.invoke).toHaveBeenCalledWith("create_note", { targetFolder: null });
});

it("distinguishes absolute paths from Notes paths and project IDs", () => {
  for (const id of [file, "C:\\work\\draft.md", "\\\\server\\share\\draft.md"]) {
    expect(isStandaloneFile(id)).toBe(true);
    expect(isFolderNote(id)).toBe(false);
  }
  expect(isFolderNote("travel/log")).toBe(true);
  expect(isFolderNote("project:Work/docs/log")).toBe(false);
});

it("keeps the open document selected if a second file cannot be read", async () => {
  native.invoke.mockRejectedValueOnce("File moved");
  await act(async () => notes.selectNote("/drafts/gone.md"));
  expect(notes.selectedNoteId).toBe(file);
  expect(agent.currentNote?.id).toBe(file);
});

it("switches back to the original file from the sidebar without importing it", async () => {
  await act(async () => notes.setNotesFolder("/notes"));
  await act(async () => notes.selectNote("Diary"));
  const row = container.querySelector<HTMLButtonElement>(`button[title="${file}"]`)!;
  expect(row.textContent).toBe("Sea log.markdown");
  expect(row.hasAttribute("aria-current")).toBe(false);
  await act(async () => row.click());
  expect(agent.currentNote?.id).toBe(file);
  expect(row.getAttribute("aria-current")).toBe("page");
  expect(notes.notes).toEqual([]);
  expect(native.invoke.mock.calls.some(([name]) => name === "import_file_to_folder")).toBe(false);
});

it("keeps every path in a batch, distinguishes duplicate names and removes only the shortcut", async () => {
  const other = "/archive/Sea log.markdown";
  native.pending = [file, other, "/drafts/List.md"];
  await act(async () => { await Promise.all([...native.listeners].map(receive => receive())); });
  expect(notes.standaloneFiles).toEqual([file, other, "/drafts/List.md"]);
  expect(agent.currentNote?.id).toBe("/drafts/List.md");
  expect(container.querySelector(`[title="${other}"]`)?.textContent).toContain("/archive/");
  expect(container.querySelector(`[title="${file}"]`)?.textContent).toContain("/drafts/");
  const remove = container.querySelector<HTMLButtonElement>(`[aria-label="Remove ${other} from sidebar"]`)!;
  await act(async () => remove.click());
  expect(notes.standaloneFiles).toEqual([file, "/drafts/List.md"]);
  expect(native.invoke.mock.calls.some(([name]) => name === "delete_note")).toBe(false);
});

it("opens a new note for typing before the notes list has refreshed", async () => {
  await act(async () => notes.setNotesFolder("/notes"));
  await act(async () => notes.selectNote("Travel/Diary"));
  let finishRefresh!: () => void;
  const refresh = new Promise<[]>(resolve => { finishRefresh = () => resolve([]); });
  native.invoke.mockResolvedValueOnce({ id: "Travel/Untitled" }).mockReturnValueOnce(refresh);
  await act(async () => { void notes.createNote(); });
  try {
    expect(native.invoke).toHaveBeenCalledWith("create_note", { targetFolder: "Travel" });
    expect(notes.currentNote?.id).toBe("Travel/Untitled");
    expect(notes.consumePendingNewNote("Travel/Untitled")).toBe(true);
  } finally {
    await act(async () => finishRefresh());
  }
});
