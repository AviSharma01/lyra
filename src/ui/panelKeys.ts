// The panel's own keys, when it's focused. Other surfaces choose their own.

export type PanelKey =
  { do: "playPause" | "next" | "previous" | "closePanel" } | { do: "seekBy"; deltaMs: number };

export interface KeyInput {
  key: string;
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  repeat: boolean;
}

export const SEEK_STEP_MS = 5_000;

// ⌘/⌃/⌥ combos are left to the system. Held keys repeat only for seeking, so holding
// Space or an arrow can't flicker play/pause or skip a run of songs.
export function panelKey(e: KeyInput): PanelKey | null {
  if (e.metaKey || e.ctrlKey || e.altKey) return null;
  const arrow = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
  if (arrow !== 0 && e.shiftKey) return { do: "seekBy", deltaMs: arrow * SEEK_STEP_MS };
  if (e.repeat) return null;
  if (arrow !== 0) return { do: arrow < 0 ? "previous" : "next" };
  if (e.key === " ") return { do: "playPause" };
  if (e.key === "Escape") return { do: "closePanel" };
  return null;
}
