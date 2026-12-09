import {
  Fragment,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type { Editor } from "@tiptap/core";
import type { Transaction } from "@tiptap/pm/state";
import type { LensLabel, LensRole } from "../../lib/agent/lens/types";
import { argumentMapState } from "./ArgumentMap";
import { LENS_GUTTER_WORDS } from "./NoteLensPopover";
import {
  markRank,
  readingLensKey,
  type MarkClickHandler,
  type PositionedMark,
} from "./ReadingLens";

const LINE_TOP_TOLERANCE_PX = 2;
const LABEL_GAP_PX = 12;
const EDGE_PADDING_PX = 8;
const LABEL_HORIZONTAL_PAD_PX = 4;
const CHAR_WIDTH_PX = 6.2;
const MAX_GUTTER_WIDTH_PX = 160;
const MAX_GUTTER_RATIO = 0.35;
const MIN_LINE_HEIGHT_PX = 16;
const BINARY_SEARCH_THRESHOLD = 64;
const BINARY_SEARCH_SLACK = 8;
/** How far right of the labels' edge a run's bracket sits, inside the gap before the text. */
const RUN_BRACKET_OFFSET_PX = 5;

interface GutterToken {
  key: string;
  text: string;
  className: string;
}

/** The bracket beside a run of lines sharing one meaning label, from the line's top. */
interface GutterRun {
  label: LensLabel;
  size: number;
  height: number;
}

interface GutterLine {
  top: number;
  height: number;
  tokens: GutterToken[];
  run: GutterRun | null;
  ariaLabel: string;
  firstMark: PositionedMark;
  estimatedWidth: number;
}

interface GutterLayout {
  container: HTMLElement;
  anchorX: number;
  maxLabelWidth: number;
  height: number;
  lines: GutterLine[];
}

interface MeasuredMark {
  entry: PositionedMark;
  localTop: number;
  localBottom: number;
  /** For a run, the bottom of its last line. */
  runBottom?: number;
}

const ROLE_ORDER: readonly LensRole[] = ["main", "cornerstone", "key_fact", "picked"];

interface LineBucket {
  top: number;
  height: number;
  firstMark: PositionedMark;
  roleCertainty: Map<LensRole, "solid" | "dotted">;
  riskCertainty: "solid" | "dotted" | null;
  meaningOrder: LensLabel[];
  meaningCertainty: Map<LensLabel, "solid" | "dotted">;
  run: GutterRun | null;
  hasMissing: boolean;
  hasUnknown: boolean;
}

/** The interface zoom on the root (ThemeContext). Client rects are zoomed; scroll offsets and styles aren't. */
export function pageZoom(): number {
  return Number.parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
}

function isGutterMark(entry: PositionedMark): boolean {
  if (entry.mark.kind !== "backing") return true;
  return entry.mark.verdict === "missing" || entry.mark.verdict === "unknown";
}

function compareReadingOrder(a: PositionedMark, b: PositionedMark): number {
  if (a.from !== b.from) return a.from - b.from;
  return markRank(b.mark) - markRank(a.mark);
}

function safeCoordsAtPos(
  editor: Editor,
  pos: number,
  docSize: number,
): { top: number; bottom: number } | null {
  if (pos < 0 || pos > docSize) return null;
  try {
    const coords = editor.view.coordsAtPos(pos);
    if (!Number.isFinite(coords.top) || !Number.isFinite(coords.bottom)) return null;
    return { top: coords.top, bottom: coords.bottom };
  } catch {
    return null;
  }
}

function measureRange(
  marks: readonly PositionedMark[],
  editor: Editor,
  docSize: number,
  boxTop: number,
  scrollTop: number,
  zoom: number,
  viewHeight: number,
): MeasuredMark[] {
  const toLocal = (clientY: number) => (clientY - boxTop) / zoom + scrollTop;
  const measureAt = (index: number): MeasuredMark | null => {
    const entry = marks[index];
    const coords = safeCoordsAtPos(editor, entry.from, docSize);
    if (!coords) return null;
    const measured: MeasuredMark = {
      entry,
      localTop: toLocal(coords.top),
      localBottom: toLocal(coords.bottom),
    };
    if (entry.mark.kind === "meaning" && entry.mark.run) {
      // The end of a run sits at the end of its last line, so step back inside it.
      const end = safeCoordsAtPos(editor, Math.max(entry.from, entry.to - 1), docSize);
      if (end) measured.runBottom = toLocal(end.bottom);
    }
    return measured;
  };

  if (viewHeight <= 0) {
    const all: MeasuredMark[] = [];
    for (let i = 0; i < marks.length; i++) {
      const measured = measureAt(i);
      if (measured) all.push(measured);
    }
    return all;
  }

  const rangeTop = scrollTop - viewHeight;
  const rangeBottom = scrollTop + viewHeight * 2;
  let start = 0;
  let end = marks.length;

  if (marks.length > BINARY_SEARCH_THRESHOLD) {
    let lo = 0;
    let hi = marks.length;
    let probeFailed = false;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const sample = measureAt(mid);
      if (!sample) {
        probeFailed = true;
        break;
      }
      if (sample.localBottom < rangeTop) lo = mid + 1;
      else hi = mid;
    }

    if (!probeFailed) {
      start = Math.max(0, lo - BINARY_SEARCH_SLACK);
      lo = start;
      hi = marks.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const sample = measureAt(mid);
        if (!sample) {
          probeFailed = true;
          break;
        }
        if (sample.localTop <= rangeBottom) lo = mid + 1;
        else hi = mid;
      }
      if (!probeFailed) {
        end = Math.min(marks.length, lo + BINARY_SEARCH_SLACK);
      } else {
        start = 0;
        end = marks.length;
      }
    }
  }

  const visible: MeasuredMark[] = [];
  for (let i = start; i < end; i++) {
    const measured = measureAt(i);
    if (!measured) continue;
    if (measured.localBottom >= rangeTop && measured.localTop <= rangeBottom) {
      visible.push(measured);
    }
  }
  return visible;
}

