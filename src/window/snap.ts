// Where the panel docks. Pure maths in logical points (top-left origin), the one coordinate space
// that stays consistent across displays with different scales; useDock reads the geometry and
// moves the window.

export type Edge = "left" | "right";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Size {
  width: number;
  height: number;
}

// frame: the whole screen; workArea: without the menu bar and the Dock.
export interface Display {
  frame: Rect;
  workArea: Rect;
}

export interface DockState {
  edge: Edge | null;
  widths: Partial<Record<Edge, number>>;
  // The size to float at again after undocking.
  floating: Size | null;
}

export interface Placement {
  frame: Rect;
  state: DockState;
}

export const SNAP_ZONE = 24;
export const DOCK_MIN_WIDTH = 220;
export const DOCK_MAX_WIDTH = 420;
export const DOCK_DEFAULT_WIDTH = 320;
// The window's configured size (tauri.conf.json); used only if a docked state lost its floating size.
const FLOATING_FALLBACK: Size = { width: 360, height: 560 };
// Within this, two edges touch and two frames are the same: positions are floats.
const EPSILON = 1;

export const FLOATING: DockState = { edge: null, widths: {}, floating: null };

// Tauri reports each monitor in its own scale and the window in the window's scale; dividing by
// that scale brings both back to points.
export function toLogical(rect: Rect, scale: number): Rect {
  return {
    x: rect.x / scale,
    y: rect.y / scale,
    width: rect.width / scale,
    height: rect.height / scale,
  };
}

const right = (r: Rect) => r.x + r.width;
const bottom = (r: Rect) => r.y + r.height;
const overlap = (a0: number, a1: number, b0: number, b1: number) =>
  Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
const overlapArea = (a: Rect, b: Rect) =>
  overlap(a.x, right(a), b.x, right(b)) * overlap(a.y, bottom(a), b.y, bottom(b));
const centreDistance = (a: Rect, b: Rect) =>
  Math.hypot(a.x + a.width / 2 - (b.x + b.width / 2), a.y + a.height / 2 - (b.y + b.height / 2));

// The display holding most of the window; one wholly off-screen goes to the nearest display.
export function displayFor(win: Rect, displays: Display[]): Display | null {
  let best: Display | null = null;
  let bestArea = 0;
  for (const d of displays) {
    const area = overlapArea(win, d.frame);
    if (area > bestArea) [best, bestArea] = [d, area];
  }
  if (best) return best;
  let nearest: Display | null = null;
  for (const d of displays) {
    if (!nearest || centreDistance(win, d.frame) < centreDistance(win, nearest.frame)) nearest = d;
  }
  return nearest;
}

// An edge another display touches is a way across, not a dock.
export function openEdges(display: Display, displays: Display[]): Edge[] {
  const f = display.frame;
  const touches = (otherX: (o: Rect) => number, x: number) =>
    displays.some(
      (o) =>
        o !== display &&
        Math.abs(otherX(o.frame) - x) < EPSILON &&
        overlap(f.y, bottom(f), o.frame.y, bottom(o.frame)) > 0,
    );
  const edges: Edge[] = [];
  if (!touches(right, f.x)) edges.push("left");
  if (!touches((o) => o.x, right(f))) edges.push("right");
  return edges;
}

// The edge a window dropped here docks to: its own edge within SNAP_ZONE of an open work-area
// edge, or past it. Also drives the drag glow.
export function snapEdge(win: Rect, displays: Display[]): { edge: Edge; display: Display } | null {
  const display = displayFor(win, displays);
  if (!display) return null;
  const wa = display.workArea;
  const open = openEdges(display, displays);
  const gaps: [Edge, number][] = [
    ["left", win.x - wa.x],
    ["right", right(wa) - right(win)],
  ];
  const hits = gaps.filter(([edge, gap]) => gap <= SNAP_ZONE && open.includes(edge));
  if (hits.length === 0) return null;
  hits.sort((a, b) => a[1] - b[1]);
  return { edge: hits[0][0], display };
}

export const clampDockWidth = (width: number): number =>
  Math.min(DOCK_MAX_WIDTH, Math.max(DOCK_MIN_WIDTH, Math.round(width)));

