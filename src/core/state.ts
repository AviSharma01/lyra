import type { LyricLine } from "../lyrics/parseLrc";

// Everything here stays JSON-safe (null, never undefined; no class instances): a later phase
// sends this state unchanged to other windows and the desk device.

export interface TrackInfo {
  // trackKey(): title::artist::rounded seconds.
  key: string;
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  // Kept here for the view. A later broadcast should send the tick on its own rather than
  // this whole object, data URL included, every second.
  artwork: string | null;
}

// The last poll's position and when it arrived; views interpolate from it between polls.
export interface PlaybackTick {
  positionMs: number;
  timestamp: number;
  playing: boolean;
}

export type LyricsState =
  | { status: "idle" | "fetching" | "slow" | "retrying" | "none" | "instrumental" | "failed" }
  // expected: per line, whether a translation is on its way (expectedTranslations).
  | { status: "ready"; synced: boolean; lines: LyricLine[]; expected: boolean[] };

export interface TranslationState {
  status: "none" | "translating" | "done" | "failed";
  // Streamed chunks show while translating; null until the first one.
  perLine: (string | null)[] | null;
}

export interface LyraState {
  // False until the first playback event.
  received: boolean;
  // Null when Spotify is closed or has nothing loaded.
  track: TrackInfo | null;
  tick: PlaybackTick | null;
  lyrics: LyricsState;
  translation: TranslationState;
  // The manual "No lyrics for this song" override is on for this song.
  songOverride: boolean;
  retranslating: boolean;
}

// The tray's per-song items; the tray owns the wording.
export interface SongMenu {
  overridden: boolean;
  toggleEnabled: boolean;
  retranslateEnabled: boolean;
}

export const initialState: LyraState = {
  received: false,
  track: null,
  tick: null,
  lyrics: { status: "idle" },
  translation: { status: "none", perLine: null },
  songOverride: false,
  retranslating: false,
};

export function songMenu(s: LyraState): SongMenu {
  return {
    overridden: s.songOverride,
    toggleEnabled: s.track !== null,
    retranslateEnabled:
      s.lyrics.status === "ready" && s.lyrics.lines.length > 0 && !s.retranslating,
  };
}
