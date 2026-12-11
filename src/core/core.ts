import {
  isUntranslated,
  needsUpgrade,
  noLyricsEntry,
  translatedEntry,
  type CachedEntry,
} from "../lyrics/cacheEntry";
import { buildCacheKey } from "../lyrics/normalize";
import type { LyricLine } from "../lyrics/parseLrc";
import { trackKey } from "../lyrics/trackKey";
import { translateSong } from "../lyrics/translate";
import { expectedTranslations } from "../lyrics/translatePlan";
import type { LyraAdapters, PlayerControl, SpotifyPlayback } from "./adapters";
import { createLookupPool } from "./lookups";
import {
  initialState,
  songMenu,
  type LyraState,
  type LyricsState,
  type SongMenu,
  type TrackInfo,
} from "./state";

// Absorbs rapid skips: a track is looked up only once it has played this long.
export const DEBOUNCE_MS = 400;
// How long a lookup waits before the status reads "Still looking…".
export const SLOW_MS = 10_000;
// The longest a pending control holds back poll ticks, should it never settle.
export const CONTROL_HOLD_MS = 2_000;

export interface LyraCore {
  getState(): LyraState;
  subscribe(listener: () => void): () => void;
  playback(p: SpotifyPlayback | null): void;
  // Tray "No lyrics / Show lyrics for this song".
  toggleSongLyrics(): Promise<void>;
  // Tray "Re-translate this song": the cache entry is replaced only on success.
  retranslateSong(): Promise<void>;
  // "Try again" after no lyrics or a failed lookup: looks the playing song up again.
  retryLookup(): Promise<void>;
  // Playback controls. Play/pause and seek move the tick at once; the poll corrects it.
  playPause(): void;
  next(): void;
  previous(): void;
  seek(ms: number): void;
}

const FETCHING: LyricsState = { status: "fetching" };
const NO_TRANSLATION = { status: "none", perLine: null } as const;

const sameMenu = (a: SongMenu, b: SongMenu) =>
  a.overridden === b.overridden &&
  a.toggleEnabled === b.toggleEnabled &&
  a.retranslateEnabled === b.retranslateEnabled;

const readyLyrics = (lines: LyricLine[], plain: boolean): LyricsState => ({
  status: "ready",
  synced: !plain,
  lines,
  expected: expectedTranslations(lines),
});