// Flush with the edge, the work area's full height; never wider than the work area.
export function dockedFrame(workArea: Rect, edge: Edge, width: number): Rect {
  const w = Math.min(clampDockWidth(width), workArea.width);
  return {
    x: edge === "left" ? workArea.x : right(workArea) - w,
    y: workArea.y,
    width: w,
    height: workArea.height,
  };
}

// The old size under the grab point: centred on the dropped column, same top, inside the work area.
export function undockedFrame(dropped: Rect, floating: Size, workArea: Rect): Rect {
  const width = Math.min(floating.width, workArea.width);
  const height = Math.min(floating.height, workArea.height);
  const clamp = (v: number, lo: number, hi: number) => Math.round(Math.min(Math.max(v, lo), hi));
  return {
    x: clamp(dropped.x + dropped.width / 2 - width / 2, workArea.x, right(workArea) - width),
    y: clamp(dropped.y, workArea.y, bottom(workArea) - height),
    width,
    height,
  };
}

const sameFrame = (a: Rect, b: Rect) =>
  Math.abs(a.x - b.x) < EPSILON &&
  Math.abs(a.y - b.y) < EPSILON &&
  Math.abs(a.width - b.width) < EPSILON &&
  Math.abs(a.height - b.height) < EPSILON;

const sameState = (a: DockState, b: DockState) =>
  a.edge === b.edge &&
  a.widths.left === b.widths.left &&
  a.widths.right === b.widths.right &&
  a.floating?.width === b.floating?.width &&
  a.floating?.height === b.floating?.height;

// Null when there is nothing to do, so Lyra's own moves can't snap again in a loop.
function placement(win: Rect, state: DockState, next: Placement): Placement | null {
  return sameFrame(win, next.frame) && sameState(state, next.state) ? null : next;
}

// A drop (or a resize) just ended with the window at `win`.
export function settle(state: DockState, win: Rect, displays: Display[]): Placement | null {
  const snap = snapEdge(win, displays);
  if (snap) {
    // Docked on this edge already: the current width is the one the user resized to.
    const width =
      state.edge === snap.edge ? win.width : (state.widths[snap.edge] ?? DOCK_DEFAULT_WIDTH);
    const frame = dockedFrame(snap.display.workArea, snap.edge, width);
    return placement(win, state, {
      frame,
      state: {
        edge: snap.edge,
        widths: { ...state.widths, [snap.edge]: clampDockWidth(width) },
        floating: state.edge ? state.floating : { width: win.width, height: win.height },
      },
    });
  }
  if (!state.edge) return null;
  const display = displayFor(win, displays);
  if (!display) return null;
  return placement(win, state, {
    frame: undockedFrame(win, state.floating ?? FLOATING_FALLBACK, display.workArea),
    state: { ...state, edge: null },
  });
}

// Launch or show: dock again from the live work area, which may have changed while hidden.
export function restore(state: DockState, win: Rect, displays: Display[]): Placement | null {
  if (!state.edge) return null;
  const display = displayFor(win, displays);
  if (!display) return null;
  const open = openEdges(display, displays);
  const edge = open.includes(state.edge) ? state.edge : (open[0] ?? null);
  if (!edge) {
    return placement(win, state, {
      frame: undockedFrame(win, state.floating ?? FLOATING_FALLBACK, display.workArea),
      state: { ...state, edge: null },
    });
  }
  const frame = dockedFrame(display.workArea, edge, state.widths[edge] ?? DOCK_DEFAULT_WIDTH);
  return placement(win, state, { frame, state: { ...state, edge } });
}

const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

// The saved state from settings.json; anything malformed means floating.
export function parseDockState(value: unknown): DockState {
  if (typeof value !== "object" || value === null) return FLOATING;
  const v = value as Record<string, unknown>;
  const edge = v.edge === "left" || v.edge === "right" ? v.edge : null;
  const w = (typeof v.widths === "object" && v.widths !== null ? v.widths : {}) as Record<
    string,
    unknown
  >;
  const widths: Partial<Record<Edge, number>> = {};
  if (isNumber(w.left)) widths.left = clampDockWidth(w.left);
  if (isNumber(w.right)) widths.right = clampDockWidth(w.right);
  const f = v.floating as Record<string, unknown> | null | undefined;
  const floating =
    f && isNumber(f.width) && isNumber(f.height) ? { width: f.width, height: f.height } : null;
  return { edge, widths, floating };
}
