// Manual nudge for the plain (unsynced) view, in progress units (0–1): the same scale as
// auto-scroll, so the offset is independent of the list's pixel height.
export interface PlainScroll {
  // The trackKey this state belongs to; any other track reads it as untouched.
  key: string | null;
  offset: number;
  // Position pinned while the user is scrolling; null when auto-scroll is running.
  held: number | null;
}

export const NO_SCROLL: PlainScroll = { key: null, offset: 0, held: null };

const clamp01 = (p: number) => Math.min(Math.max(p, 0), 1);

export function displayProgress(s: PlainScroll, key: string, auto: number): number {
  if (s.key !== key) return auto;
  return s.held ?? clamp01(auto + s.offset);
}

// Clamped here, not only on display, so scrolling past an end leaves no hidden excess
// that auto-scroll would first have to eat through.
export function applyScroll(
  s: PlainScroll,
  key: string,
  auto: number,
  deltaP: number,
): PlainScroll {
  return {
    key,
    offset: s.key === key ? s.offset : 0,
    held: clamp01(displayProgress(s, key, auto) + deltaP),
  };
}

// The offset is re-anchored to the held position, so the list continues from where the user
// left it, at normal pace and with no jump.
export function resumeAuto(s: PlainScroll, auto: number): PlainScroll {
  if (s.held === null) return s;
  return { key: s.key, offset: s.held - auto, held: null };
}
