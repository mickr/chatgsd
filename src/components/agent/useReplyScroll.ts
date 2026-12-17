import { useCallback, useLayoutEffect, useRef, useState } from "react";

// Track intent before the layout grows. Checking distance after appending
// a large paragraph would mistake the new paragraph for a scroll upwards.
export function useReplyScroll(visible: boolean, note: string | undefined, active: boolean, firstId?: string) {
  const scroll = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [behind, setBehind] = useState(false);
  const latest = useCallback(() => {
    following.current = true;
    setBehind(false);
    const log = scroll.current;
    if (log) log.scrollTop = log.scrollHeight;
  }, []);
  useLayoutEffect(() => {
    const log = scroll.current;
    if (!log || !visible || !active) return;
    latest();
    const onScroll = () => {
      following.current = log.scrollHeight - log.scrollTop - log.clientHeight < 8;
      setBehind(!following.current);
    };
    const pause = () => {
      following.current = false;
      setBehind(true);
    };
    const selection = () => {
      const range = window.getSelection();
      if (range && !range.isCollapsed && log.contains(range.anchorNode)) pause();
    };
    const focus = (event: FocusEvent) => {
      if (event.target instanceof Element && event.target.closest("table,pre,.reply-figure")) pause();
    };
    const onResize = () => {
      if (following.current) latest();
    };
    const observer = new ResizeObserver(onResize);
    log.addEventListener("load", onResize, true);
    log.addEventListener("scroll", onScroll, { passive: true });
    log.addEventListener("focusin", focus);
    document.addEventListener("selectionchange", selection);
    observer.observe(log);
    return () => {
      log.removeEventListener("load", onResize, true);
      log.removeEventListener("scroll", onScroll);
      log.removeEventListener("focusin", focus);
      document.removeEventListener("selectionchange", selection);
      observer.disconnect();
    };
  }, [visible, note, active, latest]);
  const previousFirst = useRef(firstId);
  useLayoutEffect(() => {
    // Opening history or clearing a chat resets the reader. The first reply
    // appearing in an empty chat must respect a selection already in progress.
    if (previousFirst.current && previousFirst.current !== firstId) latest();
    previousFirst.current = firstId;
  }, [firstId, latest]);
  useLayoutEffect(() => {
    const log = scroll.current;
    if (visible && following.current && log) log.scrollTop = log.scrollHeight;
  });
  return { scroll, behind, latest };
}
