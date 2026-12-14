import { useState, useCallback, useRef, useEffect, useMemo } from "react";
import { emitTo, listen } from "@tauri-apps/api/event";
import { getCurrentWindow, Window } from "@tauri-apps/api/window";
import type { Editor as TiptapEditor } from "@tiptap/react";
import { toast } from "sonner";
import { Editor, type PreviewModeData } from "../editor/Editor";
import { AgentPanel } from "../agent/AgentPanel";
import { useAgentPanelShortcut } from "../agent/useAgentPanelShortcut";
import { AgentProvider, useAgent } from "../../context/AgentContext";
import { AgentDocumentProvider, type AgentDocument } from "../../context/AgentDocumentContext";
import { SkillsProvider } from "../../context/SkillsContext";
import { McpProvider } from "../../context/McpContext";
import * as filesService from "../../services/files";
import * as notesService from "../../services/notes";
import * as projectsService from "../../services/projects";
import { onWorkspaceChanged } from "../../services/agent";
import type { ExternalChange } from "../../lib/agent/merge";

interface PreviewAppProps {
  filePath: string;
  /** Set when the file was opened from a project; the agent panel works on it under this ID. */
  projectId?: string | null;
}

export function PreviewApp({ filePath, projectId }: PreviewAppProps) {
  const noteId = projectId ?? filePath;
  const [content, setContent] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [modified, setModified] = useState(0);
  const [externalChange, setExternalChange] = useState<ExternalChange | null>(null);
  const [reloadVersion, setReloadVersion] = useState(0);
  const [focusMode, setFocusMode] = useState(false);
  const externalSequenceRef = useRef(0);
  const readSequenceRef = useRef(0);
  const diskContentRef = useRef<string | null>(null);

  // Load file on mount
  useEffect(() => {
    filesService
      .readFileDirect(filePath)
      .then((result) => {
        diskContentRef.current = result.content;
        setContent(result.content);
        setTitle(result.title);
        setModified(result.modified);
      })
      .catch((error) => {
        console.error("Failed to load file:", error);
        toast.error(`Failed to load file: ${error}`);
      });
  }, [filePath]);

  const readExternalChange = useCallback(async () => {
    const sequence = ++readSequenceRef.current;
    try {
      const result = await filesService.readFileDirect(filePath);
      if (sequence !== readSequenceRef.current || diskContentRef.current === result.content) return;
      diskContentRef.current = result.content;
      setModified(result.modified);
      setTitle(result.title);
      setExternalChange({ noteId, content: result.content, modified: result.modified, seq: ++externalSequenceRef.current });
    } catch (error) {
      console.error("Failed to read external file changes:", error);
      toast.error("Could not read the changes from disk.");
    }
  }, [filePath, noteId]);

  useEffect(() => {
    const handleFocus = () => { void readExternalChange(); };
    window.addEventListener("focus", handleFocus);
    return () => window.removeEventListener("focus", handleFocus);
  }, [readExternalChange]);

  const save = useCallback(
    async (newContent: string, expectedHash: string) => {
      const result = await filesService.saveFileDirect(filePath, newContent, expectedHash);
      if (result.status === "saved") {
        diskContentRef.current = newContent;
        setContent(newContent);
        setModified(result.note.modified);
        setTitle(result.note.title);
      }
      return result;
    },
    [filePath],
  );

  const reload = useCallback(async () => {
    try {
      const result = await filesService.readFileDirect(filePath);
      readSequenceRef.current++;
      diskContentRef.current = result.content;
      setContent(result.content);
      setTitle(result.title);
      setModified(result.modified);
      setExternalChange(null);
      setReloadVersion((v) => v + 1);
    } catch (error) {
      console.error("Failed to reload file:", error);
      toast.error(`Failed to reload: ${error}`);
    }
  }, [filePath]);

  // Listen for preview-file-change events
  useEffect(() => {
    const unlisten = listen<string>("preview-file-change", () => {
      void readExternalChange();
    });
    return () => {
      unlisten.then((fn) => fn());
    };
  }, [readExternalChange]);

  // Keyboard shortcuts for preview mode
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const modKey = e.metaKey || e.ctrlKey;

      // Cmd+Shift+Enter: Toggle focus mode
      if (modKey && e.shiftKey && e.key === "Enter") {
        e.preventDefault();
        setFocusMode((prev) => !prev);
        return;
      }

      // Cmd+Shift+M: Toggle markdown source mode
      if (modKey && e.shiftKey && e.key.toLowerCase() === "m") {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("toggle-source-mode"));
        return;
      }

      // Cmd+Shift+L: Listen to the note
      if (modKey && e.shiftKey && e.key.toLowerCase() === "l") {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("toggle-listen"));
        return;
      }

      // Cmd+Shift+P: Print
      if (modKey && e.shiftKey && e.key.toLowerCase() === "p") {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("print-note"));
        return;
      }

      // Cmd+P: Block browser print dialog
      if (modKey && !e.shiftKey && e.key === "p") {
        e.preventDefault();
        return;
      }

      // Cmd+R: Reload file from disk
      if (modKey && !e.shiftKey && e.key === "r") {
        e.preventDefault();
        reload();
        return;
      }

      // Escape: Exit focus mode
      if (e.key === "Escape" && focusMode) {
        e.preventDefault();
        setFocusMode(false);
        return;
      }

      // Trap Tab to prevent focus leaving editor (only when editor is focused)
      if (e.key === "Tab") {
        const active = document.activeElement;
        const editorEl = document.querySelector(".ProseMirror");
        if (editorEl && editorEl.contains(active)) {
          e.preventDefault();
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [focusMode, reload]);

  const [isSaving, setIsSaving] = useState(false);
  const savingRef = useRef(false);
  const editorRef = useRef<TiptapEditor | null>(null);
  const [editor, setEditor] = useState<TiptapEditor | null>(null);
  const handleEditorReady = useCallback((ready: TiptapEditor | null) => {
    editorRef.current = ready;
    setEditor(ready);
  }, []);

  // A preview can outlive the active workspace or open before the first folder is chosen.
  const [notesFolder, setNotesFolder] = useState<string | null>();
  useEffect(() => {
    let sequence = 0;
    const refresh = async () => {
      const request = ++sequence;
      try {
        const folder = await notesService.getNotesFolder();
        if (request === sequence) setNotesFolder(folder);
      } catch (error) {
        if (request === sequence) toast.error(`Couldn't load the notes folder: ${error}`);
      }
    };
    const unlisten = onWorkspaceChanged(refresh);
    void refresh();
    return () => {
      sequence++;
      void unlisten.then(stop => stop());
    };
  }, []);

  const handleSaveToFolder = useCallback(async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    setIsSaving(true);
    try {
      await filesService.importFileToFolder(filePath);
      // Backend emits select-note + focuses main window; close this preview
      await getCurrentWindow().close();
    } catch (error) {
      console.error("Failed to save to folder:", error);
      toast.error(`Failed to save to folder: ${error}`);
    } finally {
      savingRef.current = false;
      setIsSaving(false);
    }
  }, [filePath]);

  const previewData: PreviewModeData = {
    content,
    title,
    noteId,
    filePath,
    modified,
    externalChange,
    reloadVersion,
    save,
    reload,
  };

  const currentNote = useMemo(
    () => (content === null ? null : { id: noteId, title, content, path: filePath, modified }),
    [content, title, noteId, filePath, modified],
  );
  const agentDocument = useMemo<AgentDocument>(
    () => ({ currentNote, notesFolder: notesFolder ?? null, standalone: !projectId, selectNote: openFromPanel }),
    [currentNote, notesFolder, projectId],
  );
  const exitFocusMode = useCallback(() => setFocusMode(false), []);

  return (
    <AgentDocumentProvider value={agentDocument}>
      <SkillsProvider>
        <McpProvider>
          <AgentProvider editorRef={editorRef} editor={editor}>
            <PreviewLayout
              previewData={previewData}
              onEditorReady={handleEditorReady}
              focusMode={focusMode}
              onExitFocusMode={exitFocusMode}
              onSaveToFolder={handleSaveToFolder}
              saveToFolderDisabled={isSaving}
              onChooseWorkspace={notesFolder === null ? showWorkspace : undefined}
            />
          </AgentProvider>
        </McpProvider>
      </SkillsProvider>
    </AgentDocumentProvider>
  );
}

