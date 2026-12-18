import {
  useState,
  useEffect,
  useCallback,
  useRef,
  useMemo,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { toast } from "sonner";
import { useNotes } from "../../context/NotesContext";
import { useTheme } from "../../context/ThemeContext";
import { DARK_THEMES, LIGHT_THEMES } from "../../lib/themes";
import { useGit } from "../../context/GitContext";
import { useAgent } from "../../context/AgentContext";
import { useAgentChanges } from "../editor/AgentChanges";
import * as notesService from "../../services/notes";
import { downloadPdf, downloadMarkdown } from "../../services/pdf";
import type { Settings } from "../../types/note";
import type { Editor } from "@tiptap/react";
import {
  CommandItem,
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../ui";
import { cleanTitle } from "../../lib/utils";
import { plainTextFromMarkdown } from "../../lib/plainText";
import { serializeDocument } from "../../lib/agent/documentTools";
import { duplicateNote } from "../../services/notes";
import {
  CopyIcon,
  DownloadIcon,
  SettingsIcon,
  SwatchIcon,
  GitCommitIcon,
  RefreshCwIcon,
  AddNoteIcon,
  AgentIcon,
  PinIcon,
  TrashIcon,
  ZenIcon,
  MarkdownIcon,
  FolderIcon,
  FolderPlusIcon,
  KeyboardIcon,
  HeadphonesIcon,
} from "../icons";
import { semanticSearch, type SemanticMatch } from "../../services/semantic";
import { isFolderNote } from "../../lib/documentId";
import { openFile } from "../../services/projects";
import { bestPassages, passageSubtitle } from "../../lib/passage";
import { mod, shift } from "../../lib/platform";

interface Command {
  id: string;
  label: string;
  shortcut?: string;
  icon?: ReactNode;
  action: () => void;
}

/** Passages of notes and project files fetched per search. */
const SEMANTIC_RESULTS = 12;
const MAX_PROJECT_RESULTS = 8;

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  onOpenSettings?: () => void;
  onOpenShortcuts?: () => void;
  onToggleAgentPanel?: () => void;
  focusMode?: boolean;
  onToggleFocusMode?: () => void;
  editorRef?: React.RefObject<Editor | null>;
}

export function CommandPalette({
  open,
  onClose,
  onOpenSettings,
  onOpenShortcuts,
  onToggleAgentPanel,
  focusMode,
  onToggleFocusMode,
  editorRef,
}: CommandPaletteProps) {
  const agent = useAgent();
  const changes = useAgentChanges(agent.editor);
  const {
    notes,
    selectNote,
    createNote,
    deleteNote,
    currentNote,
    refreshNotes,
    pinNote,
    unpinNote,
    notesFolder,
  } = useNotes();
  const { setTheme, setLightTheme, setDarkTheme } = useTheme();
  const { status, gitAvailable, gitEnabled, commit, sync, isSyncing } = useGit();
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [noteToDelete, setNoteToDelete] = useState<string | null>(null);
  const [passages, setPassages] = useState<SemanticMatch[]>([]);
  const [localSearchResults, setLocalSearchResults] = useState<
    { id: string; title: string; preview: string; modified: number }[]
  >([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // Load settings when palette opens or current note changes
  useEffect(() => {
    if (open) {
      notesService.getSettings().then(setSettings);
    }
  }, [open, currentNote?.id]);


  // Memoize commands array
  const commands = useMemo<Command[]>(() => {
    const baseCommands: Command[] = [
      {
        id: "new-note",
        label: "New Note",
        shortcut: `${mod} N`,
        icon: <AddNoteIcon className="w-4.5 h-4.5 stroke-[1.5]" />,
        action: () => {
          createNote();
          onClose();
        },
      },
      {
        id: "new-folder",
        label: "New Folder",
        shortcut: undefined,
        icon: <FolderPlusIcon className="w-4.5 h-4.5 stroke-[1.5]" />,
        action: () => {
          onClose();
          window.dispatchEvent(new CustomEvent("create-new-folder"));
        },
      },
    ];

    // Add note-specific commands if a note is selected
    if (currentNote) {
      const isPinned =
        settings?.pinnedNoteIds?.includes(currentNote.id) || false;
      const agentCommands: Command[] = [
        {
          id: "agent-toggle",
          label: "Agent: Toggle panel",
          shortcut: `${mod} J`,
          icon: <AgentIcon className="w-4.5 h-4.5" />,
          action: () => { onClose(); (onToggleAgentPanel ?? agent.toggle)(); },
        },
      ];
      if (changes.length > 0) {
        agentCommands.push(
          { id: "agent-accept", label: "Agent: Accept all changes", icon: <AgentIcon className="w-4.5 h-4.5" />, action: () => { agent.editor?.commands.acceptAllAgentChanges(); onClose(); } },
          { id: "agent-reject", label: "Agent: Reject all changes", icon: <AgentIcon className="w-4.5 h-4.5" />, action: () => { agent.editor?.commands.rejectAllAgentChanges(); onClose(); } },
        );
      }
      const folderNote = isFolderNote(currentNote.id);
      if (folderNote) baseCommands.push(
        {
          id: isPinned ? "unpin-note" : "pin-note",
          label: isPinned ? "Unpin Current Note" : "Pin Current Note",
          icon: <PinIcon className="w-5 h-5 stroke-[1.3]" />,
          action: async () => {
            try {
              if (isPinned) {
                await unpinNote(currentNote.id);
              } else {
                await pinNote(currentNote.id);
              }
              onClose();
            } catch (error) {
              console.error("Failed to pin/unpin note:", error);
              toast.error(`Failed to ${isPinned ? "unpin" : "pin"} note`);
            }
          },
        },
      );
      baseCommands.push(...agentCommands);
      if (folderNote) baseCommands.push(
        {
          id: "duplicate-note",
          label: "Duplicate Current Note",
          icon: <CopyIcon className="w-4.5 h-4.5 stroke-[1.5]" />,
          action: async () => {
            try {
              const newNote = await duplicateNote(currentNote.id);
              await refreshNotes();
              selectNote(newNote.id);
              onClose();
            } catch (error) {
              console.error("Failed to duplicate note:", error);
            }
          },
        },
        {
          id: "delete-note",
          label: "Delete Current Note",
          icon: <TrashIcon className="w-4.5 h-4.5 stroke-[1.5]" />,
          action: () => {
            setNoteToDelete(currentNote.id);
            setDeleteDialogOpen(true);
          },
        },
      );
      baseCommands.push(
        {
          id: "copy-markdown",
          label: "Copy Markdown",
          icon: <CopyIcon className="w-4.5 h-4.5 stroke-[1.5]" />,
          action: async () => {
            try {
              await invoke("copy_to_clipboard", { text: currentNote.content });
              toast.success("Copied as Markdown");
              onClose();
            } catch (error) {
              console.error("Failed to copy markdown:", error);
              toast.error("Failed to copy");
            }
          },
        },
        {
          id: "copy-plain",
          label: "Copy Plain Text",
          icon: <CopyIcon className="w-4.5 h-4.5 stroke-[1.5]" />,
          action: async () => {
            try {
              const plainText = plainTextFromMarkdown(currentNote.content);
              await invoke("copy_to_clipboard", { text: plainText });
              toast.success("Copied as plain text");
              onClose();
            } catch (error) {
              console.error("Failed to copy plain text:", error);
              toast.error("Failed to copy");
            }
          },
        },
        {
          id: "copy-html",
          label: "Copy HTML",
          icon: <CopyIcon className="w-4.5 h-4.5 stroke-[1.5]" />,
          action: async () => {
            try {
              if (!editorRef?.current) {
                toast.error("Editor not available");
                return;
              }
              const html = editorRef.current.getHTML();
              await invoke("copy_to_clipboard", { text: html });
              toast.success("Copied as HTML");
              onClose();
            } catch (error) {
              console.error("Failed to copy HTML:", error);
              toast.error("Failed to copy");
            }
          },
        },
        {
          id: "download-pdf",
          label: "Print as PDF",
          icon: <DownloadIcon className="w-4.5 h-4.5 stroke-[1.5]" />,
          action: async () => {
            try {
              if (!editorRef?.current || !currentNote) {
                toast.error("Editor not available");
                return;
              }
              await downloadPdf(editorRef.current, currentNote.title);
              // Note: window.print() opens the print dialog but doesn't wait for user action
              // No success toast needed - the print dialog provides its own feedback
              onClose();
            } catch (error) {
              console.error("Failed to open print dialog:", error);
              toast.error("Failed to open print dialog");
            }
          },
        },
        {
          id: "download-markdown",
          label: "Export Markdown",
          icon: <DownloadIcon className="w-4.5 h-4.5 stroke-[1.5]" />,
          action: async () => {
            try {
              if (!currentNote) {
                toast.error("No note selected");
                return;
              }
              // Use live editor content with nbsp cleanup, fall back to saved content
              let markdown = currentNote.content;
              const editorInstance = editorRef?.current;
              if (editorInstance) {
                if (editorInstance.storage.markdown?.manager) {
                  markdown = serializeDocument(editorInstance);
                  markdown = markdown.replace(/&nbsp;|&#160;/g, " ");
                } else {
                  markdown = editorInstance.getText();
                }
              }
              const saved = await downloadMarkdown(markdown, currentNote.title);
              if (saved) {
                toast.success("Markdown saved successfully");
                onClose();
              }
            } catch (error) {
              console.error("Failed to download markdown:", error);
              toast.error("Failed to save markdown");
            }
          },
        },
      );
    }

    // Quick commit stages the entire Notes folder. Projects have their own review.
    if ((!currentNote || isFolderNote(currentNote.id)) && gitEnabled && gitAvailable && status?.isRepo) {
      const hasChanges = (status?.changedCount ?? 0) > 0;
      const canSync = status?.hasRemote && status?.hasUpstream && !isSyncing;

      if (hasChanges) {
        baseCommands.push({
          id: "git-commit",
          label: "Git: Quick Commit",
          icon: <GitCommitIcon className="w-4.5 h-4.5 stroke-[1.5]" />,
          action: async () => {
            const success = await commit("Quick commit from ChatGSD");
            if (success) {
              toast.success("Changes committed");
            } else {
              toast.error("Failed to commit");
            }
            onClose();
          },
        });
      }

      if (canSync) {
        baseCommands.push({
          id: "git-sync",
          label: "Git: Sync (Pull and Push)",
          icon: <RefreshCwIcon className="w-4.5 h-4.5 stroke-[1.5]" />,
          action: async () => {
            const result = await sync();
            if (result.ok) {
              toast.success(result.message);
            } else {
              toast.error(result.error);
            }
            onClose();
          },
        });
      }
    }

    // Focus mode and source toggle
    baseCommands.push(
      {
        id: "focus-mode",
        label: focusMode ? "Exit Focus Mode" : "Enter Focus Mode",
        shortcut: `${mod} ${shift} Enter`,
        icon: <ZenIcon className="w-4.5 h-4.5 stroke-[1.5]" />,
        action: () => {
          onToggleFocusMode?.();
          onClose();
        },
      },
      {
        id: "toggle-source",
        label: "Toggle Markdown Source",
        shortcut: `${mod} ${shift} M`,
        icon: <MarkdownIcon className="w-4.5 h-4.5 stroke-[1.5]" />,
        action: () => {
          window.dispatchEvent(new CustomEvent("toggle-source-mode"));
          onClose();
        },
      },
      {
        id: "toggle-listen",
        label: "Listen to Note",
        shortcut: `${mod} ${shift} L`,
        icon: <HeadphonesIcon className="w-4.5 h-4.5 stroke-[1.5]" />,
        action: () => {
          window.dispatchEvent(new CustomEvent("toggle-listen"));
          onClose();
        },
      },
    );

    // Open notes folder
    if (notesFolder) {
      baseCommands.push({
        id: "open-folder",
        label: "Open Notes Folder",
        icon: <FolderIcon className="w-4.5 h-4.5 stroke-[1.5]" />,
        action: async () => {
          try {
            await invoke("open_in_file_manager", { path: notesFolder });
            onClose();
          } catch (error) {
            console.error("Failed to open folder:", error);
            toast.error("Failed to open folder");
          }
        },
      });
    }

    // Keyboard shortcuts, settings, and theme commands at the bottom
    baseCommands.push(
      {
        id: "keyboard-shortcuts",
        label: "Keyboard Shortcuts",
        shortcut: `${mod} /`,
        icon: <KeyboardIcon className="w-4.5 h-4.5 stroke-[1.5]" />,
        action: () => {
          onOpenShortcuts?.();
          onClose();
        },
      },
      {
        id: "settings",
        label: "Settings",
        shortcut: `${mod} ,`,
        icon: <SettingsIcon className="w-4.5 h-4.5 stroke-[1.5]" />,
        action: () => {
          onOpenSettings?.();
          onClose();
        },
      },
      {
        id: "theme-light",
        label: `Switch Theme to Light Mode`,
        icon: <SwatchIcon className="w-4.5 h-4.5 stroke-[1.5]" />,
        action: () => {
          setTheme("light");
          onClose();
        },
      },
      {
        id: "theme-dark",
        label: `Switch Theme to Dark Mode`,
        icon: <SwatchIcon className="w-4.5 h-4.5 stroke-[1.5]" />,
        action: () => {
          setTheme("dark");
          onClose();
        },
      },
      {
        id: "theme-system",
        label: `Switch Theme to System Mode`,
        icon: <SwatchIcon className="w-4.5 h-4.5 stroke-[1.5]" />,
        action: () => {
          setTheme("system");
          onClose();
        },
      },
      ...LIGHT_THEMES.map((preset) => ({
        id: `light-theme-${preset.id}`,
        label: `Light Theme: ${preset.name}`,
        icon: <SwatchIcon className="w-4.5 h-4.5 stroke-[1.5]" />,
        action: () => {
          setLightTheme(preset.id);
          onClose();
        },
      })),
      ...DARK_THEMES.map((preset) => ({
        id: `dark-theme-${preset.id}`,
        label: `Dark Theme: ${preset.name}`,
        icon: <SwatchIcon className="w-4.5 h-4.5 stroke-[1.5]" />,
        action: () => {
          setDarkTheme(preset.id);
          onClose();
        },
      })),
    );

    return baseCommands;
  }, [
    createNote,
    currentNote,
    deleteNote,
    onClose,
    onOpenSettings,
    agent.toggle,
    onToggleAgentPanel,
    agent.editor,
    changes.length,
    setTheme,
    setLightTheme,
    setDarkTheme,
    gitEnabled,
    gitAvailable,
    status,
    commit,
    sync,
    isSyncing,
    selectNote,
    refreshNotes,
    settings,
    pinNote,
    unpinNote,
    focusMode,
    onToggleFocusMode,
    notesFolder,
    onOpenShortcuts,
  ]);

  // Debounced search (local state, doesn't affect sidebar): notes by their
  // words and meaning, and passages of notes and project files by meaning.
  useEffect(() => {
    if (!open) return;

    const trimmed = query.trim();
    if (!trimmed) {
      setLocalSearchResults([]);
      setPassages([]);
      return;
    }

    let current = true;
    const timer = setTimeout(async () => {
      try {
        const [results, matches] = await Promise.all([
          invoke<
            {
              id: string;
              title: string;
              preview: string;
              modified: number;
              score: number;
            }[]
          >("search_notes", { query: trimmed }),
          semanticSearch(trimmed, { limit: SEMANTIC_RESULTS, scope: "all" }).catch(() => []),
        ]);
        if (!current) return;
        setLocalSearchResults(results);
        setPassages(matches);
      } catch (err) {
        console.error("Search failed:", err);
      }
    }, 150);

    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [query, open]);

  // Clear local search when palette closes
  useEffect(() => {
    if (!open) {
      setLocalSearchResults([]);
      setPassages([]);
    }
  }, [open]);

  // Each file's best passage: where a note matched, and the project files that did.
  const notePassages = useMemo(() => bestPassages(passages, "note"), [passages]);
  const projectPassages = useMemo(
    () => (query.trim() ? [...bestPassages(passages, "project").values()].slice(0, MAX_PROJECT_RESULTS) : []),
    [passages, query],
  );

  // Use search results when searching, otherwise show all notes
  const filteredNotes = useMemo(() => {
    if (!query.trim()) return notes;
    return localSearchResults;
  }, [query, notes, localSearchResults]);

  // Memoize filtered commands
  const filteredCommands = useMemo(() => {
    if (!query.trim()) return commands;
    const queryLower = query.toLowerCase();
    return commands.filter((cmd) =>
      cmd.label.toLowerCase().includes(queryLower),
    );
  }, [query, commands]);

  // Memoize all items (commands first, then notes)
  const allItems = useMemo(
    () => [
      ...filteredCommands.map((cmd) => ({
        type: "command" as const,
        id: cmd.id,
        label: cmd.label,
        shortcut: cmd.shortcut,
        icon: cmd.icon,
        action: cmd.action,
      })),
      ...filteredNotes.slice(0, 10).map((note) => ({
        type: "note" as const,
        id: note.id,
        label: cleanTitle(note.title),
        preview: note.preview,
        action: () => {
          selectNote(note.id);
          onClose();
        },
      })),
      ...projectPassages.map((match) => ({
        type: "project" as const,
        id: match.docId,
        label: match.title,
        action: () => {
          void openFile(match.docId).catch(() => toast.error("Couldn't open the project file"));
          onClose();
        },
      })),
    ],
    [filteredNotes, filteredCommands, projectPassages, selectNote, onClose],
  );

  // Reset state when opened
  useEffect(() => {
    if (open) {
      setQuery("");
      setSelectedIndex(0);
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  }, [open]);

  // Reset selection when items change
  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  // Scroll selected item into view
  useEffect(() => {
    if (listRef.current) {
      const selectedItem = listRef.current.querySelector(
        `[data-index="${selectedIndex}"]`,
      );
      selectedItem?.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }, [selectedIndex]);

  const handleDeleteConfirm = useCallback(async () => {
    if (noteToDelete) {
      try {
        await deleteNote(noteToDelete);
        setNoteToDelete(null);
        setDeleteDialogOpen(false);
        onClose();
      } catch (error) {
        console.error("Failed to delete note:", error);
        toast.error("Failed to delete note");
      }
    }
  }, [noteToDelete, deleteNote, onClose]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      switch (e.key) {
        case "ArrowDown":
          e.preventDefault();
          e.stopPropagation();
          setSelectedIndex((i) => Math.min(i + 1, allItems.length - 1));
          break;
        case "ArrowUp":
          e.preventDefault();
          e.stopPropagation();
          setSelectedIndex((i) => Math.max(i - 1, 0));
          break;
        case "Enter":
          e.preventDefault();
          e.stopPropagation();
          if (allItems[selectedIndex]) {
            allItems[selectedIndex].action();
          }
          break;
        case "Escape":
          e.preventDefault();
          e.stopPropagation();
          onClose();
          break;
      }
    },
    [allItems, selectedIndex, onClose],
  );

  if (!open) return null;

  const commandsCount = filteredCommands.length;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center py-11 px-4 pointer-events-none">
      {/* Palette */}
      <div className="relative w-full h-full max-h-108 max-w-2xl bg-bg rounded-xl shadow-2xl overflow-hidden border border-border animate-slide-down flex flex-col pointer-events-auto">
        {/* Search input */}
        <div className="border-b border-border flex-none">
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Search notes or type a command..."
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            className="w-full px-4.5 py-3.5 text-[17px] bg-transparent outline-none text-text placeholder-text-muted/50"
          />
        </div>

        {/* Results */}
        <div ref={listRef} className="overflow-y-auto h-full p-2.5 flex-1">
          {allItems.length === 0 ? (
            <div className="text-sm font-medium opacity-50 text-text-muted p-2">
              No results found
            </div>
          ) : (
            <>
              {/* Commands section */}
              {filteredCommands.length > 0 && (
                <div className="space-y-0.5 mb-5">
                  <div className="text-sm font-medium text-text-muted px-2.5 py-1.5">
                    Commands
                  </div>
                  {filteredCommands.map((cmd, i) => {
                    return (
                      <div key={cmd.id} data-index={i}>
                        <CommandItem
                          label={cmd.label}
                          shortcut={cmd.shortcut}
                          icon={cmd.icon}
                          isSelected={selectedIndex === i}
                          onClick={cmd.action}
                        />
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Notes section */}
              {filteredNotes.length > 0 && (
                <div className="space-y-0.5">
                  <div className="text-sm font-medium text-text-muted px-2.5 py-1.5">
                    Notes
                  </div>
                  {filteredNotes.slice(0, 10).map((note, i) => {
                    const title = cleanTitle(note.title);
                    const firstLetter = title.charAt(0).toUpperCase();
                    const passage = notePassages.get(note.id);
                    // Clean subtitle: treat whitespace-only or &nbsp; as empty
                    const cleanSubtitle = passage
                      ? passageSubtitle(passage)
                      : note.preview
                          ?.replace(/&nbsp;/g, " ")
                          .replace(/\u00A0/g, " ")
                          .trim();
                    const index = commandsCount + i;
                    return (
                      <div key={note.id} data-index={index}>
                        <CommandItem
                          label={title}
                          subtitle={cleanSubtitle}
                          iconText={firstLetter}
                          variant="note"
                          isSelected={selectedIndex === index}
                          onClick={allItems[index].action}
                        />
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Project files that match by meaning */}
              {projectPassages.length > 0 && (
                <div className="space-y-0.5 mt-5">
                  <div className="text-sm font-medium text-text-muted px-2.5 py-1.5">
                    Projects
                  </div>
                  {projectPassages.map((match, i) => {
                    const index = commandsCount + Math.min(filteredNotes.length, 10) + i;
                    return (
                      <div key={match.docId} data-index={index}>
                        <CommandItem
                          label={match.title}
                          subtitle={passageSubtitle(match, match.projectName)}
                          iconText={match.title.charAt(0).toUpperCase()}
                          variant="note"
                          isSelected={selectedIndex === index}
                          onClick={allItems[index].action}
                        />
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Delete confirmation dialog */}
      <AlertDialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete note?</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently delete the note and all its content. This
              action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={handleDeleteConfirm}>
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
