import { describe, it, expect } from "vitest";
import {
  DOCK_DEFAULT_WIDTH,
  FLOATING,
  SNAP_ZONE,
  clampDockWidth,
  displayFor,
  dockedFrame,
  openEdges,
  parseDockState,
  restore,
  settle,
  snapEdge,
  toLogical,
  type Display,
  type DockState,
  type Rect,
} from "./snap";

const rect = (x: number, y: number, width: number, height: number): Rect => ({
  x,
  y,
  width,
  height,
});

// A 1512 × 982 laptop with a 33 pt menu bar and a hidden Dock.
const laptop: Display = { frame: rect(0, 0, 1512, 982), workArea: rect(0, 33, 1512, 949) };
// A taller external display to its right, sharing the laptop's right edge.
const external: Display = {
  frame: rect(1512, -200, 2560, 1440),
  workArea: rect(1512, -175, 2560, 1415),
};
const dockedLeft: DockState = {
  edge: "left",
  widths: { left: 320 },
  floating: { width: 340, height: 500 },
};

describe("toLogical", () => {
  it("brings a 2× laptop and a 1× external into one space, so their shared edge lines up", () => {
    const laptopFrame = toLogical(rect(0, 0, 3024, 1964), 2);
    const externalFrame = toLogical(rect(1512, -200, 2560, 1440), 1);
    expect(laptopFrame).toEqual(laptop.frame);
    const displays = [
      { frame: laptopFrame, workArea: laptopFrame },
      { frame: externalFrame, workArea: externalFrame },
    ];
    expect(openEdges(displays[0], displays)).toEqual(["left"]);
  });
});

describe("openEdges", () => {
  it("keeps both edges of a lone display", () => {
    expect(openEdges(laptop, [laptop])).toEqual(["left", "right"]);
  });

  it("closes the edge two side-by-side displays share, even at different heights", () => {
    expect(openEdges(laptop, [laptop, external])).toEqual(["left"]);
    expect(openEdges(external, [laptop, external])).toEqual(["right"]);
  });

  it("keeps left and right open on stacked displays", () => {
    const above: Display = {
      frame: rect(0, -1440, 2560, 1440),
      workArea: rect(0, -1415, 2560, 1415),
    };
    expect(openEdges(laptop, [laptop, above])).toEqual(["left", "right"]);
    expect(openEdges(above, [laptop, above])).toEqual(["left", "right"]);
  });

  it("leaves the middle of three displays no edge", () => {
    const leftOne: Display = {
      frame: rect(-1920, 0, 1920, 1080),
      workArea: rect(-1920, 25, 1920, 1055),
    };
    expect(openEdges(laptop, [leftOne, laptop, external])).toEqual([]);
  });

  it("ignores a display that only touches at a corner", () => {
    const corner: Display = {
      frame: rect(1512, 982, 1920, 1080),
      workArea: rect(1512, 1007, 1920, 1055),
    };
    expect(openEdges(laptop, [laptop, corner])).toEqual(["left", "right"]);
  });
});

describe("displayFor", () => {
  it("picks the display holding most of the window", () => {
    expect(displayFor(rect(1400, 100, 300, 500), [laptop, external])).toBe(external);
    expect(displayFor(rect(1300, 100, 300, 500), [laptop, external])).toBe(laptop);
  });

  it("sends a window on no display to the nearest one, and none to null", () => {
    expect(displayFor(rect(-3000, 100, 300, 500), [laptop, external])).toBe(laptop);
    expect(displayFor(rect(0, 0, 300, 500), [])).toBeNull();
  });
});