export function createLyraCore(adapters: LyraAdapters): LyraCore {
  const { cache, callModel, clock, setSongMenu } = adapters;
  const listeners = new Set<() => void>();
  let state = initialState;
  let sentMenu = songMenu(state);

  let playing: SpotifyPlayback | null = null;
  let currentKey: string | null = null;
  // The per-lookup counter: moves whenever what is shown is superseded (track change,
  // override, re-translate), and every async step stops once it has moved. A counter rather
  // than the key, so that A→B→A also stops the first play's work.
  let gen = 0;
  let cancelDebounce: (() => void) | null = null;
  let cancelSlow: (() => void) | null = null;
  // Aborted with every gen move, so a superseded translation stops its Ollama request
  // instead of running ahead of the next song's.
  let translation: AbortController | null = null;
  // Cache keys whose background upgrade failed this session; not retried until relaunch.
  const failedUpgrades = new Set<string>();
  // A poll read just before a control lands would briefly undo its optimistic tick, so the
  // same track's poll ticks are ignored while controls are pending (up to CONTROL_HOLD_MS).
  let pendingControls = 0;
  let holdUntil = 0;

  const pool = createLookupPool({
    fetchLyrics: adapters.fetchLyrics,
    cache,
    clock,
    isCurrent: (key) => key === currentKey,
    onRetrying: (key) => {
      const waiting = state.lyrics.status === "fetching" || state.lyrics.status === "slow";
      if (key === currentKey && waiting) update({ lyrics: { status: "retrying" } });
    },
  });

  setSongMenu(sentMenu);

  function update(patch: Partial<LyraState>): void {
    state = { ...state, ...patch };
    const menu = songMenu(state);
    if (!sameMenu(menu, sentMenu)) {
      sentMenu = menu;
      setSongMenu(menu);
    }
    for (const listener of listeners) listener();
  }

  function sendControl(c: PlayerControl): void {
    pendingControls++;
    holdUntil = clock.now() + CONTROL_HOLD_MS;
    const settled = () => {
      pendingControls--;
    };
    adapters.control(c).then(settled, settled);
  }

  const holdingTicks = () => pendingControls > 0 && clock.now() < holdUntil;

  function supersede(): number {
    gen++;
    translation?.abort();
    translation = null;
    cancelSlow?.();
    cancelSlow = null;
    return gen;
  }

  function startTranslation(): AbortSignal {
    translation?.abort();
    translation = new AbortController();
    return translation.signal;
  }

  function trackInfo(p: SpotifyPlayback, key: string): TrackInfo {
    return {
      key,
      title: p.track,
      artist: p.artist,
      album: p.album,
      durationMs: p.duration_ms,
      artwork: p.artwork_data ?? null,
    };
  }

  // Streams each checked chunk; caches only a complete, good translation of real lines.
  async function translate(ckey: string, lines: LyricLine[], plain: boolean, id: number) {
    update({ translation: { status: "translating", perLine: null } });
    const t = await translateSong(lines, {
      signal: startTranslation(),
      callModel,
      onChunk: (perLine) => {
        if (gen === id) update({ translation: { status: "translating", perLine } });
      },
    });
    if (gen !== id) return;
    if (t.kind === "failed") {
      update({ translation: { status: "failed", perLine: null } });
      return;
    }
    update({ translation: { status: "done", perLine: t.perLine } });
    // An empty result would be served from the cache forever.
    if (t.cacheable && lines.length > 0) {
      await cache.set(ckey, translatedEntry(lines, t.perLine, plain));
    }
  }

  async function showCached(ckey: string, cached: CachedEntry, id: number): Promise<void> {
    const plain = cached.plain === true;
    if (isUntranslated(cached)) {
      update({ lyrics: readyLyrics(cached.lines, plain) });
      await translate(ckey, cached.lines, plain, id);
      return;
    }
    update({
      lyrics: readyLyrics(cached.lines, plain),
      translation: { status: "done", perLine: cached.perLine },
    });
    if (!needsUpgrade(cached) || failedUpgrades.has(ckey)) return;
    // Quiet upgrade: the old translation stays until the new one is complete and good.
    const t = await translateSong(cached.lines, { signal: startTranslation(), callModel });
    if (gen !== id) return;
    if (t.kind === "failed" || !t.cacheable) {
      failedUpgrades.add(ckey);
      return;
    }
    update({ translation: { status: "done", perLine: t.perLine } });
    await cache.set(ckey, translatedEntry(cached.lines, t.perLine, plain));
  }

  async function lookUp(p: SpotifyPlayback, ckey: string, id: number): Promise<void> {
    cancelSlow = clock.setTimeout(() => {
      cancelSlow = null;
      if (gen === id && state.lyrics.status === "fetching") update({ lyrics: { status: "slow" } });
    }, SLOW_MS);
    const result = await pool.request(trackKey(p), {
      track: p.track,
      artist: p.artist,
      album: p.album,
      durationMs: p.duration_ms,
    });
    if (gen !== id) return;
    cancelSlow?.();
    cancelSlow = null;
    if (result.status === "synced" || result.status === "plain") {
      const plain = result.status === "plain";
      update({ lyrics: readyLyrics(result.lines, plain) });
      await translate(ckey, result.lines, plain, id);
      return;
    }
    // A dropped request was never sent; that only happens to songs no longer playing.
    const status = result.status === "dropped" ? "failed" : result.status;
    update({ lyrics: { status } });
  }

  async function show(p: SpotifyPlayback, id: number): Promise<void> {
    const ckey = buildCacheKey(p.track, p.artist);
    try {
      const cached = await cache.get(ckey);
      if (gen !== id) return;
      if (cached?.instrumental) {
        update({ lyrics: { status: "instrumental" }, songOverride: true });
        return;
      }
      if (cached) await showCached(ckey, cached, id);
      else await lookUp(p, ckey, id);
    } catch {
      if (gen === id) update({ lyrics: { status: "failed" } });
    }
  }

  return {
    getState: () => state,

    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    playback(p) {
      if (p === null) {
        playing = null;
        currentKey = null;
        cancelDebounce?.();
        cancelDebounce = null;
        supersede();
        update({
          received: true,
          track: null,
          tick: null,
          lyrics: { status: "idle" },
          translation: NO_TRANSLATION,
          songOverride: false,
          retranslating: false,
        });
        return;
      }

      playing = p;
      const key = trackKey(p);
      const track = trackInfo(p, key);
      const tick = {
        positionMs: p.position_ms,
        timestamp: clock.now(),
        playing: p.state === "playing",
      };
      // Same track: only the position moves. The pending lookup timer is left alone, which
      // is what keeps two quick same-key events from leaving "Fetching" stuck.
      if (key === currentKey) {
        update({ received: true, track, ...(holdingTicks() ? {} : { tick }) });
        return;
      }

      currentKey = key;
      cancelDebounce?.();
      const id = supersede();
      update({
        received: true,
        track,
        tick,
        lyrics: FETCHING,
        translation: NO_TRANSLATION,
        songOverride: false,
        retranslating: false,
      });
      cancelDebounce = clock.setTimeout(() => {
        cancelDebounce = null;
        void show(p, id);
      }, DEBOUNCE_MS);
    },

    async toggleSongLyrics() {
      const p = playing;
      if (!p) return;
      const ckey = buildCacheKey(p.track, p.artist);
      if (state.songOverride) {
        const id = supersede();
        update({
          lyrics: FETCHING,
          translation: NO_TRANSLATION,
          songOverride: false,
          retranslating: false,
        });
        await cache.delete(ckey);
        if (gen !== id) return;
        // Not debounced: the song is already playing.
        await show(p, id);
        return;
      }
      // A fresh gen stops an in-flight lookup or translation from overwriting the override.
      supersede();
      update({
        lyrics: { status: "instrumental" },
        translation: NO_TRANSLATION,
        songOverride: true,
        retranslating: false,
      });
      await cache.set(ckey, noLyricsEntry());
    },

    async retranslateSong() {
      const p = playing;
      if (!p || state.retranslating || state.lyrics.status !== "ready") return;
      const { lines, synced } = state.lyrics;
      const ckey = buildCacheKey(p.track, p.artist);
      // Also supersedes the first translation if it is still running; a track change
      // supersedes this one, so its result never lands on another song.
      const id = supersede();
      update({ retranslating: true });
      // Not streamed: the current translation stays until the new one is complete.
      const t = await translateSong(lines, { signal: startTranslation(), callModel });
      if (gen !== id) return;
      if (t.kind === "failed") {
        // A first translation cut short by this one would otherwise read "translating".
        const stopped = state.translation.status === "translating";
        update({
          retranslating: false,
          ...(stopped ? { translation: { ...state.translation, status: "failed" } } : {}),
        });
        return;
      }
      update({ retranslating: false, translation: { status: "done", perLine: t.perLine } });
      if (t.cacheable) await cache.set(ckey, translatedEntry(lines, t.perLine, !synced));
    },

    async retryLookup() {
      const p = playing;
      if (!p || (state.lyrics.status !== "none" && state.lyrics.status !== "failed")) return;
      const id = supersede();
      update({ lyrics: FETCHING, translation: NO_TRANSLATION });
      await show(p, id);
    },

    playPause() {
      const { track, tick } = state;
      if (!track || !tick) return;
      const now = clock.now();
      const at = tick.positionMs + (tick.playing ? now - tick.timestamp : 0);
      update({
        tick: {
          positionMs: Math.min(at, track.durationMs),
          timestamp: now,
          playing: !tick.playing,
        },
      });
      sendControl({ action: "playPause" });
    },

    // The next track isn't known until the poll, and "previous" may restart the song
    // instead, so neither guesses a tick.
    next() {
      if (state.track) sendControl({ action: "next" });
    },

    previous() {
      if (state.track) sendControl({ action: "previous" });
    },

    seek(ms) {
      const { track, tick } = state;
      if (!track || !Number.isFinite(ms)) return;
      const positionMs = Math.round(Math.min(Math.max(ms, 0), track.durationMs));
      update({ tick: { positionMs, timestamp: clock.now(), playing: tick?.playing ?? false } });
      sendControl({ action: "seek", positionMs });
    },
  };
}
