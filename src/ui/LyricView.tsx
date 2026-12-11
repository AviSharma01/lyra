import { useEffect, useRef, useState, memo, useCallback, type RefObject } from "react";
import { motion, AnimatePresence } from "motion/react";
import { type LyricLine } from "../lyrics/parseLrc";
import { findCurrentLine } from "../lyrics/findCurrentLine";
import { lyricWindowLayout } from "../lyrics/lyricWindowLayout";
import {
  NO_SCROLL,
  applyScroll,
  displayProgress,
  resumeAuto,
  type PlainScroll,
} from "../lyrics/plainScroll";
import { smoothPosition } from "../lyrics/smoothPosition";
import { type PlaybackTick } from "../core/state";
import { useLyraState } from "../useLyraState";
import { pairParts } from "./lyricPair";
import { positionAt } from "./trackTime";
import { cssEase, cssNumber } from "./tokens";
import "./LyricView.css";

type WindowSlot =
  | { type: "blank"; key: string }
  | {
      type: "line";
      key: string;
      line: LyricLine;
      isCurrent: boolean;
      translation: string | null;
      expected: boolean;
    };

const slotHeight = () => cssNumber("--lyric-slot");

// offsets: e.g. [-1, 0, 1, 2, 3] for 5 slots with 1-above bias.
// Out-of-bounds positions become blank spacers.
// Lines are keyed by their global index so Framer Motion tracks identity across window shifts.
function buildWindow(
  lines: LyricLine[],
  currentIndex: number,
  perLine: (string | null)[] | null,
  expected: boolean[],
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
      expected: expected[idx] ?? false,
    };
  });
}

function PairText({
  text,
  translation,
  awaiting,
}: {
  text: string;
  translation: string | null;
  awaiting: boolean;
}) {
  const { caption, main } = pairParts(text, translation, awaiting);
  return (
    <>
      {caption !== null && <span className="lyric-caption">{caption}</span>}
      {main === null ? (
        // A non-breaking space gives the bar exactly the big line's height.
        <span className="lyric-main lyric-placeholder" aria-hidden="true">
          {" "}
        </span>
      ) : (
        <span className="lyric-main">{main}</span>
      )}
    </>
  );
}

const LyricStack = memo(function LyricStack({
  lines,
  currentIndex,
  perLine,
  expected,
  awaiting,
  lineCount,
}: {
  lines: LyricLine[];
  currentIndex: number;
  perLine: (string | null)[] | null;
  expected: boolean[];
  awaiting: boolean;
  lineCount: number;
}) {
  const { above } = lyricWindowLayout(lineCount * slotHeight(), slotHeight());
  const offsets = Array.from({ length: lineCount }, (_, i) => i - above);
  const transition = { duration: cssNumber("--dur-fade") / 1000, ease: cssEase("--ease-standard") };

  // The outer element fades lines in and out; the dimming of non-current lines is CSS on the
  // inner one, so its value stays in tokens.css.
  return (
    <AnimatePresence mode="popLayout" initial={false}>
      {buildWindow(lines, currentIndex, perLine, expected, offsets).map((slot) =>
        slot.type === "blank" ? (
          <motion.div key={slot.key} className="lyric-slot" layout />
        ) : (
          <motion.div
            key={slot.key}
            layout
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={transition}
          >
            <div className={`lyric-line${slot.isCurrent ? " lyric-line--current" : ""}`}>
              <PairText
                text={slot.line.text}
                translation={slot.translation}
                awaiting={awaiting && slot.expected}
              />
            </div>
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
  expected,
  awaiting,
  songKey,
  durationMs,
  tickRef,
}: {
  lines: LyricLine[];
  perLine: (string | null)[] | null;
  expected: boolean[];
  awaiting: boolean;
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
          <div key={i} className="lyric-line lyric-line--plain">
            <PairText
              text={line.text}
              translation={perLine ? (perLine[i] ?? null) : null}
              awaiting={awaiting && (expected[i] ?? false)}
            />
          </div>
        ))}
      </div>
    </div>
  );
});

// Ready lyrics, synced or plain. Renders nothing otherwise (StatusView covers those states).
// The line count comes from this view's own height, so any host can size it.
export function LyricView() {
  const { track, tick, lyrics, translation } = useLyraState();
  const [currentIndex, setCurrentIndex] = useState(-1);
  // Integer line count; only updates when the count changes (not every resize pixel).
  const [lineCount, setLineCount] = useState(5);

  const tickRef = useRef<PlaybackTick | null>(null);
  const linesRef = useRef<LyricLine[]>([]);
  const lastIndexRef = useRef<number>(-1);
  const lineCountRef = useRef(5);
  const observerRef = useRef<ResizeObserver | null>(null);

  useEffect(() => {
    tickRef.current = tick;
  }, [tick]);

  // Advance the index only when it changes, so LyricStack (memoized) re-renders per line,
  // not per tick.
  useEffect(() => {
    const id = setInterval(() => {
      if (!tickRef.current) return;
      const idx = findCurrentLine(linesRef.current, positionAt(tickRef.current, Date.now()));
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

  // Attached only to the synced area, so the observed height is the room for lines.
  const lyricAreaCallbackRef = useCallback((el: HTMLDivElement | null) => {
    observerRef.current?.disconnect();
    observerRef.current = null;
    if (!el) return;
    observerRef.current = new ResizeObserver((entries) => {
      const h = entries[0].contentRect.height;
      const next = lyricWindowLayout(h, slotHeight()).count;
      if (next !== lineCountRef.current) {
        lineCountRef.current = next;
        setLineCount(next);
      }
    });
    observerRef.current.observe(el);
  }, []);

  if (lyrics.status !== "ready") return null;
  const awaiting = translation.status === "translating";

  if (!lyrics.synced) {
    return (
      <PlainLyricList
        lines={lyrics.lines}
        perLine={translation.perLine}
        expected={lyrics.expected}
        awaiting={awaiting}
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
        perLine={translation.perLine}
        expected={lyrics.expected}
        awaiting={awaiting}
        lineCount={lineCount}
      />
    </div>
  );
}
