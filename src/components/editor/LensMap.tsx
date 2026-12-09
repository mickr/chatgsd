import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { Editor } from "@tiptap/core";
import { workThroughRisksLabel } from "../../lib/agent/lens/actions";
import { LENS_GUIDE } from "../../lib/agent/lens/guide";
import { lensMap, type MapFinding, type MapSection } from "../../lib/agent/lens/map";
import { LensGlyph } from "../agent/lens/LensGlyph";
import { pageZoom } from "./LensGutter";
import { readingLensKey, readingLensRoleMarks } from "./ReadingLens";

const COLLAPSED_KEY = "chatgsd.lensMap.collapsed";
const OUTLINE_WIDTH = 248;
const RAIL_WIDTH = 14;
const WINDOW_MARGIN = 14;
const PROSE_GAP = 14;
const GAP = 8;
const LANDING_VIEW_FRACTION = 0.3;
const ARRIVAL_LIMIT_MS = 2000;
const TAKEOVER_EVENTS = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

interface Measured {
  topByPos: Map<number, number>;
  height: number;
  viewTop: number;
  viewHeight: number;
}

interface Flash {
  key: number;
  tone: string;
  top: number;
  height: number;
  left: number;
  width: number;
}

interface Linked {
  key: string;
  source: "rail" | "outline";
}

const findingKey = (finding: MapFinding) => `${finding.from}:${finding.to}`;
const kindTitles = (finding: MapFinding) => finding.kinds.map((kind) => LENS_GUIDE[kind].title).join(" · ");

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === "true";
  } catch {
    return false;
  }
}

function coordsAt(editor: Editor, pos: number): { top: number; bottom: number } | null {
  if (pos < 0 || pos > editor.state.doc.content.size) return null;
  try {
    const { top, bottom } = editor.view.coordsAtPos(pos);
    return Number.isFinite(top) ? { top, bottom } : null;
  } catch {
    return null;
  }
}

function roomFor(containerWidth: number, proseMaxWidth: number, mapWidth: number): number {
  const needed = mapWidth + WINDOW_MARGIN + PROSE_GAP;
  return (containerWidth - Math.min(proseMaxWidth, containerWidth)) / 2 >= needed ? 0 : needed;
}

/**
 * Calls `onArrive` once the scroll `jump` starts reaches `target`. Returns
 * the cancel. Leaving `target` unreached opens nothing: the writer taking the
 * scroll over, a `scrollend` short of it, or `ARRIVAL_LIMIT_MS` passing.
 */
function openOnArrival(scroller: HTMLElement, target: number, jump: () => void, onArrive: () => void): () => void {
  const stop = () => {
    clearTimeout(limit);
    scroller.removeEventListener("scroll", check);
    scroller.removeEventListener("scrollend", stop);
    for (const type of TAKEOVER_EVENTS) scroller.removeEventListener(type, stop);
  };
  const check = () => {
    if (Math.abs(scroller.scrollTop - target) >= 1) return;
    stop();
    onArrive();
  };
  const limit = setTimeout(stop, ARRIVAL_LIMIT_MS);
  scroller.addEventListener("scroll", check, { passive: true });
  // Arrival is checked on every scroll first, so a scrollend still listening means the jump stopped short.
  scroller.addEventListener("scrollend", stop);
  for (const type of TAKEOVER_EVENTS) scroller.addEventListener(type, stop, { passive: true });
  jump();
  // Already there, or an instant jump that has landed without a scroll event yet.
  check();
  return stop;
}

/**
 * A map of the note at the editor's right edge. `onOpen` shows a finding's
 * card once the note has scrolled to it. The writer's cursor and focus stay
 * where they were throughout.
 */
