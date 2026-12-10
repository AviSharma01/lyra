import { useEffect, useRef, useState, memo, useCallback, type RefObject } from "react";
import { listen } from "@tauri-apps/api/event";
import { load } from "@tauri-apps/plugin-store";
import { motion, AnimatePresence } from "motion/react";
import { type LyricLine } from "./lyrics/parseLrc";
import { findCurrentLine } from "./lyrics/findCurrentLine";
import { lyricWindowLayout } from "./lyrics/lyricWindowLayout";
import {
  NO_SCROLL,
  applyScroll,
  displayProgress,
  resumeAuto,
  type PlainScroll,
} from "./lyrics/plainScroll";
import { smoothPosition } from "./lyrics/smoothPosition";
import { type LyricsState, type PlaybackTick } from "./core/state";
import { useLyraState } from "./useLyraState";

// Nominal slot height in px: ~44px pair content + 20px between-pair gap + 8px buffer.
const SLOT_HEIGHT = 72;

type WindowSlot =
  | { type: "blank"; key: string }
  | { type: "line"; key: string; line: LyricLine; isCurrent: boolean; translation: string | null };

// True when the model returned the line effectively unchanged (English pass-through).
// Normalized so minor casing/punctuation changes from the model don't show doubled lines.
function collapseEnglish(translation: string, original: string): boolean {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .trim()
      .replace(/[.,!?;:'"''"…-]+$/, "");
  return norm(translation) === norm(original);
}

// offsets: e.g. [-1, 0, 1, 2, 3] for 5 slots with 1-above bias.
// Out-of-bounds positions become blank spacers.
// Lines are keyed by their global index so Framer Motion tracks identity across window shifts.
function buildWindow(
  lines: LyricLine[],
  currentIndex: number,
  perLine: (string | null)[] | null,
  offsets: number[],
): WindowSlot[] {
  return offsets.map((offset) => {
    const idx = currentIndex + offset;
    if (idx < 0 || idx >= lines.length) {
      return { type: "blank", key: `blank-${offset}` };
    }
    return {
      type: "line",
      key: String(idx),
      line: lines[idx],
      isCurrent: offset === 0 && currentIndex >= 0,
      translation: perLine ? (perLine[idx] ?? null) : null,
    };
  });
}

// Original small on top, translation below; English pass-through lines render once.
function PairText({ text, translation }: { text: string; translation: string | null }) {
  return (
    <>
      <span className="lyric-original">{text || "♪"}</span>
      {text.trim() !== "" && translation !== null && !collapseEnglish(translation, text) && (
        <span className="lyric-translation">{translation}</span>
      )}
    </>
  );
}

const LyricStack = memo(function LyricStack({
  lines,
  currentIndex,
  perLine,
  lineCount,
}: {
  lines: LyricLine[];
  currentIndex: number;
  perLine: (string | null)[] | null;
  lineCount: number;
}) {
  const { above } = lyricWindowLayout(lineCount * SLOT_HEIGHT, SLOT_HEIGHT);
  const offsets = Array.from({ length: lineCount }, (_, i) => i - above);

  return (
    <AnimatePresence mode="popLayout" initial={false}>
      {buildWindow(lines, currentIndex, perLine, offsets).map((slot) =>
        slot.type === "blank" ? (
          <motion.div key={slot.key} className="lyric-slot" layout />
        ) : (
          <motion.div
            key={slot.key}
            layout
            className={`lyric-line${slot.isCurrent ? " lyric-line--current" : ""}`}
            initial={{ opacity: 0 }}
            animate={{ opacity: slot.isCurrent ? 1 : 0.28 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.25, ease: "easeInOut" }}
          >
            <PairText text={slot.line.text} translation={slot.translation} />
          </motion.div>
        ),
      )}
    </AnimatePresence>
  );
});

const SCROLL_RESUME_MS = 1500;

// Unsynced lyrics: the whole list, scrolled by song progress with no current line.
// One animation-frame loop writes the transform from refs, so neither playback ticks nor
// wheel input re-render the lines or trigger layout. Wheel/trackpad input nudges it (see
// plainScroll.ts) and auto-scroll pauses meanwhile.
const PlainLyricList = memo(function PlainLyricList({
  lines,
  perLine,
  songKey,
  durationMs,
  tickRef,
}: {
  lines: LyricLine[];
  perLine: (string | null)[] | null;
  songKey: string;
  durationMs: number;
  tickRef: RefObject<PlaybackTick | null>;
}) {
  const areaRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<PlainScroll>(NO_SCROLL);
  // The resume timer fires long after the wheel event, so it needs the progress of then.
  const progressRef = useRef(0);
  // How far the list can travel; measured on resize, not per frame.
  const rangeRef = useRef(0);
  const resumeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(resumeTimerRef.current), []);

  useEffect(() => {
    const area = areaRef.current;
    const list = listRef.current;
    if (!area || !list) return;
    const observer = new ResizeObserver(() => {
      rangeRef.current = Math.max(0, list.offsetHeight - area.clientHeight);
    });
    observer.observe(area);
    observer.observe(list);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let frame = 0;
    let lastFrame = performance.now();
    let shownMs: number | null = null;
    const step = (now: number) => {
      const tick = tickRef.current;
      if (tick) {
        const targetMs = tick.positionMs + (tick.playing ? Date.now() - tick.timestamp : 0);
        const ms: number =
          shownMs === null
            ? targetMs
            : smoothPosition(shownMs, targetMs, now - lastFrame, tick.playing);
        shownMs = ms;
        const auto = durationMs > 0 ? Math.min(ms / durationMs, 1) : 0;
        progressRef.current = auto;
        const y = displayProgress(scrollRef.current, songKey, auto) * rangeRef.current;
        if (listRef.current) listRef.current.style.transform = `translate3d(0, ${-y}px, 0)`;
      }
      lastFrame = now;
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [tickRef, songKey, durationMs]);

  // Only updates the ref; the next frame draws it, with no transition.
  function handleWheel(deltaY: number) {
    const range = rangeRef.current;
    if (range <= 0) return;
    scrollRef.current = applyScroll(
      scrollRef.current,
      songKey,
      progressRef.current,
      deltaY / range,
    );
    clearTimeout(resumeTimerRef.current);
    resumeTimerRef.current = setTimeout(() => {
      scrollRef.current = resumeAuto(scrollRef.current, progressRef.current);
    }, SCROLL_RESUME_MS);
  }

  return (
    <div
      className="lyric-area lyric-area--plain"
      ref={areaRef}
      onWheel={(e) => handleWheel(e.deltaY)}
    >
      <div ref={listRef} className="plain-list">
        {lines.map((line, i) => (
          <div key={i} className="lyric-line">
            <PairText text={line.text} translation={perLine ? (perLine[i] ?? null) : null} />
          </div>
        ))}
      </div>
    </div>
  );
});

// What the lyric area says while there are no lines to show.
const STATUS_TEXT: Record<Exclude<LyricsState["status"], "ready">, string | null> = {
  idle: null,
  fetching: "Fetching lyrics…",
  slow: "Still looking…",
  retrying: "Retrying lyrics…",
  instrumental: "♪",
  none: "No synced lyrics",
  failed: "Couldn't load lyrics",
};

export function LyricPanel() {
  const { received, track, tick, lyrics, translation } = useLyraState();
  const [displayPosition, setDisplayPosition] = useState(0);
  const [currentIndex, setCurrentIndex] = useState(-1);
  // Integer line count; only updates when the count changes (not every resize pixel).
  const [lineCount, setLineCount] = useState(5);
  const [theme, setTheme] = useState<"minimal" | "immersive">("minimal");

  // Restore saved theme. Window starts hidden so the async read completes before first show.
  useEffect(() => {
    load("settings.json").then(async (store) => {
      const saved = await store.get<string>("theme");
      if (saved === "minimal" || saved === "immersive") setTheme(saved);
    });
  }, []);

  // Tray toggle: switch theme and persist the choice.
  useEffect(() => {
    const promise = listen<string>("set-theme", async (event) => {
      const t = event.payload as "minimal" | "immersive";
      setTheme(t);
      const store = await load("settings.json");
      await store.set("theme", t);
      await store.save();
    });
    return () => {
      promise.then((u) => u());
    };
  }, []);

  const tickRef = useRef<PlaybackTick | null>(null);
  const linesRef = useRef<LyricLine[]>([]);
  const lastIndexRef = useRef<number>(-1);
  const lineCountRef = useRef(5);
  const observerRef = useRef<ResizeObserver | null>(null);

  // Anchor interpolation to each incoming tick.
  useEffect(() => {
    tickRef.current = tick;
    if (tick === null) setDisplayPosition(0);
  }, [tick]);

  // Single 100ms interval: interpolate position for the progress bar; advance lyric
  // index only when it changes so LyricStack (memoized) re-renders per line, not per tick.
  useEffect(() => {
    const id = setInterval(() => {
      if (!tickRef.current) return;
      const { positionMs, timestamp, playing } = tickRef.current;
      const pos = positionMs + (playing ? Date.now() - timestamp : 0);
      setDisplayPosition(pos);
      const idx = findCurrentLine(linesRef.current, pos);
      if (idx !== lastIndexRef.current) {
        lastIndexRef.current = idx;
        setCurrentIndex(idx);
      }
    }, 100);
    return () => clearInterval(id);
  }, []);

  // Wire linesRef when synced lyrics arrive. Keyed on lyrics, not track change, because
  // lyrics resolve async — setting linesRef on track change would write stale empty lines.
  useEffect(() => {
    linesRef.current = lyrics.status === "ready" && lyrics.synced ? lyrics.lines : [];
    lastIndexRef.current = -1;
    setCurrentIndex(-1);
  }, [lyrics]);

  // Attached only to the real lyric-display div (not status divs) so observed height
  // reflects the area available for lines. Only triggers a re-render when the integer
  // count changes — not on every resize pixel — mirroring the lastIndexRef gate above.
  const lyricAreaCallbackRef = useCallback((el: HTMLDivElement | null) => {
    observerRef.current?.disconnect();
    observerRef.current = null;
    if (!el) return;
    observerRef.current = new ResizeObserver((entries) => {
      const h = entries[0].contentRect.height;
      const next = lyricWindowLayout(h, SLOT_HEIGHT).count;
      if (next !== lineCountRef.current) {
        lineCountRef.current = next;
        setLineCount(next);
      }
    });
    observerRef.current.observe(el);
  }, []);

  const progress =
    track && track.durationMs > 0 ? Math.min(displayPosition / track.durationMs, 1) : 0;

  function renderLyricsArea() {
    if (lyrics.status !== "ready") {
      const text = STATUS_TEXT[lyrics.status];
      return (
        <div className="lyric-area lyric-area--status">
          {text !== null && <p className="lyric-status">{text}</p>}
        </div>
      );
    }
    const perLine = translation.perLine;
    if (!lyrics.synced) {
      return (
        <PlainLyricList
          lines={lyrics.lines}
          perLine={perLine}
          songKey={track?.key ?? ""}
          durationMs={track?.durationMs ?? 0}
          tickRef={tickRef}
        />
      );
    }
    return (
      <div className="lyric-area" ref={lyricAreaCallbackRef}>
        <LyricStack
          lines={lyrics.lines}
          currentIndex={currentIndex}
          perLine={perLine}
          lineCount={lineCount}
        />
      </div>
    );
  }

  return (
    <div className="panel" data-theme={theme}>
      <img className="immersive-backing" src={track?.artwork ?? ""} alt="" />
      <div className="panel-drag-spacer" data-tauri-drag-region />
      {!received ? (
        <p className="status-text">Loading…</p>
      ) : track === null ? (
        <p className="status-text">Open Spotify to see lyrics</p>
      ) : (
        <>
          <div className="track-header" data-tauri-drag-region>
            <div className="track-info-row">
              {track.artwork && <img className="track-art" src={track.artwork} alt="" />}
              <p className="track-meta">
                {track.title} · {track.artist}
              </p>
              {lyrics.status === "ready" && !lyrics.synced && (
                <span className="unsynced-badge">Unsynced</span>
              )}
            </div>
            <div className="progress-bar">
              <div className="progress-fill" style={{ width: `${progress * 100}%` }} />
            </div>
          </div>
          {renderLyricsArea()}
        </>
      )}
      <div className="panel-drag-spacer" data-tauri-drag-region />
    </div>
  );
}