function buildGutterLines(measured: readonly MeasuredMark[]): GutterLine[] {
  const buckets: LineBucket[] = [];

  for (const item of measured) {
    const top = Math.round(item.localTop);
    const height = Math.max(0, Math.round(item.localBottom - item.localTop));
    let bucket = buckets.find((candidate) => Math.abs(candidate.top - top) <= LINE_TOP_TOLERANCE_PX);
    if (!bucket) {
      bucket = {
        top,
        height,
        firstMark: item.entry,
        roleCertainty: new Map(),
        riskCertainty: null,
        meaningOrder: [],
        meaningCertainty: new Map(),
        run: null,
        hasMissing: false,
        hasUnknown: false,
      };
      buckets.push(bucket);
    } else {
      if (height > bucket.height) bucket.height = height;
      if (markRank(item.entry.mark) > markRank(bucket.firstMark.mark)) {
        bucket.firstMark = item.entry;
      }
    }

    const { mark } = item.entry;
    if (mark.kind === "role") {
      const prior = bucket.roleCertainty.get(mark.role);
      if (!prior || (prior === "dotted" && mark.certainty === "solid")) {
        bucket.roleCertainty.set(mark.role, mark.certainty);
      }
    } else if (mark.kind === "risk") {
      if (bucket.riskCertainty !== "solid") bucket.riskCertainty = mark.certainty;
    } else if (mark.kind === "meaning") {
      if (mark.run && item.runBottom !== undefined && !bucket.run) {
        bucket.run = {
          label: mark.label,
          size: mark.run,
          height: Math.round(item.runBottom - item.localTop),
        };
      }
      const prior = bucket.meaningCertainty.get(mark.label);
      if (!prior) {
        bucket.meaningOrder.push(mark.label);
        bucket.meaningCertainty.set(mark.label, mark.certainty);
      } else if (prior === "dotted" && mark.certainty === "solid") {
        bucket.meaningCertainty.set(mark.label, "solid");
      }
    } else if (mark.verdict === "missing") {
      bucket.hasMissing = true;
    } else if (mark.verdict === "unknown") {
      bucket.hasUnknown = true;
    }
  }

  buckets.sort((a, b) => a.top - b.top);

  return buckets.map((bucket) => {
    const tokens: GutterToken[] = [];
    for (const role of ROLE_ORDER) {
      const certainty = bucket.roleCertainty.get(role);
      if (!certainty) continue;
      const word = LENS_GUTTER_WORDS[role];
      const text = certainty === "dotted" ? `${word}?` : word;
      const className =
        certainty === "dotted"
          ? `lens-gutter-word lens-gutter-word-role lens-gutter-word-role-${role} lens-gutter-word-dotted`
          : `lens-gutter-word lens-gutter-word-role lens-gutter-word-role-${role}`;
      tokens.push({ key: `r:${role}`, text, className });
    }
    if (bucket.riskCertainty) {
      tokens.push({
        key: "risk",
        text: bucket.riskCertainty === "solid" ? "risk" : "risk?",
        className: "lens-gutter-word lens-gutter-word-risk",
      });
    }
    for (const label of bucket.meaningOrder) {
      const certainty = bucket.meaningCertainty.get(label) ?? "solid";
      const word = LENS_GUTTER_WORDS[label];
      const text = certainty === "dotted" ? `${word}?` : word;
      const className =
        certainty === "dotted"
          ? `lens-gutter-word lens-gutter-word-${label} lens-gutter-word-dotted`
          : `lens-gutter-word lens-gutter-word-${label}`;
      tokens.push({ key: `m:${label}`, text, className });
    }
    if (bucket.hasMissing) {
      tokens.push({
        key: "b:missing",
        text: "unbacked",
        className: "lens-gutter-word lens-gutter-word-missing",
      });
    }
    if (bucket.hasUnknown) {
      tokens.push({
        key: "b:unknown",
        text: "unchecked",
        className: "lens-gutter-word lens-gutter-word-unknown",
      });
    }

    const displayText = tokens.map((token) => token.text).join(" · ");
    const estimatedWidth = Math.ceil(displayText.length * CHAR_WIDTH_PX + LABEL_HORIZONTAL_PAD_PX);
    const held = tokens.map((token) => token.text).join(", ");
    const ariaLabel = bucket.run ? `${bucket.run.size} lines hold: ${held}` : `Line holds: ${held}`;

    return {
      top: bucket.top,
      height: bucket.height,
      tokens,
      run: bucket.run,
      ariaLabel,
      firstMark: bucket.firstMark,
      estimatedWidth,
    };
  });
}

