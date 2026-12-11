// Type-only imports: the runtime pieces (plugin-http, SQLite, Ollama, timers) come in through
// LyraAdapters, so the core loads in vitest without a Tauri runtime.
import type { LyricsResult } from "../lyrics/fetchLyrics";
import type { CachedEntry } from "../lyrics/cacheEntry";
import type { CallModel } from "../lyrics/translate";
import type { SongMenu } from "./state";

// The Rust "playback" event payload, as emitted.
export interface SpotifyPlayback {
  track: string;
  artist: string;
  album: string;
  duration_ms: number;
  position_ms: number;
  state: "playing" | "paused" | "stopped";
  artwork_data?: string;
}

// The Rust Control enum's shape. positionMs is a whole number of ms within the track.
export type PlayerControl =
  | { action: "playPause" }
  | { action: "next" }
  | { action: "previous" }
  | { action: "seek"; positionMs: number };

export interface TrackRequest {
  track: string;
  artist: string;
  album: string;
  durationMs: number;
}

export interface LyricCache {
  get(key: string): Promise<CachedEntry | null>;
  set(key: string, entry: CachedEntry): Promise<void>;
  // Writes only when the key has no entry.
  add(key: string, entry: CachedEntry): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface Clock {
  now(): number;
  // Returns a cancel function.
  setTimeout(fn: () => void, ms: number): () => void;
}

export interface LyraAdapters {
  // fetchLyrics in the app; it writes lookup_log itself. After a cancel it resolves as a
  // final failure.
  fetchLyrics(req: TrackRequest, cancel: AbortSignal): Promise<LyricsResult>;
  cache: LyricCache;
  callModel: CallModel;
  clock: Clock;
  setSongMenu(menu: SongMenu): void;
  // Settles once Spotify has run the control or refused it.
  control(c: PlayerControl): Promise<void>;
}
