const eventName = "flush-project-save";

/** Rich editing drops a terminating newline, and textareas normalize CRLF.
 * Keep the checkout's conventions without undoing explicit source edits. */
export function projectMarkdown(content: string, base: string, sourceMode: boolean) {
  if (!sourceMode && content && base.endsWith("\n") && !content.endsWith("\n")) {
    content += "\n";
  }
  if (base.includes("\r\n") && !/(^|[^\r])\n/.test(base)) {
    return content.replace(/\r?\n/g, "\r\n");
  }
  return content;
}

interface SaveRequest {
  root: string;
  wait: (save: Promise<void>) => void;
}

/** The sidebar can be open with or without a mounted editor. */
export async function flushProjectSave(root: string) {
  const saves: Promise<void>[] = [];
  window.dispatchEvent(
    new CustomEvent<SaveRequest>(eventName, {
      detail: { root, wait: (save) => saves.push(save) },
    }),
  );
  await Promise.all(saves);
}

export function onFlushProjectSave(save: (root: string) => Promise<void>) {
  const listener = (event: Event) => {
    const { root, wait } = (event as CustomEvent<SaveRequest>).detail;
    wait(save(root));
  };
  window.addEventListener(eventName, listener);
  return () => window.removeEventListener(eventName, listener);
}
