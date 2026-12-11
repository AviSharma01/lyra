import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  availableMonitors,
  getCurrentWindow,
  type PhysicalPosition,
  type PhysicalSize,
} from "@tauri-apps/api/window";
import { load } from "@tauri-apps/plugin-store";
import {
  DOCK_MAX_WIDTH,
  DOCK_MIN_WIDTH,
  FLOATING,
  parseDockState,
  restore,
  settle,
  snapEdge,
  toLogical,
  type Display,
  type DockState,
  type Edge,
  type Placement,
  type Rect,
} from "./snap";

const rect = (p: { x: number; y: number }, s: { width: number; height: number }): Rect => ({
  x: p.x,
  y: p.y,
  width: s.width,
  height: s.height,
});

// Each monitor in its own scale (see toLogical).
async function readDisplays(): Promise<Display[]> {
  return (await availableMonitors()).map((m) => ({
    frame: toLogical(rect(m.position, m.size), m.scaleFactor),
    workArea: toLogical(rect(m.workArea.position, m.workArea.size), m.scaleFactor),
  }));
}

async function readWindow(): Promise<Rect> {
  const win = getCurrentWindow();
  const [position, size, scale] = await Promise.all([
    win.outerPosition(),
    win.outerSize(),
    win.scaleFactor(),
  ]);
  return toLogical(rect(position, size), scale);
}

async function apply({ frame, state }: Placement): Promise<void> {
  const dock = state.edge
    ? { edge: state.edge, minWidth: DOCK_MIN_WIDTH, maxWidth: DOCK_MAX_WIDTH }
    : null;
  await invoke("set_panel_frame", { frame, dock });
  const store = await load("settings.json");
  await store.set("dock", state);
  await store.save();
}

const logError = (err: unknown) => {
  if (import.meta.env.DEV) console.log("[dock] error:", err);
};

// Docks the panel to a screen edge: restores on launch and on each show (a display or the Dock
// may have changed while hidden), settles after each drag or
// resize, and reports the edge it's docked to and the edge a drop would dock to (the glow).
export function useDock(): { edge: Edge | null; hint: Edge | null } {
  const [edge, setEdge] = useState<Edge | null>(null);
  const [hint, setHint] = useState<Edge | null>(null);

  useEffect(() => {
    let disposed = false;
    let state: DockState = FLOATING;
    // One at a time: a settle overlapping a restore would read a half-moved window.
    let queue = Promise.resolve();
    // Displays, size and scale for the drag in progress; read once on its first move.
    let gesture: Promise<[Display[], PhysicalSize, number]> | null = null;
    const win = getCurrentWindow();

    const run = (decide: typeof settle) => {
      queue = queue
        .then(async () => {
          const [current, displays] = await Promise.all([readWindow(), readDisplays()]);
          const next = decide(state, current, displays);
          if (!next || disposed) return;
          state = next.state;
          setEdge(state.edge);
          await apply(next);
        })
        .catch(logError);
      return queue;
    };

    const onDragged = async (position: PhysicalPosition) => {
      const current = (gesture ??= Promise.all([
        readDisplays(),
        win.outerSize(),
        win.scaleFactor(),
      ]));
      const [displays, size, scale] = await current;
      // The drag ended while this was reading.
      if (gesture !== current || disposed) return;
      setHint(snapEdge(toLogical(rect(position, size), scale), displays)?.edge ?? null);
    };

    const unlisteners = [
      listen<PhysicalPosition>("panel-dragged", (e) => void onDragged(e.payload).catch(logError)),
      listen("panel-settled", () => {
        gesture = null;
        setHint(null);
        void run(settle);
      }),
      // Not on focus: clicking an unfocused panel to drag it focuses it, mid-drag.
      listen("panel-shown", () => void run(restore)),
    ];

    load("settings.json")
      .then(async (store) => {
        state = parseDockState(await store.get("dock"));
        if (!disposed) setEdge(state.edge);
        await run(restore);
      })
      .catch(logError)
      .finally(() => {
        if (!disposed) invoke("panel_ready").catch(logError);
      });

    return () => {
      disposed = true;
      for (const unlisten of unlisteners) void unlisten.then((u) => u());
    };
  }, []);

  return { edge, hint };
}