describe("snapEdge", () => {
  it("snaps within the zone, at its boundary, and past the edge", () => {
    expect(snapEdge(rect(SNAP_ZONE, 200, 340, 500), [laptop])?.edge).toBe("left");
    expect(snapEdge(rect(SNAP_ZONE + 1, 200, 340, 500), [laptop])).toBeNull();
    expect(snapEdge(rect(-150, 200, 340, 500), [laptop])?.edge).toBe("left");
    expect(snapEdge(rect(1512 - 340 - SNAP_ZONE, 200, 340, 500), [laptop])?.edge).toBe("right");
    expect(snapEdge(rect(600, 200, 340, 500), [laptop])).toBeNull();
  });

  it("measures from the work area, past a Dock on the left", () => {
    const dockLeft: Display = { ...laptop, workArea: rect(70, 33, 1442, 949) };
    expect(snapEdge(rect(70 + SNAP_ZONE, 200, 340, 500), [dockLeft])?.edge).toBe("left");
    expect(snapEdge(rect(70 + SNAP_ZONE + 1, 200, 340, 500), [dockLeft])).toBeNull();
  });

  it("never snaps to a shared edge, but does to the far edge of the other display", () => {
    expect(snapEdge(rect(1512 - 340, 200, 340, 500), [laptop, external])).toBeNull();
    expect(snapEdge(rect(1512 - 200, 200, 340, 500), [laptop, external])).toBeNull();
    const far = snapEdge(rect(4072 - 340, 200, 340, 500), [laptop, external]);
    expect(far?.edge).toBe("right");
    expect(far?.display).toBe(external);
  });
});

describe("dock width and frame", () => {
  it("clamps the width to 220–420", () => {
    expect(clampDockWidth(100)).toBe(220);
    expect(clampDockWidth(999)).toBe(420);
    expect(clampDockWidth(300.4)).toBe(300);
  });

  it("is flush, below the menu bar, the work area's full height", () => {
    expect(dockedFrame(laptop.workArea, "left", 320)).toEqual(rect(0, 33, 320, 949));
    expect(dockedFrame(laptop.workArea, "right", 320)).toEqual(rect(1192, 33, 320, 949));
  });

  it("stops above a bottom Dock and beside a left Dock", () => {
    expect(dockedFrame(rect(0, 33, 1512, 880), "left", 320)).toEqual(rect(0, 33, 320, 880));
    expect(dockedFrame(rect(70, 33, 1442, 949), "left", 320)).toEqual(rect(70, 33, 320, 949));
  });

  it("is never wider than a narrow work area", () => {
    expect(dockedFrame(rect(0, 25, 200, 600), "right", 320)).toEqual(rect(0, 25, 200, 600));
  });
});

describe("settle", () => {
  it("docks a floating panel dropped in a zone, remembering its floating size", () => {
    expect(settle(FLOATING, rect(10, 200, 340, 500), [laptop])).toEqual({
      frame: rect(0, 33, DOCK_DEFAULT_WIDTH, 949),
      state: {
        edge: "left",
        widths: { left: DOCK_DEFAULT_WIDTH },
        floating: { width: 340, height: 500 },
      },
    });
  });

  it("docks at the width remembered for that edge", () => {
    const state: DockState = { ...FLOATING, widths: { right: 400 } };
    expect(settle(state, rect(1150, 200, 340, 500), [laptop])?.frame).toEqual(
      rect(1112, 33, 400, 949),
    );
  });

  it("keeps the width resized from the inner edge and remembers it", () => {
    const result = settle(dockedLeft, rect(0, 33, 380, 949), [laptop]);
    expect(result?.frame).toEqual(rect(0, 33, 380, 949));
    expect(result?.state.widths).toEqual({ left: 380 });
  });

  it("re-docks a column dragged a short way", () => {
    expect(settle(dockedLeft, rect(15, 300, 320, 949), [laptop])).toEqual({
      frame: rect(0, 33, 320, 949),
      state: dockedLeft,
    });
  });

  it("moves to the other edge at that edge's width, keeping the floating size", () => {
    const state: DockState = { ...dockedLeft, widths: { left: 320, right: 260 } };
    expect(settle(state, rect(1200, 33, 320, 949), [laptop])).toEqual({
      frame: rect(1252, 33, 260, 949),
      state: { edge: "right", widths: { left: 320, right: 260 }, floating: dockedLeft.floating },
    });
  });

  it("moves to another display's open edge", () => {
    const result = settle(dockedLeft, rect(4072 - 320, 100, 320, 949), [laptop, external]);
    expect(result?.frame).toEqual(rect(4072 - DOCK_DEFAULT_WIDTH, -175, DOCK_DEFAULT_WIDTH, 1415));
  });

  it("floats again at the old size under the grab point when dropped outside every zone", () => {
    expect(settle(dockedLeft, rect(500, 100, 320, 949), [laptop])).toEqual({
      frame: rect(490, 100, 340, 500),
      state: { ...dockedLeft, edge: null },
    });
  });

  it("never undocks into a zone", () => {
    for (const x of [SNAP_ZONE + 1, 700, 1512 - 420 - SNAP_ZONE - 1]) {
      const result = settle({ ...dockedLeft, widths: { left: 420 } }, rect(x, 33, 420, 949), [
        laptop,
      ]);
      expect(result?.state.edge).toBeNull();
      expect(snapEdge(result!.frame, [laptop])).toBeNull();
    }
  });

  it("does nothing when already in place, or floating outside a zone", () => {
    expect(settle(dockedLeft, rect(0, 33, 320, 949), [laptop])).toBeNull();
    expect(settle(dockedLeft, rect(0.4, 33, 320, 949), [laptop])).toBeNull();
    expect(settle(FLOATING, rect(600, 200, 340, 500), [laptop])).toBeNull();
  });
});

