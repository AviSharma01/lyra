import { invoke } from "@tauri-apps/api/core";
import { core } from "./coreHost";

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
  openSpotify: () => {
    invoke("open_spotify").catch((err: unknown) => {
      if (import.meta.env.DEV) console.log("[status] open_spotify error:", err);
    });
  },
};