async function showWorkspace() {
  try {
    const main = await Window.getByLabel("main");
    await main?.show();
    await main?.setFocus();
  } catch (error) {
    toast.error(`Couldn't open the main window: ${error}`);
  }
}

async function openFromPanel(id: string) {
  try {
    if (id.startsWith("project:")) {
      await projectsService.openFile(id);
      return;
    }
    await emitTo("main", "select-note", id);
    await showWorkspace();
  } catch (error) {
    toast.error(`Couldn't open the note: ${error}`);
  }
}

interface PreviewLayoutProps {
  previewData: PreviewModeData;
  onEditorReady: (editor: TiptapEditor | null) => void;
  focusMode: boolean;
  onExitFocusMode: () => void;
  onSaveToFolder: () => void;
  saveToFolderDisabled: boolean;
  onChooseWorkspace?: () => void;
}

function PreviewLayout({
  previewData,
  onEditorReady,
  focusMode,
  onExitFocusMode,
  onSaveToFolder,
  saveToFolderDisabled,
  onChooseWorkspace,
}: PreviewLayoutProps) {
  const agent = useAgent();
  const togglePanel = useCallback(() => {
    onExitFocusMode();
    // Focus mode only hides an open panel, so bring it back instead of closing it.
    if (focusMode && agent.open) agent.focusPanel();
    else agent.toggle();
  }, [onExitFocusMode, focusMode, agent.open, agent.toggle, agent.focusPanel]);
  const focusPanel = useCallback(() => {
    onExitFocusMode();
    agent.focusPanel();
  }, [onExitFocusMode, agent.focusPanel]);
  useAgentPanelShortcut(true, togglePanel, focusPanel, agent.focusNote);
  const panelVisible = agent.open && !focusMode;
  return (
    <div className="h-full min-h-0 flex bg-bg text-text overflow-hidden">
      <div className="flex flex-1 flex-col min-w-0 min-h-0" data-writing-workspace>
        <Editor
          focusMode={focusMode}
          previewMode={previewData}
          onEditorReady={onEditorReady}
          onSaveToFolder={onSaveToFolder}
          saveToFolderDisabled={saveToFolderDisabled}
          agentPanelOpen={panelVisible}
          onToggleAgentPanel={togglePanel}
        />
      </div>
      <AgentPanel visible={panelVisible} onChooseWorkspace={onChooseWorkspace} />
    </div>
  );
}