export function LensMap({
  editor,
  scrollContainerRef,
  onOpen,
  canAct = true,
  onWorkThroughRisks,
}: {
  editor: Editor;
  scrollContainerRef?: RefObject<HTMLDivElement | null>;
  onOpen?: (finding: MapFinding) => void;
  canAct?: boolean;
  onWorkThroughRisks?: () => void;
}) {
  const [sections, setSections] = useState<MapSection[]>([]);
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [measured, setMeasured] = useState<Measured | null>(null);
  const [flash, setFlash] = useState<Flash | null>(null);
  const [linked, setLinked] = useState<Linked | null>(null);
  const sectionsRef = useRef(sections);
  sectionsRef.current = sections;
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  const cancelPendingOpenRef = useRef<(() => void) | null>(null);

  const container = useCallback(
    () =>
      scrollContainerRef?.current ??
      (editor.isDestroyed ? null : editor.view.dom.closest<HTMLElement>("[data-editor-scroll]")),
    [editor, scrollContainerRef],
  );

  useEffect(() => {
    let lastMarks: unknown = null;
    const rebuild = () => {
      if (editor.isDestroyed) return;
      const marks = readingLensKey.getState(editor.state)?.marks ?? null;
      if (marks === lastMarks) return;
      lastMarks = marks;
      const next = lensMap(editor.state.doc, readingLensRoleMarks(editor.state));
      setSections((current) => (JSON.stringify(current) === JSON.stringify(next) ? current : next));
    };
    rebuild();
    editor.on("transaction", rebuild);
    return () => {
      editor.off("transaction", rebuild);
    };
  }, [editor]);

  useEffect(() => () => cancelPendingOpenRef.current?.(), []);

  const findings = sections.flatMap((section) => section.findings);
  const riskCount = findings.filter((finding) => finding.kinds.includes("risk")).length;
  const width = RAIL_WIDTH + (collapsed ? 0 : OUTLINE_WIDTH + GAP);

  useLayoutEffect(() => {
    const scroller = container();
    if (!scroller || editor.isDestroyed || !findings.length) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      if (editor.isDestroyed) return;
      const maxWidth = getComputedStyle(editor.view.dom).maxWidth;
      const room = `${roomFor(scroller.clientWidth, maxWidth.endsWith("px") ? parseFloat(maxWidth) : Infinity, width)}px`;
      if (scroller.style.paddingRight !== room) scroller.style.paddingRight = room;
      const box = scroller.getBoundingClientRect();
      const zoom = pageZoom();
      const topByPos = new Map<number, number>();
      for (const { heading, findings: under } of sectionsRef.current) {
        for (const pos of [...(heading ? [heading.pos + 1] : []), ...under.map((finding) => finding.from)]) {
          const coords = coordsAt(editor, pos);
          if (coords) topByPos.set(pos, (coords.top - box.top) / zoom + scroller.scrollTop);
        }
      }
      setMeasured({ topByPos, height: scroller.scrollHeight, viewTop: scroller.scrollTop, viewHeight: scroller.clientHeight });
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    measure();
    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
    resize?.observe(scroller);
    resize?.observe(editor.view.dom);
    scroller.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      resize?.disconnect();
      scroller.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      scroller.style.removeProperty("padding-right");
    };
  }, [editor, container, sections, findings.length, width]);

  const toggle = () => {
    setCollapsed((open) => {
      try {
        localStorage.setItem(COLLAPSED_KEY, String(!open));
      } catch {}
      return !open;
    });
  };

  const goTo = (from: number, to: number, tone: string, finding?: MapFinding) => {
    const scroller = container();
    if (!scroller || editor.isDestroyed) return;
    const start = coordsAt(editor, from);
    const end = coordsAt(editor, to) ?? start;
    if (!start || !end) return;
    const zoom = pageZoom();
    const box = scroller.getBoundingClientRect();
    const prose = editor.view.dom.getBoundingClientRect();
    const top = (start.top - box.top) / zoom + scroller.scrollTop;
    // The browser clamps a scroll to the content, so the jump arrives where the clamp puts it.
    const target = Math.min(
      Math.max(0, top - scroller.clientHeight * LANDING_VIEW_FRACTION),
      Math.max(0, scroller.scrollHeight - scroller.clientHeight),
    );
    setFlash((current) => ({
      key: (current?.key ?? 0) + 1,
      tone,
      top,
      height: Math.max(end.bottom - start.top, start.bottom - start.top) / zoom,
      left: (prose.left - box.left) / zoom,
      width: prose.width / zoom,
    }));

    cancelPendingOpenRef.current?.();
    cancelPendingOpenRef.current = null;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const jump = () => scroller.scrollTo({ top: target, behavior: reduced ? "auto" : "smooth" });
    if (!finding) return jump();
    cancelPendingOpenRef.current = openOnArrival(scroller, target, jump, () => {
      if (!editor.isDestroyed) onOpenRef.current?.(finding);
    });
  };

  const scroller = container();
  const area = scroller?.parentElement;
  if (!findings.length || !scroller || !area) return null;

  const fraction = (pos: number) => {
    const top = measured?.topByPos.get(pos);
    return measured && top !== undefined && measured.height > 0 ? Math.min(1, Math.max(0, top / measured.height)) : null;
  };
  const inView = (pos: number) => {
    const top = measured?.topByPos.get(pos);
    return top !== undefined && measured !== null && top >= measured.viewTop && top < measured.viewTop + measured.viewHeight;
  };
  const link = (key: string, source: Linked["source"]) => ({
    onMouseEnter: () => setLinked({ key, source }),
    onMouseLeave: () => setLinked((current) => (current?.key === key ? null : current)),
    onFocus: () => setLinked({ key, source }),
    onBlur: () => setLinked((current) => (current?.key === key ? null : current)),
  });
  const viewStart = measured && measured.height > 0 ? measured.viewTop / measured.height : 0;
  const viewSize = measured && measured.height > 0 ? Math.min(1, measured.viewHeight / measured.height) : 1;

  return (
    <>
      {createPortal(
        <aside className="lens-map" aria-label="Map of the note" style={{ width, right: WINDOW_MARGIN }}>
          {!collapsed && (
            <nav className="lens-map-outline" aria-label="Outline" style={{ width: OUTLINE_WIDTH }}>
              {riskCount > 0 && onWorkThroughRisks && (
                <button
                  type="button"
                  className="lens-map-action lens-tone-caution"
                  disabled={!canAct}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={onWorkThroughRisks}
                >
                  <LensGlyph kind="risk" />
                  <span>{workThroughRisksLabel(riskCount)}</span>
                </button>
              )}
              <ol className="lens-map-list">
                {sections.map(({ heading, findings: under }) => (
                  <li key={heading ? `h:${heading.pos}` : "top"} className="lens-map-section">
                    {heading && (
                      <button
                        type="button"
                        className="lens-map-heading"
                        data-level={heading.level}
                        data-empty={under.length === 0 || undefined}
                        data-in-view={inView(heading.pos + 1) || undefined}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => goTo(heading.pos + 1, heading.pos + 1, "none")}
                      >
                        {heading.text}
                      </button>
                    )}
                    {under.map((finding) => {
                      const key = findingKey(finding);
                      return (
                        <button
                          key={key}
                          type="button"
                          className={`lens-map-finding lens-tone-${LENS_GUIDE[finding.kinds[0]].tone}`}
                          data-dotted={finding.certainty === "dotted" || undefined}
                          data-in-view={inView(finding.from) || undefined}
                          data-linked={linked?.key === key || undefined}
                          aria-label={`${kindTitles(finding)}: ${finding.text}`}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => goTo(finding.from, finding.to, LENS_GUIDE[finding.kinds[0]].tone, finding)}
                          {...link(key, "outline")}
                        >
                          <span className="lens-map-finding-glyph">
                            <LensGlyph kind={finding.kinds[0]} />
                          </span>
                          <span className="lens-map-finding-body">
                            <span className="lens-map-finding-text">{finding.text}</span>
                            <span className="lens-map-finding-kinds">
                              {finding.kinds.map((kind) => (
                                <span key={kind} className={`lens-map-kind lens-tone-${LENS_GUIDE[kind].tone}`}>
                                  {LENS_GUIDE[kind].title}
                                </span>
                              ))}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </li>
                ))}
              </ol>
            </nav>
          )}
          <div className="lens-map-rail" style={{ width: RAIL_WIDTH }}>
            <button
              type="button"
              className="lens-map-toggle"
              aria-expanded={!collapsed}
              aria-label={collapsed ? "Show the outline" : "Hide the outline"}
              title={collapsed ? "Show the outline" : "Hide the outline"}
              onMouseDown={(event) => event.preventDefault()}
              onClick={toggle}
            >
              <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                {collapsed ? <path d="M10 3.5L5.5 8l4.5 4.5" /> : <path d="M6 3.5L10.5 8 6 12.5" />}
              </svg>
            </button>
            <div className="lens-map-track">
              <span className="lens-map-view" aria-hidden="true" style={{ top: `${viewStart * 100}%`, height: `${viewSize * 100}%` }} />
              {findings.map((finding) => {
                const at = fraction(finding.from);
                if (at === null) return null;
                const key = findingKey(finding);
                const tone = LENS_GUIDE[finding.kinds[0]].tone;
                return (
                  <button
                    key={key}
                    type="button"
                    className={`lens-map-tick lens-tone-${tone}`}
                    data-dotted={finding.certainty === "dotted" || undefined}
                    data-linked={linked?.key === key || undefined}
                    aria-label={`${kindTitles(finding)}: ${finding.text}`}
                    style={{ top: `${at * 100}%` }}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => goTo(finding.from, finding.to, tone, finding)}
                    {...link(key, "rail")}
                  >
                    {collapsed && linked?.key === key && linked.source === "rail" && (
                      <span className="lens-map-tip" aria-hidden="true">
                        <span className="lens-map-tip-kind">{kindTitles(finding)}</span>
                        <span className="lens-map-tip-text">{finding.text}</span>
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </aside>,
        area,
      )}
      {flash &&
        createPortal(
          <span
            key={flash.key}
            className={`lens-map-flash lens-tone-${flash.tone}`}
            aria-hidden="true"
            style={{ top: flash.top, height: flash.height, left: flash.left, width: flash.width }}
            onAnimationEnd={() => setFlash(null)}
          />,
          scroller,
        )}
    </>
  );
}
