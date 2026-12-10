import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { Editor } from "@tiptap/core";
import type { Transaction } from "@tiptap/pm/state";
import { Mapping } from "@tiptap/pm/transform";
import { convertFileSrc } from "@tauri-apps/api/core";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { toast } from "sonner";
import { IconButton, Tooltip } from "../ui";
import {
  ChevronDownIcon,
  HeadphonesIcon,
  PauseIcon,
  PlayIcon,
  SkipBackIcon,
  SkipForwardIcon,
  XIcon,
} from "../icons";
import {
  docRange,
  listenScript,
  sentenceAt,
  sentenceStarts,
  wordAt,
  type ListenChunk,
} from "../../lib/listen/script";
import { renderSpeech, speechVoices, stopSpeech, type SpeechVoice } from "../../services/listen";
import { listenHighlight, type ListenHighlight, type ListenMarks } from "./ListenHighlight";
import { mod, shift, isMac } from "../../lib/platform";
import "./Listen.css";

const RATES = [1, 1.25, 1.5, 1.75, 2, 0.75];
const RATE_KEY = "chatgsd.listen.rate";
const VOICE_KEY = "chatgsd.listen.voice";
/** Estimate for chunks not rendered yet, until one has: 393 s for 6,000 characters on a default English voice. */
const SECONDS_PER_CHAR = 0.065;
/** Further than this into a sentence, "previous" restarts it instead of going back one. */
const RESTART_GRACE = 1.5;

const shortcut = `${mod}${isMac ? "" : "+"}${shift}${isMac ? "" : "+"}L`;

interface Rendered {
  src: string;
  duration: number;
  words: number[];
  starts: number[];
}

/** Where playback is, or is waiting to be once its chunk renders. */
interface Position {
  chunk: number;
  pending: { sentence: number } | { at: number } | null;
}

function formatTime(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

function qualityLabel(quality: number): string {
  if (quality >= 3) return "Premium";
  if (quality === 2) return "Enhanced";
  return "";
}

export function ListenToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <Tooltip content={open ? `Close player (${shortcut})` : `Listen to note (${shortcut})`}>
      <IconButton
        aria-label="Listen to note"
        aria-pressed={open}
        variant={open ? "secondary" : "ghost"}
        onClick={onToggle}
      >
        <HeadphonesIcon className="w-4.5 h-4.5 stroke-[1.5]" />
      </IconButton>
    </Tooltip>
  );
}

/**
 * Reads the note aloud from audio rendered by the native synthesizer, highlighting
 * the spoken sentence and word and keeping them in view until the writer scrolls.
 */