describe("restore", () => {
  it("does nothing for a floating panel", () => {
    expect(restore(FLOATING, rect(600, 200, 340, 500), [laptop])).toBeNull();
  });

  it("docks again at full height after the launch clamp", () => {
    expect(restore(dockedLeft, rect(0, 33, 320, 560), [laptop])?.frame).toEqual(
      rect(0, 33, 320, 949),
    );
    const right: DockState = { edge: "right", widths: { right: 220 }, floating: null };
    expect(restore(right, rect(1292, 33, 280, 560), [laptop])?.frame).toEqual(
      rect(1292, 33, 220, 949),
    );
  });

  it("uses the other edge when a new display closed the saved one", () => {
    const leftOne: Display = {
      frame: rect(-1920, 0, 1920, 1080),
      workArea: rect(-1920, 25, 1920, 1055),
    };
    const result = restore(dockedLeft, rect(0, 33, 320, 949), [leftOne, laptop]);
    expect(result?.state.edge).toBe("right");
    expect(result?.frame).toEqual(rect(1512 - DOCK_DEFAULT_WIDTH, 33, DOCK_DEFAULT_WIDTH, 949));
  });

  it("floats when the display has no open edge", () => {
    const leftOne: Display = {
      frame: rect(-1920, 0, 1920, 1080),
      workArea: rect(-1920, 25, 1920, 1055),
    };
    const result = restore(dockedLeft, rect(0, 33, 320, 949), [leftOne, laptop, external]);
    expect(result).toEqual({ frame: rect(0, 33, 340, 500), state: { ...dockedLeft, edge: null } });
  });

  it("docks on the nearest display when the saved one is gone", () => {
    expect(restore(dockedLeft, rect(3000, 100, 320, 560), [laptop])?.frame).toEqual(
      rect(0, 33, 320, 949),
    );
  });

  it("does nothing when already in place", () => {
    expect(restore(dockedLeft, rect(0, 33, 320, 949), [laptop])).toBeNull();
  });
});

describe("parseDockState", () => {
  it("reads a saved state, clamping widths", () => {
    expect(
      parseDockState({
        edge: "right",
        widths: { left: 100, right: 300 },
        floating: { width: 340, height: 500 },
      }),
    ).toEqual({
      edge: "right",
      widths: { left: 220, right: 300 },
      floating: { width: 340, height: 500 },
    });
  });

  it("treats anything malformed as floating", () => {
    expect(parseDockState(undefined)).toEqual(FLOATING);
    expect(parseDockState("left")).toEqual(FLOATING);
    expect(
      parseDockState({ edge: "top", widths: { left: "wide" }, floating: { width: 1 } }),
    ).toEqual(FLOATING);
  });
});
