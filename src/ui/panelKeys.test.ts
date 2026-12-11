import { describe, it, expect } from "vitest";
import { panelKey, SEEK_STEP_MS, type KeyInput } from "./panelKeys";

const key = (k: string, over: Partial<KeyInput> = {}): KeyInput => ({
  key: k,
  shiftKey: false,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  repeat: false,
  ...over,
});

describe("panelKey", () => {
  it("maps Space, the arrows and Esc", () => {
    expect(panelKey(key(" "))).toEqual({ do: "playPause" });
    expect(panelKey(key("ArrowLeft"))).toEqual({ do: "previous" });
    expect(panelKey(key("ArrowRight"))).toEqual({ do: "next" });
    expect(panelKey(key("Escape"))).toEqual({ do: "closePanel" });
  });

  it("shift + arrows seek 5 s either way", () => {
    expect(panelKey(key("ArrowLeft", { shiftKey: true }))).toEqual({
      do: "seekBy",
      deltaMs: -SEEK_STEP_MS,
    });
    expect(panelKey(key("ArrowRight", { shiftKey: true }))).toEqual({
      do: "seekBy",
      deltaMs: SEEK_STEP_MS,
    });
  });

  it("held keys repeat only for seeking", () => {
    for (const k of [" ", "ArrowLeft", "ArrowRight", "Escape"]) {
      expect(panelKey(key(k, { repeat: true }))).toBeNull();
    }
    expect(panelKey(key("ArrowRight", { shiftKey: true, repeat: true }))).toEqual({
      do: "seekBy",
      deltaMs: SEEK_STEP_MS,
    });
  });

  it("leaves ⌘, ⌃ and ⌥ combos and other keys alone", () => {
    for (const mod of ["metaKey", "ctrlKey", "altKey"] as const) {
      expect(panelKey(key("ArrowLeft", { [mod]: true }))).toBeNull();
      expect(panelKey(key(" ", { [mod]: true }))).toBeNull();
    }
    expect(panelKey(key("a"))).toBeNull();
    expect(panelKey(key("Enter"))).toBeNull();
  });
});