function clearGutterRoom(container: HTMLElement): boolean {
  const hadAttr = container.dataset.lensGutter !== undefined;
  const hadVar = container.style.getPropertyValue("--lens-gutter-width") !== "";
  if (hadAttr) delete container.dataset.lensGutter;
  if (hadVar) container.style.removeProperty("--lens-gutter-width");
  return hadAttr || hadVar;
}

function applyGutterRoom(container: HTMLElement, neededWidth: number | null): boolean {
  if (neededWidth === null) return clearGutterRoom(container);
  const nextValue = `${neededWidth}px`;
  const changed =
    container.dataset.lensGutter !== "left" ||
    container.style.getPropertyValue("--lens-gutter-width") !== nextValue;
  if (!changed) return false;
  container.dataset.lensGutter = "left";
  container.style.setProperty("--lens-gutter-width", nextValue);
  return true;
}

function sameLayout(a: GutterLayout | null, b: GutterLayout | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.container !== b.container ||
    a.anchorX !== b.anchorX ||
    a.maxLabelWidth !== b.maxLabelWidth ||
    a.height !== b.height ||
    a.lines.length !== b.lines.length
  ) {
    return false;
  }
  for (let i = 0; i < a.lines.length; i++) {
    const lineA = a.lines[i];
    const lineB = b.lines[i];
    if (
      lineA.top !== lineB.top ||
      lineA.height !== lineB.height ||
      lineA.ariaLabel !== lineB.ariaLabel ||
      lineA.firstMark !== lineB.firstMark ||
      lineA.run?.height !== lineB.run?.height ||
      lineA.tokens.length !== lineB.tokens.length
    ) {
      return false;
    }
    for (let j = 0; j < lineA.tokens.length; j++) {
      if (
        lineA.tokens[j].text !== lineB.tokens[j].text ||
        lineA.tokens[j].className !== lineB.tokens[j].className
      ) {
        return false;
      }
    }
  }
  return true;
}

