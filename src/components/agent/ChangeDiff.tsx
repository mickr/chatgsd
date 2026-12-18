import { useEffect, useRef } from "react";
import type { FileDiff } from "@pierre/diffs";

/** Passage excerpts omit end-of-file newline warnings. Git previews keep them. */
export function mountChangeDiff(container: HTMLElement, before: string, after: string, name: string, wholeFile = false) {
  let disposed = false;
  let viewer: FileDiff | undefined;
  container.textContent = "Loading diff…";
  void import("@pierre/diffs").then(({ FileDiff }) => {
    if (disposed) return;
    container.textContent = "";
    viewer = new FileDiff({
      theme: { dark: "pierre-dark", light: "pierre-light" },
      themeType: document.documentElement.classList.contains("dark") ? "dark" : "light",
      diffStyle: "unified",
      lineDiffType: "word-alt",
      diffIndicators: "classic",
      disableFileHeader: true,
      disableLineNumbers: true,
      overflow: "wrap",
      hunkSeparators: "line-info-basic",
    });
    const file = (contents: string) => ({
      name: wholeFile ? name : `${name}.md`,
      contents: !wholeFile && contents && !contents.endsWith("\n") ? `${contents}\n` : contents,
      lang: "markdown" as const,
    });
    viewer.render({
      oldFile: file(before),
      newFile: file(after),
      containerWrapper: container,
    });
  }).catch((error: unknown) => {
    if (!disposed) container.textContent = `Couldn't show this diff: ${error instanceof Error ? error.message : String(error)}`;
  });
  return () => { disposed = true; viewer?.cleanUp(); };
}

export function ChangeDiff({ before, after, name, wholeFile }: { before: string; after: string; name: string; wholeFile?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (ref.current) return mountChangeDiff(ref.current, before, after, name, wholeFile);
  }, [before, after, name, wholeFile]);
  return <div ref={ref} className="agent-change-diff" />;
}
