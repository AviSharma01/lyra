import type { LyraState } from "../core/state";

export type StatusScreen =
  | "blank"
  | "nothing-playing"
  | "fetching"
  | "still-looking"
  | "no-lyrics"
  | "failed"
  | "instrumental"
  | "instrumental-override"
  | "lyrics";

// Which screen the lyric area shows; "lyrics" means LyricView.
export function statusScreen(
  s: Pick<LyraState, "received" | "track" | "lyrics" | "songOverride">,
): StatusScreen {
  if (!s.received) return "blank";
  if (s.track === null) return "nothing-playing";
  switch (s.lyrics.status) {
    case "idle":
      return "blank";
    case "fetching":
      return "fetching";
    case "slow":
    case "retrying":
      return "still-looking";
    case "none":
      return "no-lyrics";
    case "failed":
      return "failed";
    case "instrumental":
      return s.songOverride ? "instrumental-override" : "instrumental";
    case "ready":
      return "lyrics";
  }
}
