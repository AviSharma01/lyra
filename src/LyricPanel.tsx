import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { load } from "@tauri-apps/plugin-store";
import { lyraCommands } from "./lyraCommands";
import { useLyraState } from "./useLyraState";
import { LyricView } from "./ui/LyricView";
import { StatusView } from "./ui/StatusView";
import { panelKey } from "./ui/panelKeys";
import { TrackHeader } from "./ui/TrackHeader";
import { statusScreen } from "./ui/statusScreen";
import { useDock } from "./window/useDock";

// The panel, floating or docked: theme, backing, grab handle, and the shared views laid out in a column.
export function LyricPanel() {
  const state = useLyraState();
  const dock = useDock();
  const [theme, setTheme] = useState<"minimal" | "immersive">("minimal");

  // Restore saved theme. Window starts hidden so the async read completes before first show.
  useEffect(() => {
    load("settings.json").then(async (store) => {
      const saved = await store.get<string>("theme");
      if (saved === "minimal" || saved === "immersive") setTheme(saved);
    });
  }, []);

  // Tray toggle: switch theme and persist the choice.
  useEffect(() => {
    const promise = listen<string>("set-theme", async (event) => {
      const t = event.payload as "minimal" | "immersive";
      setTheme(t);
      const store = await load("settings.json");
      await store.set("theme", t);
      await store.save();
    });
    return () => {
      promise.then((u) => u());
    };
  }, []);

  // Space, ←/→, ⇧←/⇧→, Esc while the panel is focused.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const action = panelKey(e);
      if (!action) return;
      e.preventDefault();
      if (action.do === "seekBy") lyraCommands.seekBy(action.deltaMs);
      else lyraCommands[action.do]();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div
      className="panel"
      data-theme={theme}
      data-dock={dock.edge ?? undefined}
      data-snap-hint={dock.hint ?? undefined}
    >
      {/* Unmounted, never src="": WebKit keeps painting the old blurred layer after an empty
          src until something else repaints that area. */}
      {state.track?.artwork && (
        <img className="immersive-backing" src={state.track.artwork} alt="" />
      )}
      <div className="grab-strip" data-tauri-drag-region>
        <div className="grab-handle" data-tauri-drag-region />
      </div>
      <TrackHeader />
      {statusScreen(state) === "lyrics" ? <LyricView /> : <StatusView />}
      <div className="panel-drag-spacer" data-tauri-drag-region />
    </div>
  );
}
