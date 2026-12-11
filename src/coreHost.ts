import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { fetch } from "@tauri-apps/plugin-http";
import type { SpotifyPlayback } from "./core/adapters";
import { createLyraCore } from "./core/core";
import { cacheAdd, cacheDelete, cacheGet, cacheSet } from "./lyrics/cache";
import { fetchLyrics } from "./lyrics/fetchLyrics";
import { ollamaChat } from "./lyrics/translate";

// The one core instance. Only the main window loads this module; other views will get the
// state from it rather than run their own lookups.
export const core = createLyraCore({
  fetchLyrics: (req, cancel) =>
    fetchLyrics(req.track, req.artist, req.album, req.durationMs, cancel),
  cache: { get: cacheGet, set: cacheSet, add: cacheAdd, delete: cacheDelete },
  callModel: ollamaChat(fetch),
  clock: {
    now: Date.now,
    setTimeout: (fn, ms) => {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    },
  },
  // Only enabled/label state goes to Rust; the tray owns the wording.
  setSongMenu: ({ overridden, toggleEnabled, retranslateEnabled }) => {
    invoke("set_song_menu", { overridden, toggleEnabled, retranslateEnabled }).catch(
      (err: unknown) => {
        if (import.meta.env.DEV) console.log("[tray] set_song_menu error:", err);
      },
    );
  },
  // A refused control still settles; the next poll shows what Spotify really did.
  control: (control) =>
    invoke<void>("control_spotify", { control }).catch((err: unknown) => {
      if (import.meta.env.DEV) console.log("[control] control_spotify error:", err);
    }),
});

// Outside React, so StrictMode's double mount can't register the listeners twice.
export function startCore(): void {
  void listen<SpotifyPlayback | null>("playback", (event) => core.playback(event.payload));
  void listen("toggle-song-lyrics", () => void core.toggleSongLyrics());
  void listen("retranslate-song", () => void core.retranslateSong());
}
