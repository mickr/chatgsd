import type { ReactNode } from "react";
import type { TranscriptItem } from "../../context/AgentContext";

const reads = new Set(["read_document", "read_notes", "find_in_note", "resolve_reference", "web_fetch"]);
const searches = new Set(["research", "web_search", "semantic_search", "search_notes", "search_projects", "list_notes", "list_projects"]);
function routine(item: TranscriptItem) {
  return item.type === "tool" && item.ok !== false && (reads.has(item.name) || searches.has(item.name));
}

/** Collapse only adjacent reads. Keep each tool's original transcript anchor. */
export function replyActivity(items: TranscriptItem[], render: (item: TranscriptItem, index: number) => ReactNode) {
  const rows: ReactNode[] = [];
  for (let i = 0; i < items.length;) {
    const from = i;
    let read = 0, searched = 0, running = 0;
    while (i < items.length && routine(items[i])) {
      const item = items[i++];
      if (item.type !== "tool") continue;
      if (item.ok === undefined) running++;
      else if (reads.has(item.name)) read++;
      else searched++;
    }
    if (i === from) {
      rows.push(render(items[i], i));
      i++;
    }
    else if (i === from + 1) rows.push(render(items[from], from));
    else {
      const summary = [
        read && (read === 1 ? "1 read" : read + " reads"),
        searched && (searched === 1 ? "1 search" : searched + " searches"),
        running && running + " in progress",
      ].filter(Boolean).join(" · ");
      rows.push(<details key={"reads-" + items[from].id} className="agent-panel-tool reply-activity">
        <summary>{summary}</summary>
        {items.slice(from, i).map((item, offset) => render(item, from + offset))}
      </details>);
    }
  }
  return rows;
}
