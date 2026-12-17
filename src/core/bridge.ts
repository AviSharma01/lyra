import type { LyricLine } from "../lyrics/parseLrc";
import type { LyraState, LyricsState, TranslationState } from "./state";

// What Lyra sends over the bridge socket, one JSON object per line. Every type always has the
// same keys, with null or empty for "nothing", so a reader needs one shape per type. Rust adds
// one more, { v: 1, type: "panel", visible }, since it owns the window.
export type BridgeMessage =
  | {
      v: 1;
      type: "track";
      // Null, like the other fields, when nothing is playing.
      key: string | null;
      title: string | null;
      artist: string | null;
      album: string | null;
      durationMs: number | null;
      artwork: string | null;
    }
  | {
      v: 1;
      type: "lyrics";
      status: LyricsState["status"];
      synced: boolean;
      lines: LyricLine[];
      expected: boolean[];
    }
  | {
      v: 1;
      type: "translation";
      status: TranslationState["status"];
      perLine: (string | null)[] | null;
    }
  | {
      v: 1;
      type: "tick";
      positionMs: number | null;
      // Epoch ms when the position arrived; readers interpolate from it.
      timestamp: number | null;
      playing: boolean;
    };

// Shared, so two states without lyrics compare equal.
const NO_LINES: LyricLine[] = [];
const NO_EXPECTED: boolean[] = [];

function messages({ track, tick, lyrics, translation }: LyraState): BridgeMessage[] {
  const ready = lyrics.status === "ready" ? lyrics : null;
  return [
    {
      v: 1,
      type: "track",
      key: track?.key ?? null,
      title: track?.title ?? null,
      artist: track?.artist ?? null,
      album: track?.album ?? null,
      durationMs: track?.durationMs ?? null,
      artwork: track?.artwork ?? null,
    },
    {
      v: 1,
      type: "lyrics",
      status: lyrics.status,
      synced: ready?.synced ?? false,
      lines: ready?.lines ?? NO_LINES,
      expected: ready?.expected ?? NO_EXPECTED,
    },
    { v: 1, type: "translation", status: translation.status, perLine: translation.perLine },
    {
      v: 1,
      type: "tick",
      positionMs: tick?.positionMs ?? null,
      timestamp: tick?.timestamp ?? null,
      playing: tick?.playing ?? false,
    },
  ];
}

// By field, not by object: the core makes a new track object on every poll. Arrays compare by
// reference, as the core replaces them when they change.
function same(a: BridgeMessage, b: BridgeMessage): boolean {
  const other = new Map<string, unknown>(Object.entries(b));
  return Object.entries(a).every(([key, value]) => other.get(key) === value);
}

// The messages that bring a reader from prev to next: all of them on the first playback event,
// then only the parts that changed. The track comes first, so what follows belongs to it.
export function bridgeMessages(prev: LyraState, next: LyraState): BridgeMessage[] {
  if (!next.received) return [];
  const all = messages(next);
  if (!prev.received) return all;
  const before = messages(prev);
  return all.filter((message, i) => !same(message, before[i]));
}
