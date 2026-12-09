import { describe, it, expect } from "vitest";
import { smoothPosition } from "./smoothPosition";

const FRAME = 16;

// Runs frames against a target that advances in real time from targetStart.
function run(shown: number, targetStart: number, frames: number): number[] {
  const out: number[] = [];
  for (let i = 1; i <= frames; i++) {
    shown = smoothPosition(shown, targetStart + i * FRAME, FRAME, true);
    out.push(shown);
  }
  return out;
}

describe("smoothPosition", () => {
  it("advances by elapsed time when on target", () => {
    expect(smoothPosition(1000, 1016, FRAME, true)).toBe(1016);
  });

  it("absorbs a forward correction gradually, never a jump", () => {
    const steps = run(1000, 1200, 120);
    let prev = 1000;
    for (const s of steps) {
      expect(s - prev).toBeGreaterThan(0);
      expect(s - prev).toBeLessThan(FRAME + 20);
      prev = s;
    }
    expect(steps[steps.length - 1] - (1200 + 120 * FRAME)).toBeGreaterThan(-5);
  });

  it("never moves backward for a correction behind it, and converges", () => {
    const steps = run(1300, 1000, 180);
    let prev = 1300;
    for (const s of steps) {
      expect(s).toBeGreaterThanOrEqual(prev);
      prev = s;
    }
    expect(Math.abs(steps[steps.length - 1] - (1000 + 180 * FRAME))).toBeLessThan(5);
  });

  it("jumps to the target on a seek", () => {
    expect(smoothPosition(10_000, 60_000, FRAME, true)).toBe(60_000);
    expect(smoothPosition(60_000, 10_000, FRAME, true)).toBe(10_000);
  });

  it("does not advance while paused", () => {
    expect(smoothPosition(5000, 5000, FRAME, false)).toBe(5000);
  });

  it("lands on the target after a long gap between frames", () => {
    expect(smoothPosition(5000, 5900, 1000, true)).toBe(5900);
  });
});