export function LensGutter({
  editor,
  scrollContainerRef,
  onMarkClick,
}: {
  editor: Editor;
  scrollContainerRef?: RefObject<HTMLDivElement | null>;
  onMarkClick: MarkClickHandler;
}) {
  const [layout, setLayout] = useState<GutterLayout | null>(null);
  const onMarkClickRef = useRef(onMarkClick);
  onMarkClickRef.current = onMarkClick;

  const resolveContainer = useCallback(
    () =>
      scrollContainerRef?.current ??
      (editor.isDestroyed ? null : editor.view.dom.closest<HTMLElement>("[data-editor-scroll]")),
    [editor, scrollContainerRef],
  );

  useLayoutEffect(() => {
    const container = resolveContainer();
    if (!container || editor.isDestroyed) return;

    let open = true;
    let frame = 0;
    let basePadding = 0;
    let widestSeen = 0;
    let lastMarksRef: readonly PositionedMark[] | null = null;
    let sortedMarks: PositionedMark[] = [];
    let hadArgumentMap = Boolean(argumentMapState(editor));

    const schedule = () => {
      if (open && !frame) frame = requestAnimationFrame(update);
    };

    const update = () => {
      frame = 0;
      if (!open || editor.isDestroyed || !editor.view.dom.isConnected) return;

      const hasArgumentMap = Boolean(argumentMapState(editor));
      hadArgumentMap = hasArgumentMap;
      if (hasArgumentMap) {
        widestSeen = 0;
        clearGutterRoom(container);
        setLayout((previous) => (previous === null ? previous : null));
        return;
      }

      const rawMarks = readingLensKey.getState(editor.state)?.marks ?? [];
      if (rawMarks !== lastMarksRef) {
        lastMarksRef = rawMarks;
        widestSeen = 0;
        sortedMarks = rawMarks.filter(isGutterMark).sort(compareReadingOrder);
      }

      if (!sortedMarks.length) {
        widestSeen = 0;
        clearGutterRoom(container);
        setLayout((previous) => (previous === null ? previous : null));
        return;
      }

      // Phase 1: read all DOM geometry and ProseMirror coordinates before any writes.
      const zoom = pageZoom();
      const box = container.getBoundingClientRect();
      const prose = editor.view.dom.getBoundingClientRect();
      const proseStyle = getComputedStyle(editor.view.dom);
      const currentPadding = Number.parseFloat(proseStyle.paddingLeft) || 0;
      if (container.dataset.lensGutter === undefined) {
        basePadding = currentPadding;
      }
      const scrollTop = container.scrollTop;
      const scrollLeft = container.scrollLeft;
      const viewHeight = box.height > 0 ? box.height / zoom : container.clientHeight;
      const viewWidth = box.width > 0 ? box.width / zoom : container.clientWidth;
      const docSize = editor.state.doc.content.size;

      const measured = measureRange(
        sortedMarks,
        editor,
        docSize,
        box.top,
        scrollTop,
        zoom,
        viewHeight,
      );
      const lines = buildGutterLines(measured);

      if (lines.length) {
        const widestVisible = Math.max(...lines.map((line) => line.estimatedWidth));
        if (widestVisible > widestSeen) widestSeen = widestVisible;
      }

      const outerMargin = Math.max(0, (prose.left - box.left) / zoom);
      const naturalMargin = outerMargin + basePadding;
      const maxAllowed =
        viewWidth > 0
          ? Math.min(MAX_GUTTER_WIDTH_PX, Math.floor(viewWidth * MAX_GUTTER_RATIO))
          : MAX_GUTTER_WIDTH_PX;
      const requiredRoom =
        widestSeen > 0
          ? Math.min(maxAllowed, widestSeen + LABEL_GAP_PX + EDGE_PADDING_PX)
          : 0;
      const neededGutter =
        requiredRoom > 0 && naturalMargin < requiredRoom
          ? Math.max(basePadding, Math.ceil(requiredRoom - outerMargin))
          : null;

      const textLeft = (prose.left - box.left) / zoom + currentPadding + scrollLeft;
      const anchorX = Math.max(0, Math.round(textLeft - LABEL_GAP_PX));
      const maxLabelWidth = Math.max(0, anchorX - EDGE_PADDING_PX);
      const height = lines.length
        ? Math.max(
            ...lines.map(
              (line) => line.top + Math.max(line.height, line.run?.height ?? 0, MIN_LINE_HEIGHT_PX),
            ),
          )
        : 0;

      const nextLayout: GutterLayout | null = lines.length
        ? { container, anchorX, maxLabelWidth, height, lines }
        : null;

      // Phase 2: write gutter attribute and React layout state.
      const gutterChanged = applyGutterRoom(container, neededGutter);
      setLayout((previous) => (sameLayout(previous, nextLayout) ? previous : nextLayout));
      if (gutterChanged) schedule();
    };

    const onTransaction = ({ transaction }: { transaction: Transaction }) => {
      const hasArgumentMap = Boolean(argumentMapState(editor));
      if (
        transaction.docChanged ||
        transaction.getMeta(readingLensKey) !== undefined ||
        hasArgumentMap !== hadArgumentMap
      ) {
        hadArgumentMap = hasArgumentMap;
        schedule();
      }
    };

    update();

    const resizeObserver =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    resizeObserver?.observe(editor.view.dom);
    resizeObserver?.observe(container);

    const styleObserver =
      typeof MutationObserver !== "undefined" ? new MutationObserver(schedule) : null;
    styleObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style"],
    });

    container.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    editor.on("transaction", onTransaction);
    void document.fonts?.ready.then(schedule);

    return () => {
      open = false;
      cancelAnimationFrame(frame);
      resizeObserver?.disconnect();
      styleObserver?.disconnect();
      container.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      editor.off("transaction", onTransaction);
      clearGutterRoom(container);
    };
  }, [editor, resolveContainer]);

  if (!layout || !layout.lines.length) return null;

  const handleLabelClick = (line: GutterLine, event: MouseEvent<HTMLButtonElement>) => {
    const coords =
      event.clientX || event.clientY
        ? { x: event.clientX, y: event.clientY }
        : (() => {
            const rect = event.currentTarget.getBoundingClientRect();
            return { x: rect.right, y: rect.bottom };
          })();
    onMarkClickRef.current(line.firstMark, coords);
  };

  return createPortal(
    <div
      className="lens-gutter"
      role="presentation"
      style={{ width: `${layout.anchorX}px`, height: `${layout.height}px` }}
    >
      {layout.lines.map((line) =>
        line.run ? (
          <span
            key={`run:${line.top}:${line.firstMark.from}`}
            className={`lens-gutter-run lens-gutter-word-${line.run.label}`}
            aria-hidden="true"
            style={{
              top: `${line.top}px`,
              height: `${line.run.height}px`,
              left: `${layout.anchorX + RUN_BRACKET_OFFSET_PX}px`,
            }}
          />
        ) : null,
      )}
      {layout.lines.map((line) => (
        <button
          key={`${line.top}:${line.firstMark.from}`}
          type="button"
          className="lens-gutter-label"
          aria-label={line.ariaLabel}
          style={{
            top: `${line.top}px`,
            height: line.height > 0 ? `${line.height}px` : undefined,
            maxWidth: layout.maxLabelWidth > 0 ? `${layout.maxLabelWidth}px` : undefined,
          }}
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => handleLabelClick(line, event)}
        >
          <span className="lens-gutter-text" aria-hidden="true">
            {line.tokens.map((token, index) => (
              <Fragment key={token.key}>
                {index > 0 && <span className="lens-gutter-sep">{" · "}</span>}
                <span className={token.className}>{token.text}</span>
              </Fragment>
            ))}
          </span>
        </button>
      ))}
    </div>,
    layout.container,
  );
}
