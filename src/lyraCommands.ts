import { invoke } from "@tauri-apps/api/core";
import { core } from "./coreHost";
import { positionAt } from "./ui/trackTime";

// The calls views make. They go through here rather than coreHost, so a later window that only
// mirrors the state can send them over IPC instead. Each checks the state first, so a double
// click can't toggle twice.
export const lyraCommands = {
  retryLookup: () => void core.retryLookup(),
  stopSearching: () => {
    if (!core.getState().songOverride) void core.toggleSongLyrics();
  },
  searchAgain: () => {
    if (core.getState().songOverride) void core.toggleSongLyrics();
  },
  retryTranslation: () => void core.retranslateSong(),
  playPause: () => core.playPause(),
  next: () => core.next(),
  previous: () => core.previous(),
  seek: (ms: number) => core.seek(ms),
  // From the shown (optimistic) position, so repeated presses add up.
  seekBy: (deltaMs: number) => {
    const { tick } = core.getState();
    if (tick) core.seek(positionAt(tick, Date.now()) + deltaMs);
  },
  closePanel: () => {
    invoke("hide_panel").catch((err: unknown) => {
      if (import.meta.env.DEV) console.log("[panel] hide_panel error:", err);
    });
  },
  openSpotify: () => {
    invoke("open_spotify").catch((err: unknown) => {
      if (import.meta.env.DEV) console.log("[status] open_spotify error:", err);
    });
  },
};
