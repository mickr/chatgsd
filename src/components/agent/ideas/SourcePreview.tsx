import { useMemo, useState } from "react";
import type { passageSearch } from "../../../lib/agent/ideas/passages";
import type { Source } from "../../../lib/agent/ideas/types";

export function SourcePreview({ source, search, children }: {
  source: Source;
  search: ReturnType<typeof passageSearch>;
  children?: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const excerpt = useMemo(() => open ? search(source.text) : undefined, [open, search, source.text]);
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{source.kind} · {source.truncated ? "Excerpt" : "Preview"}</summary>
    {source.truncated && <p>Only part of this source is available. {source.kind === "url"
      ? "Enable web research to fetch the full page."
      : source.kind === "pdf" ? "Only selectable text can be searched." : ""}</p>}
    {excerpt?.partial && <strong>Relevant passages</strong>}
    {excerpt?.passages.map((passage, index) => <p key={index}>{passage}</p>)}
    {children}
  </details>;
}
