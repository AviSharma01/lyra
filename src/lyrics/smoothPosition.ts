// Poll anchors land a few hundred ms off at most; a bigger gap is a seek, so jump to it.
const SNAP_MS = 1500;
// Time constant over which a small poll correction is absorbed.
const CORRECTION_MS = 500;

// One animation frame of the shown playback position: advance by the elapsed time, then
// close part of the gap to the poll-based target. Never steps backward for a small
// correction; when ahead it slows down until the target catches up.
export function smoothPosition(
  shownMs: number,
  targetMs: number,
  dtMs: number,
  playing: boolean,
): number {
  if (Math.abs(targetMs - shownMs) > SNAP_MS) return targetMs;
  const predicted = shownMs + (playing ? dtMs : 0);
  const next = predicted + (targetMs - predicted) * Math.min(1, dtMs / CORRECTION_MS);
  return Math.max(next, shownMs);
}
