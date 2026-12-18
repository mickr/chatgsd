import { useEffect, useRef } from "react";
import { useNotes } from "../../context/NotesContext";
import { NoteIcon, XIcon } from "../icons";

export function StandaloneFiles() {
  const { standaloneFiles, selectedNoteId, selectNote, removeStandaloneFile, notesFolder } = useNotes();
  const active = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    active.current?.scrollIntoView?.({ block: "nearest" });
  }, [selectedNoteId]);

  if (!standaloneFiles.length) return null;
  const counts = new Map<string, number>();
  const rows = standaloneFiles.map(path => {
    const separator = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    const name = path.slice(separator + 1);
    counts.set(name, (counts.get(name) ?? 0) + 1);
    return { path, name, folder: path.slice(0, separator + 1) };
  });

  return (
    <section
      aria-label="Standalone files"
      className={`flex min-h-0 flex-col border-border ${notesFolder ? "max-h-[25%] border-t" : "flex-1"}`}
    >
      <h2 className="px-4 py-2 text-sm font-medium text-text-muted">Standalone files</h2>
      <div className="min-h-0 overflow-y-auto px-1.5 pb-1.5">
        {rows.map(({ path, name, folder }) => {
          const selected = selectedNoteId === path;
          const duplicate = counts.get(name) !== 1;
          return (
            <div key={path} className={`group flex items-center rounded-md hover:bg-bg-muted ${selected ? "bg-bg-muted" : ""}`}>
              <button
                type="button"
                ref={selected ? active : undefined}
                className="flex min-w-0 flex-1 items-center gap-1.5 px-2 py-1.5 text-left text-sm text-text"
                title={path}
                aria-current={selected ? "page" : undefined}
                onClick={() => void selectNote(path)}
              >
                <NoteIcon className="h-4 w-4 shrink-0 stroke-[1.6] opacity-50" />
                <span className="min-w-0">
                  <span className="block truncate">{name}</span>
                  {duplicate && <span className="block truncate text-xs text-text-muted" dir="rtl"><bdi dir="ltr">{folder}</bdi></span>}
                </span>
              </button>
              {!selected && (
                <button
                  type="button"
                  title="Remove from sidebar"
                  aria-label={`Remove ${duplicate ? path : name} from sidebar`}
                  className="mr-1 rounded p-1 text-text-muted opacity-0 hover:text-text focus:opacity-100 group-hover:opacity-100"
                  onClick={() => removeStandaloneFile(path)}
                >
                  <XIcon className="h-4 w-4" />
                </button>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