export function ListenPlayer({
  editor,
  title,
  scrollContainerRef,
  onClose,
}: {
  editor: Editor;
  title: string;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  onClose: () => void;
}) {
  const [script] = useState<ListenChunk[]>(() =>
    listenScript(editor.state.doc, {
      // Filtered checklist rows stay in the document but are hidden; don't read them.
      hidden: (pos) => !!(editor.view.nodeDOM(pos) as HTMLElement | null)?.closest?.(".task-item-hidden"),
    }),
  );
  /** Every edit since the script was built, to find its text in the current document. */
  const edits = useRef(new Mapping());
  const audio = useRef<HTMLAudioElement>(null);
  const rendered = useRef<Rendered[]>([]);
  const position = useRef<Position>({ chunk: 0, pending: { at: 0 } });
  const wantPlay = useRef(true);
  const loadedSrc = useRef<string | null>(null);
  const shownKey = useRef("");
  const highlight = useRef<ListenHighlight | null>(null);
  const rate = useRef(Number(localStorage.getItem(RATE_KEY)) || 1);
  const follow = useRef(true);
  /** Scroll events before this time come from the player's own follow scroll. */
  const ownScrollUntil = useRef(0);

  const [voices, setVoices] = useState<SpeechVoice[] | null>(null);
  /** Null plays the voice chosen in macOS Spoken Content settings. */
  const [voice, setVoice] = useState<string | null>(() => localStorage.getItem(VOICE_KEY));
  const [playing, setPlaying] = useState(true);
  const [waiting, setWaiting] = useState(true);
  const [following, setFollowing] = useState(true);
  const [speed, setSpeed] = useState(rate.current);
  const [clock, setClock] = useState({ elapsed: 0, buffered: 0, total: 0 });

  /** Start offset of each chunk in the whole recording, plus the total at the end. */
  const timeline = useCallback(() => {
    let seconds = 0;
    let chars = 0;
    rendered.current.forEach((chunk, index) => {
      if (!chunk) return;
      seconds += chunk.duration;
      chars += script[index].text.length;
    });
    const perChar = chars ? seconds / chars : SECONDS_PER_CHAR;
    const offsets = [0];
    script.forEach((chunk, index) => {
      offsets.push(offsets[index] + (rendered.current[index]?.duration ?? chunk.text.length * perChar));
    });
    return offsets;
  }, [script]);

  const scrollIntoReading = useCallback(
    (from: number) => {
      const container = scrollContainerRef.current;
      if (!container || editor.isDestroyed || from > editor.state.doc.content.size) return;
      const top = editor.view.coordsAtPos(from).top;
      const box = container.getBoundingClientRect();
      if (top > box.top + box.height * 0.15 && top < box.bottom - box.height * 0.3) return;
      const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      ownScrollUntil.current = performance.now() + (reduced ? 100 : 1000);
      container.scrollTo({ top: container.scrollTop + top - box.top - box.height / 3, behavior: reduced ? "auto" : "smooth" });
    },
    [editor, scrollContainerRef],
  );

  /** Stops playback where it is, after a failure or at the end of the note. */
  const halt = useCallback(() => {
    wantPlay.current = false;
    setPlaying(false);
    setWaiting(false);
    audio.current?.pause();
  }, []);

  /** Syncs the highlight, follow-scroll and clock with the audio. Cheap when nothing changed. */
  const tick = useCallback(() => {
    const element = audio.current;
    if (!element) return;
    const { chunk: index, pending } = position.current;
    const chunk = script[index];
    const current = rendered.current[index];
    const offsets = timeline();
    let local = 0;
    if (current && !pending) {
      local = element.currentTime;
      const sentence = sentenceAt(current.starts, local);
      const word = wordAt(current.words, local * 1000);
      const key = `${index}:${sentence}:${word}`;
      if (key !== shownKey.current) {
        shownKey.current = key;
        const marks: ListenMarks = {
          sentence: chunk.sentences[sentence] ? docRange(chunk, chunk.sentences[sentence], edits.current) : null,
          word:
            word >= 0
              ? docRange(
                  chunk,
                  { start: current.words[word * 3], end: current.words[word * 3] + current.words[word * 3 + 1] },
                  edits.current,
                )
              : null,
        };
        highlight.current?.show(marks);
        // Follow the word, so a sentence longer than the screen stays in view too.
        const target = marks.word ?? marks.sentence;
        if (follow.current && target) scrollIntoReading(target.from);
      }
    } else if (pending && "at" in pending) {
      local = pending.at;
    }
    let buffered = 0;
    while (buffered < script.length && rendered.current[buffered]) buffered++;
    const total = offsets[script.length];
    const next = {
      elapsed: Math.min(Math.round((offsets[index] + local) * 4) / 4, total),
      buffered: offsets[buffered],
      total,
    };
    setClock((previous) =>
      previous.elapsed === next.elapsed && previous.buffered === next.buffered && previous.total === next.total
        ? previous
        : next,
    );
  }, [script, timeline, scrollIntoReading]);

  /** Moves playback to `at` seconds into chunk `index`, or waits there until that chunk renders. */
  const load = useCallback(
    (index: number, at: number | { sentence: number }, play: boolean) => {
      const element = audio.current;
      if (!element) return;
      wantPlay.current = play;
      setPlaying(play);
      const current = rendered.current[index];
      if (!current) {
        element.pause();
        position.current = { chunk: index, pending: typeof at === "number" ? { at } : at };
        setWaiting(true);
        tick();
        return;
      }
      position.current = { chunk: index, pending: null };
      setWaiting(false);
      if (loadedSrc.current !== current.src) {
        loadedSrc.current = current.src;
        element.src = current.src;
      }
      element.defaultPlaybackRate = rate.current;
      element.playbackRate = rate.current;
      element.currentTime = Math.min(typeof at === "number" ? at : (current.starts[at.sentence] ?? 0), current.duration);
      if (play) {
        element.play().catch((error) => {
          // A newer load interrupted this one; its own play call stands.
          if (error instanceof DOMException && error.name === "AbortError") return;
          halt();
          toast.error(`Couldn't play the audio: ${error instanceof Error ? error.message : String(error)}`);
        });
      } else element.pause();
      tick();
    },
    [tick, halt],
  );

  const toggle = useCallback(() => {
    const element = audio.current;
    if (!element) return;
    const { chunk, pending } = position.current;
    if (wantPlay.current) {
      wantPlay.current = false;
      setPlaying(false);
      element.pause();
      return;
    }
    if (pending) load(chunk, "sentence" in pending ? pending : pending.at, true);
    else if (chunk === script.length - 1 && element.ended) load(0, 0, true);
    else load(chunk, element.currentTime, true);
  }, [load, script]);

  const step = useCallback(
    (direction: 1 | -1) => {
      const element = audio.current;
      if (!element) return;
      const { chunk: index, pending } = position.current;
      const current = rendered.current[index];
      // While a chunk renders, stepping moves from the sentence playback is waiting at.
      const sentence = current ? sentenceAt(current.starts, element.currentTime) : pending && "sentence" in pending ? pending.sentence : 0;
      if (current && direction < 0 && element.currentTime - current.starts[sentence] > RESTART_GRACE) {
        load(index, { sentence }, wantPlay.current);
        return;
      }
      const target = sentence + direction;
      if (target >= 0 && target < script[index].sentences.length) {
        load(index, { sentence: target }, wantPlay.current);
        return;
      }
      const neighbour = index + direction;
      if (neighbour < 0) load(index, 0, wantPlay.current);
      else if (neighbour < script.length) {
        load(neighbour, { sentence: direction > 0 ? 0 : script[neighbour].sentences.length - 1 }, wantPlay.current);
      }
    },
    [load, script],
  );

  const seek = useCallback(
    (seconds: number) => {
      const offsets = timeline();
      let index = 0;
      while (index + 1 < script.length && offsets[index + 1] <= seconds) index++;
      // Past the rendered audio: jump to the furthest point that exists.
      while (index > 0 && !rendered.current[index]) index--;
      const current = rendered.current[index];
      if (!current) return;
      load(index, Math.min(seconds - offsets[index], current.duration - 0.05), wantPlay.current);
    },
    [load, script, timeline],
  );

  const changeSpeed = useCallback(() => {
    const next = RATES[(RATES.indexOf(rate.current) + 1) % RATES.length];
    rate.current = next;
    setSpeed(next);
    localStorage.setItem(RATE_KEY, String(next));
    if (audio.current) {
      audio.current.defaultPlaybackRate = next;
      audio.current.playbackRate = next;
    }
  }, []);

  const resumeFollowing = useCallback(() => {
    follow.current = true;
    setFollowing(true);
    shownKey.current = "";
    tick();
  }, [tick]);

  // Highlight plugin and edit mapping live as long as the player.
  useEffect(() => {
    highlight.current = listenHighlight(editor);
    const onTransaction = ({
      transaction,
      appendedTransactions,
    }: {
      transaction: Transaction;
      appendedTransactions: Transaction[];
    }) => {
      // Plugins such as paste rules append their own steps after the writer's.
      for (const tr of [transaction, ...appendedTransactions]) {
        if (tr.docChanged) edits.current.appendMapping(tr.mapping);
      }
    };
    editor.on("transaction", onTransaction);
    return () => {
      editor.off("transaction", onTransaction);
      highlight.current?.remove();
      highlight.current = null;
    };
  }, [editor]);

  // Scrolling by hand, by any means, hands the viewport back to the writer until they ask to follow again.
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const stopFollowing = (event: Event) => {
      if (!follow.current) return;
      if (event.type === "scroll" && performance.now() < ownScrollUntil.current) return;
      follow.current = false;
      setFollowing(false);
    };
    for (const type of ["wheel", "touchmove", "scroll"]) container.addEventListener(type, stopFollowing, { passive: true });
    return () => {
      for (const type of ["wheel", "touchmove", "scroll"]) container.removeEventListener(type, stopFollowing);
    };
  }, [scrollContainerRef]);

  useEffect(() => {
    let live = true;
    speechVoices()
      .then((found) => {
        if (live) setVoices(found);
      })
      .catch((error) => {
        if (live) toast.error(`Couldn't list voices: ${error instanceof Error ? error.message : String(error)}`);
      });
    return () => {
      live = false;
    };
  }, []);

  // Rendering starts without waiting for the voice list. Each voice renders the whole
  // note from the top, resuming at the sentence playing now.
  useEffect(() => {
    if (!script.length) return;
    const element = audio.current;
    const index = position.current.chunk;
    const previous = rendered.current[index];
    const resume = previous && !position.current.pending
      ? { sentence: sentenceAt(previous.starts, element?.currentTime ?? 0) }
      : (position.current.pending ?? { at: 0 });
    rendered.current = [];
    loadedSrc.current = null;
    load(index, "sentence" in resume ? resume : resume.at, wantPlay.current);
    let live = true;
    const generation = renderSpeech(
      script.map((chunk) => chunk.text),
      voice,
      (event) => {
        if (!live) return;
        if (event.kind === "chunk") {
          rendered.current[event.index] = {
            src: convertFileSrc(event.path),
            duration: event.duration,
            words: event.words,
            starts: sentenceStarts(script[event.index], event.words),
          };
          const { chunk, pending } = position.current;
          if (pending && chunk === event.index) load(chunk, "sentence" in pending ? pending : pending.at, wantPlay.current);
          else tick();
        } else if (event.kind === "failed") {
          halt();
          toast.error(event.message);
        }
      },
    );
    generation.catch((error) => {
      if (!live) return;
      halt();
      toast.error(`Couldn't read the note aloud: ${error instanceof Error ? error.message : String(error)}`);
    });
    return () => {
      live = false;
      generation.then(stopSpeech, () => {});
    };
  }, [voice, script, load, tick, halt]);

  // Silence the audio when the player closes; the render effect stops its own render.
  useEffect(() => {
    const element = audio.current;
    return () => {
      element?.pause();
      element?.removeAttribute("src");
    };
  }, []);

  useEffect(() => {
    if (!playing || waiting) return;
    let frame = requestAnimationFrame(function loop() {
      tick();
      frame = requestAnimationFrame(loop);
    });
    return () => cancelAnimationFrame(frame);
  }, [playing, waiting, tick]);

  // Media keys and the Now Playing menu, on the whole note's timeline.
  useEffect(() => {
    if (!("mediaSession" in navigator)) return;
    const session = navigator.mediaSession;
    session.metadata = new MediaMetadata({ title: title || "Untitled", artist: "ChatGSD" });
    session.setActionHandler("play", () => {
      if (!wantPlay.current) toggle();
    });
    session.setActionHandler("pause", () => {
      if (wantPlay.current) toggle();
    });
    session.setActionHandler("previoustrack", () => step(-1));
    session.setActionHandler("nexttrack", () => step(1));
    session.setActionHandler("seekto", (details) => {
      if (details.seekTime !== undefined) seek(details.seekTime);
    });
    return () => {
      for (const action of ["play", "pause", "previoustrack", "nexttrack", "seekto"] as const) {
        session.setActionHandler(action, null);
      }
      session.metadata = null;
      session.setPositionState?.();
    };
  }, [title, toggle, step, seek]);

  useEffect(() => {
    if (!("mediaSession" in navigator) || !clock.total) return;
    // Without this, macOS shows and seeks within the current chunk's file.
    navigator.mediaSession.setPositionState?.({ duration: clock.total, position: clock.elapsed, playbackRate: speed });
  }, [clock, speed]);

  const onEnded = () => {
    const next = position.current.chunk + 1;
    if (next < script.length) load(next, 0, true);
    else halt();
  };

  const onError = () => {
    // The element reports load failures (a missing file, a blocked source) only here.
    if (!loadedSrc.current) return;
    halt();
    toast.error("Couldn't play the audio for this note.");
  };

  const selected = voices?.find((candidate) => candidate.id === voice) ?? voices?.find((candidate) => candidate.isDefault);
  const language = navigator.language.slice(0, 2);
  const menuVoices = (voices ?? [])
    .filter((candidate) => candidate.language.startsWith(language))
    .sort((a, b) => b.quality - a.quality || a.name.localeCompare(b.name));
  const played = clock.total ? (clock.elapsed / clock.total) * 100 : 0;
  const buffered = clock.total ? (clock.buffered / clock.total) * 100 : 0;

  return (
    <div data-listen-player className="listen-dock absolute inset-x-0 bottom-0 h-14 border-t border-border bg-bg">
      <audio ref={audio} preload="auto" onEnded={onEnded} onTimeUpdate={tick} onError={onError} />
      <div className="mx-auto flex h-full items-center gap-1.5 px-4" style={{ maxWidth: "var(--editor-max-width, 48rem)" }}>
        {!script.length ? (
          <span className="flex-1 text-sm text-text-muted">Nothing to read in this note.</span>
        ) : (
          <>
            <IconButton tabIndex={0} title="Previous sentence" onClick={() => step(-1)}>
              <SkipBackIcon className="w-4 h-4 stroke-[1.6]" />
            </IconButton>
            <IconButton tabIndex={0} size="md" title={playing ? "Pause" : "Play"} onClick={toggle}>
              {playing ? <PauseIcon className="w-5 h-5" /> : <PlayIcon className="w-5 h-5" />}
            </IconButton>
            <IconButton tabIndex={0} title="Next sentence" onClick={() => step(1)}>
              <SkipForwardIcon className="w-4 h-4 stroke-[1.6]" />
            </IconButton>
            <span className="ml-2 w-10 text-right text-xs tabular-nums text-text-muted">
              {waiting && playing && clock.elapsed === 0 ? "…" : formatTime(clock.elapsed)}
            </span>
            <input
              type="range"
              aria-label="Position"
              className="listen-scrubber flex-1"
              min={0}
              max={clock.total || 1}
              step={0.25}
              value={clock.elapsed}
              onChange={(event) => seek(Number(event.target.value))}
              style={{ "--played": `${played}%`, "--buffered": `${buffered}%` } as React.CSSProperties}
            />
            <span className="w-11 text-xs tabular-nums text-text-muted">
              -{formatTime(clock.total - clock.elapsed)}
            </span>
            <button
              type="button"
              className="listen-chip w-12 tabular-nums"
              aria-label={`Speed ${speed}×`}
              onClick={changeSpeed}
            >
              {speed}×
            </button>
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button type="button" className="listen-chip max-w-32 gap-1" aria-label="Voice">
                  <span className="truncate">{selected?.name ?? "Voice"}</span>
                  <ChevronDownIcon className="w-3 h-3 shrink-0" />
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  side="top"
                  align="end"
                  sideOffset={6}
                  data-listen-voices
                  className="z-50 max-h-80 overflow-y-auto rounded-md border border-border bg-bg p-1 shadow-lg"
                >
                  {menuVoices.map((candidate) => (
                    <DropdownMenu.Item
                      key={candidate.id}
                      className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-sm text-text outline-none hover:bg-bg-muted focus:bg-bg-muted"
                      onSelect={() => {
                        localStorage.setItem(VOICE_KEY, candidate.id);
                        setVoice(candidate.id);
                      }}
                    >
                      <span className={candidate.id === selected?.id ? "font-medium" : undefined}>{candidate.name}</span>
                      <span className="ml-auto pl-3 text-xs text-text-muted">
                        {[qualityLabel(candidate.quality), candidate.language].filter(Boolean).join(" · ")}
                      </span>
                    </DropdownMenu.Item>
                  ))}
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
            {!following && (
              <button type="button" className="listen-chip" onClick={resumeFollowing}>
                Back to reading
              </button>
            )}
          </>
        )}
        <IconButton tabIndex={0} title={`Close player (${shortcut})`} onClick={onClose}>
          <XIcon className="w-4 h-4 stroke-[1.6]" />
        </IconButton>
      </div>
    </div>
  );
}
