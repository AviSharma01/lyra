import type { PlaybackTick } from "../core/state";

// The position now, interpolated from the last poll while playing.
export function positionAt(tick: PlaybackTick, now: number): number {
  return tick.positionMs + (tick.playing ? now - tick.timestamp : 0);
}

// 83_000 → "1:23". Negative or missing values read as 0:00.
export function formatTime(ms: number): string {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  const seconds = total % 60;
  return `${Math.floor(total / 60)}:${seconds < 10 ? "0" : ""}${seconds}`;
}
