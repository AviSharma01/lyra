import { useEffect, useRef, useState, memo, useCallback, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { load } from "@tauri-apps/plugin-store";
import { fetch } from "@tauri-apps/plugin-http";
import { motion, AnimatePresence } from "motion/react";
import { fetchLyrics, type LyricsResult } from "./lyrics/fetchLyrics";
import { type LyricLine } from "./lyrics/parseLrc";
import { findCurrentLine } from "./lyrics/findCurrentLine";
import { ollamaChat, translateSong, type TranslationResult } from "./lyrics/translate";
import {
  buildCacheKey,
  cacheDelete,
  cacheGet,
  cacheSet,
  needsUpgrade,
  noLyricsEntry,
  translatedEntry,
} from "./lyrics/cache";
import { lyricWindowLayout } from "./lyrics/lyricWindowLayout";
import { trackKey } from "./lyrics/trackKey";
import { retryDelay } from "./lyrics/retryPolicy";
import {
  NO_SCROLL,
  applyScroll,
  displayProgress,
  resumeAuto,
  type PlainScroll,
} from "./lyrics/plainScroll";
import { smoothPosition } from "./lyrics/smoothPosition";

interface SpotifyState {
  track: string;
  artist: string;
  album: string;
  duration_ms: number;
  position_ms: number;
  state: "playing" | "paused" | "stopped";
  artwork_data?: string;
}

type Playback = SpotifyState | null;

// Last poll's position and when it arrived; interpolated from between polls.
interface PlaybackTick {
  positionMs: number;
  timestamp: number;
  playing: boolean;
}

const callModel = ollamaChat(fetch);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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

export function LyricPanel() {
  const [playback, setPlayback] = useState<Playback | undefined>(undefined);
  const [displayPosition, setDisplayPosition] = useState(0);
  const [lyrics, setLyrics] = useState<LyricsResult | "fetching" | "retrying" | null>(null);
  const [translationResult, setTranslationResult] = useState<TranslationResult | null>(null);
  const [currentIndex, setCurrentIndex] = useState(-1);
  // Integer line count; only updates when the count changes (not every resize pixel).
  const [lineCount, setLineCount] = useState(5);
  const [theme, setTheme] = useState<"minimal" | "immersive">("minimal");
  // The current song shows the manual "No lyrics for this song" override.
  const [songOverride, setSongOverride] = useState(false);
  const [retranslating, setRetranslating] = useState(false);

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
  const fetchedKeyRef = useRef<string | null>(null);
  const lookupIdRef = useRef(0);
  // Aborted wherever lookupIdRef moves on, so a superseded translation also stops its
  // in-flight Ollama request instead of running ahead of the next song's.
  const translationAbortRef = useRef<AbortController | null>(null);
  // Cache keys whose background upgrade failed this session; not retried until relaunch.
  const failedUpgradesRef = useRef(new Set<string>());
  const linesRef = useRef<LyricLine[]>([]);
  const lastIndexRef = useRef<number>(-1);
  const lineCountRef = useRef(5);
  const observerRef = useRef<ResizeObserver | null>(null);

  useEffect(() => {
    const promise = listen<Playback>("playback", (event) => setPlayback(event.payload));
    return () => {
      promise.then((u) => u());
    };
  }, []);

  // Anchor interpolation to each incoming tick.
  useEffect(() => {
    if (playback == null) {
      tickRef.current = null;
      setDisplayPosition(0);
      return;
    }
    tickRef.current = {
      positionMs: playback.position_ms,
      timestamp: Date.now(),
      playing: playback.state === "playing",
    };
  }, [playback]);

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

  const cancelTranslation = useCallback(() => {
    translationAbortRef.current?.abort();
    translationAbortRef.current = null;
  }, []);

  const startTranslation = useCallback((): AbortSignal => {
    cancelTranslation();
    translationAbortRef.current = new AbortController();
    return translationAbortRef.current.signal;
  }, [cancelTranslation]);

  // Eager part of a lookup: claims the key and a fresh id, which supersedes whatever the
  // previous lookup, translation or re-translate still has in flight.
  const beginLookup = useCallback(
    (p: SpotifyState): number => {
      cancelTranslation();
      fetchedKeyRef.current = trackKey(p);
      setLyrics("fetching");
      setTranslationResult(null);
      setSongOverride(false);
      setRetranslating(false);
      return ++lookupIdRef.current;
    },
    [cancelTranslation],
  );

  const lookUp = useCallback(
    async (playback: SpotifyState, lookupId: number) => {
      // Clearing the timer can't cancel a lookup whose timer has already fired, so after
      // each await drop the result if the track (or its corrected duration) has moved on.
      // That includes the cache write: the cache key omits duration, so a stale result
      // could be served for the corrected key. An id rather than the key, so that A→B→A
      // also stops the first play's retries instead of running two loops for A.
      const superseded = () => lookupIdRef.current !== lookupId;

      try {
        const ckey = buildCacheKey(playback.track, playback.artist);
        const cached = await cacheGet(ckey);
        if (superseded()) return;
        if (cached?.instrumental) {
          setLyrics({ status: "instrumental" });
          setSongOverride(true);
          return;
        }
        if (cached) {
          setLyrics({ status: cached.plain ? "plain" : "synced", lines: cached.lines });
          setTranslationResult({ kind: "translated", perLine: cached.perLine });
          if (!needsUpgrade(cached) || failedUpgradesRef.current.has(ckey)) return;
          // Quiet upgrade: the old translation stays until the new one is complete and good.
          const t = await translateSong(cached.lines, { signal: startTranslation(), callModel });
          if (superseded()) return;
          if (t.kind === "failed" || !t.cacheable) {
            failedUpgradesRef.current.add(ckey);
            return;
          }
          setTranslationResult(t);
          await cacheSet(ckey, translatedEntry(cached.lines, t.perLine, cached.plain === true));
          return;
        }

        const lookup = () =>
          fetchLyrics(playback.track, playback.artist, playback.album, playback.duration_ms);
        // Retries the whole lookup here, not inside the request, so superseded() ends them.
        let result = await lookup();
        if (superseded()) return;
        for (let retries = 0; result.status === "failed" && result.retryable; retries++) {
          const delay = retryDelay(retries, result.retryAfterMs);
          if (delay === null) break;
          setLyrics("retrying");
          await sleep(delay);
          if (superseded()) return;
          result = await lookup();
          if (superseded()) return;
        }
        setLyrics(result);

        if (result.status !== "synced" && result.status !== "plain") return;

        const t = await translateSong(result.lines, {
          signal: startTranslation(),
          callModel,
          // Each chunk shows as soon as it is checked.
          onChunk: (perLine) => {
            if (!superseded()) setTranslationResult({ kind: "translated", perLine });
          },
        });
        if (superseded()) return;
        if (t.kind !== "failed") {
          setTranslationResult(t);
          // An empty result would be served from the cache forever.
          if (t.cacheable && result.lines.length > 0) {
            await cacheSet(
              ckey,
              translatedEntry(result.lines, t.perLine, result.status === "plain"),
            );
          }
        }
      } catch {
        if (superseded()) return;
        setLyrics({ status: "failed", retryable: false });
      }
    },
    [startTranslation],
  );

  // Fetch lyrics when track identity changes, debounced 400ms to absorb rapid skips.
  // fetchedKeyRef is set eagerly (before the timer) so that A→B→A within 400ms
  // works: cancelling B's timer leaves ref="B", A's guard fails, A re-fetches correctly
  // instead of deadlocking on "fetching" with no timer in flight.
  useEffect(() => {
    if (!playback) {
      fetchedKeyRef.current = null;
      lookupIdRef.current++;
      cancelTranslation();
      setLyrics(null);
      setTranslationResult(null);
      setSongOverride(false);
      setRetranslating(false);
      return;
    }
    if (trackKey(playback) === fetchedKeyRef.current) return;
    const lookupId = beginLookup(playback);
    const timer = setTimeout(() => lookUp(playback, lookupId), 400);
    return () => clearTimeout(timer);
  }, [playback, beginLookup, lookUp, cancelTranslation]);

  // Tray "No lyrics / Show lyrics for this song", for the track the panel is showing.
  async function toggleSongLyrics() {
    if (!playback) return;
    const ckey = buildCacheKey(playback.track, playback.artist);
    if (songOverride) {
      const lookupId = beginLookup(playback);
      await cacheDelete(ckey);
      if (lookupIdRef.current !== lookupId) return;
      // Not debounced: a poll landing within 400ms would clear the timer and leave "Fetching".
      await lookUp(playback, lookupId);
      return;
    }
    // A fresh id stops an in-flight lookup or translation from overwriting the override.
    lookupIdRef.current++;
    cancelTranslation();
    setLyrics({ status: "instrumental" });
    setTranslationResult(null);
    setSongOverride(true);
    setRetranslating(false);
    await cacheSet(ckey, noLyricsEntry());
  }

  // Tray "Re-translate this song": the cache entry is replaced only on success.
  async function retranslateSong() {
    if (!playback || retranslating) return;
    if (lyrics === null || lyrics === "fetching" || lyrics === "retrying") return;
    if (lyrics.status !== "synced" && lyrics.status !== "plain") return;
    const { status, lines } = lyrics;
    const ckey = buildCacheKey(playback.track, playback.artist);
    // Also supersedes the first translation if it is still running; a track change
    // supersedes this one, so its result never lands on another song.
    const id = ++lookupIdRef.current;
    setRetranslating(true);
    // Not streamed: the current translation stays until the new one is complete.
    const t = await translateSong(lines, { signal: startTranslation(), callModel });
    if (lookupIdRef.current !== id) return;
    setRetranslating(false);
    if (t.kind === "failed") return;
    setTranslationResult(t);
    if (t.cacheable) await cacheSet(ckey, translatedEntry(lines, t.perLine, status === "plain"));
  }

  // The listeners are registered once, so they call through a ref to this render's handlers.
  const trayActionsRef = useRef({ toggleSongLyrics, retranslateSong });
  useEffect(() => {
    trayActionsRef.current = { toggleSongLyrics, retranslateSong };
  });
  useEffect(() => {
    const toggle = listen("toggle-song-lyrics", () => trayActionsRef.current.toggleSongLyrics());
    const retranslate = listen("retranslate-song", () => trayActionsRef.current.retranslateSong());
    return () => {
      toggle.then((u) => u());
      retranslate.then((u) => u());
    };
  }, []);

  const shownLines =
    lyrics !== null &&
    lyrics !== "fetching" &&
    lyrics !== "retrying" &&
    (lyrics.status === "synced" || lyrics.status === "plain")
      ? lyrics.lines
      : null;
  const toggleEnabled = playback != null;
  const retranslateEnabled = shownLines !== null && shownLines.length > 0 && !retranslating;

  // Only enabled/label state goes to Rust; the tray owns the wording.
  useEffect(() => {
    invoke("set_song_menu", { overridden: songOverride, toggleEnabled, retranslateEnabled }).catch(
      (err: unknown) => {
        if (import.meta.env.DEV) console.log("[tray] set_song_menu error:", err);
      },
    );
  }, [songOverride, toggleEnabled, retranslateEnabled]);

  // Wire linesRef when synced lyrics arrive. Keyed on lyrics, not track change, because
  // lyrics resolve async — setting linesRef on track change would write stale empty lines.
  useEffect(() => {
    if (
      lyrics !== null &&
      lyrics !== "fetching" &&
      lyrics !== "retrying" &&
      lyrics.status === "synced"
    ) {
      linesRef.current = lyrics.lines;
    } else {
      linesRef.current = [];
    }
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
    playback && playback.duration_ms > 0 ? Math.min(displayPosition / playback.duration_ms, 1) : 0;

  function renderLyricsArea() {
    if (lyrics === null || lyrics === "fetching" || lyrics === "retrying") {
      return (
        <div className="lyric-area lyric-area--status">
          {lyrics === "fetching" && <p className="lyric-status">Fetching lyrics…</p>}
          {lyrics === "retrying" && <p className="lyric-status">Retrying lyrics…</p>}
        </div>
      );
    }
    if (lyrics.status === "instrumental") {
      return (
        <div className="lyric-area lyric-area--status">
          <p className="lyric-status">♪</p>
        </div>
      );
    }
    if (lyrics.status === "none") {
      return (
        <div className="lyric-area lyric-area--status">
          <p className="lyric-status">No synced lyrics</p>
        </div>
      );
    }
    if (lyrics.status === "failed") {
      return (
        <div className="lyric-area lyric-area--status">
          <p className="lyric-status">Couldn't load lyrics</p>
        </div>
      );
    }
    const perLine = translationResult?.kind === "translated" ? translationResult.perLine : null;
    if (lyrics.status === "plain") {
      return (
        <PlainLyricList
          lines={lyrics.lines}
          perLine={perLine}
          songKey={playback ? trackKey(playback) : ""}
          durationMs={playback?.duration_ms ?? 0}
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
      <img className="immersive-backing" src={playback?.artwork_data ?? ""} alt="" />
      <div className="panel-drag-spacer" data-tauri-drag-region />
      {playback === undefined ? (
        <p className="status-text">Loading…</p>
      ) : playback === null ? (
        <p className="status-text">Open Spotify to see lyrics</p>
      ) : (
        <>
          <div className="track-header" data-tauri-drag-region>
            <div className="track-info-row">
              {playback.artwork_data && (
                <img className="track-art" src={playback.artwork_data} alt="" />
              )}
              <p className="track-meta">
                {playback.track} · {playback.artist}
              </p>
              {lyrics !== null &&
                lyrics !== "fetching" &&
                lyrics !== "retrying" &&
                lyrics.status === "plain" && <span className="unsynced-badge">Unsynced</span>}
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
