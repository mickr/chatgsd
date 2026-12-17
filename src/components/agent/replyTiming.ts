import type { Conversation } from "../../context/AgentContext";

const words = /[\p{L}\p{N}\p{Extended_Pictographic}]/u;

/** Development-only Send to first visible answer. Keep layout and paint
 * separate. Tool activity, partial UI blocks and delimiters are not answers. */
export function watchReply(log: HTMLElement, before: Conversation, start: number) {
  const anchor = before.items[before.items.length - 1]?.id;
  const answers = new Set<string>();
  let request: string | undefined;
  let frame: number | undefined;
  let laidOut = false;
  let complete = false;
  let done = false;
  performance.measure("chat:route", { start });
  const timeout = window.setTimeout(() => finish(false), 60_000);

  function finish(visible: boolean) {
    if (done) return;
    done = true;
    performance.measure(visible ? "chat:visible" : "chat:unobserved", { start });
    window.clearTimeout(timeout);
    if (frame !== undefined) cancelAnimationFrame(frame);
    log.removeEventListener("scroll", schedule);
    window.removeEventListener("resize", schedule);
    document.removeEventListener("visibilitychange", schedule);
  }

  function blocks() {
    return [...log.querySelectorAll<HTMLElement>("[data-transcript-item] > .agent-panel-markdown .agent-panel-prose")]
      .filter(node => answers.has(node.closest<HTMLElement>("[data-transcript-item]")!.dataset.transcriptItem!)
        && words.test(node.textContent ?? ""));
  }
  function paint() {
    frame = undefined;
    if (document.visibilityState === "visible" && log.isConnected) {
      const bounds = log.getBoundingClientRect();
      for (const node of blocks()) {
        if (!words.test(node.innerText ?? "")) continue;
        const rect = node.getBoundingClientRect();
        if (rect.height > 0 && rect.width > 0 && rect.top < bounds.bottom && rect.bottom > bounds.top &&
            rect.left < bounds.right && rect.right > bounds.left) return finish(true);
      }
    }
    if (complete) finish(false);
  }
  function schedule() {
    if (!done && frame === undefined) frame = requestAnimationFrame(paint);
  }
  log.addEventListener("scroll", schedule, { passive: true });
  window.addEventListener("resize", schedule);
  document.addEventListener("visibilitychange", schedule);

  return {
    cancel: () => finish(false),
    update(next: Conversation) {
      if (done) return;
      if (next.cancelled || next.error || (before.sessionId && next.sessionId !== before.sessionId)) return finish(false);
      // A tool or thought can come after the answer in the same commit.
      const from = anchor ? next.items.findIndex(item => item.id === anchor) + 1 : 0;
      if (anchor && !from) return finish(false);
      const turn = next.items.slice(from);
      const first = turn.find(item => item.type === "user");
      if (!first) return;
      if (request && first.id !== request) return finish(false);
      request = first.id;
      answers.clear();
      for (const item of turn) {
        if (item.type === "user" && item.id !== request) return finish(false);
        if (item.type === "text" && !item.researchId) answers.add(item.id);
      }
      if (!laidOut && answers.size && blocks().length) {
        performance.measure("chat:layout", { start });
        laidOut = true;
      }
      complete = !next.runId && answers.size > 0;
      if (laidOut || complete) schedule();
    },
  };
}
