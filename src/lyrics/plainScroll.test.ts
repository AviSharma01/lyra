import { describe, it, expect } from "vitest";
import { NO_SCROLL, applyScroll, displayProgress, resumeAuto } from "./plainScroll";

const K = "Song::Artist::200";

describe("plain scroll offset", () => {
  it("follows auto progress when untouched", () => {
    expect(displayProgress(NO_SCROLL, K, 0.3)).toBe(0.3);
  });

  it("holds the scrolled position while scrolling, whatever auto does", () => {
    const s = applyScroll(NO_SCROLL, K, 0.3, 0.1);
    expect(displayProgress(s, K, 0.3)).toBeCloseTo(0.4);
    expect(displayProgress(s, K, 0.35)).toBeCloseTo(0.4);
  });

  it("resumes from the held position without a jump, then moves at normal pace", () => {
    const held = applyScroll(NO_SCROLL, K, 0.3, 0.1);
    const resumed = resumeAuto(held, 0.32);
    expect(displayProgress(resumed, K, 0.32)).toBeCloseTo(0.4);
    expect(displayProgress(resumed, K, 0.42)).toBeCloseTo(0.5);
  });

  it("accumulates repeated scrolls in both directions", () => {
    let s = applyScroll(NO_SCROLL, K, 0.3, 0.1);
    s = applyScroll(s, K, 0.3, 0.05);
    s = applyScroll(s, K, 0.3, -0.2);
    expect(displayProgress(resumeAuto(s, 0.3), K, 0.3)).toBeCloseTo(0.25);
  });

  it("clamps at the start; scrolling back past it restarts from the top at normal pace", () => {
    const s = resumeAuto(applyScroll(NO_SCROLL, K, 0.3, -0.9), 0.3);
    expect(displayProgress(s, K, 0.3)).toBe(0);
    expect(displayProgress(s, K, 0.4)).toBeCloseTo(0.1);
  });

  it("clamps at the end", () => {
    const s = resumeAuto(applyScroll(NO_SCROLL, K, 0.8, 0.9), 0.8);
    expect(displayProgress(s, K, 0.8)).toBe(1);
    expect(displayProgress(s, K, 0.9)).toBe(1);
  });

  it("never catches up: a backward offset keeps the list behind auto", () => {
    const s = resumeAuto(applyScroll(NO_SCROLL, K, 0.5, -0.2), 0.5);
    expect(displayProgress(s, K, 0.9)).toBeCloseTo(0.7);
    expect(displayProgress(s, K, 1)).toBeCloseTo(0.8);
  });

  it("resets on a new track", () => {
    const s = resumeAuto(applyScroll(NO_SCROLL, K, 0.3, 0.2), 0.3);
    expect(displayProgress(s, "Other::Artist::180", 0.1)).toBe(0.1);
    // A scroll on the new track starts from no offset, not the old one.
    const next = resumeAuto(applyScroll(s, "Other::Artist::180", 0.1, 0.05), 0.1);
    expect(displayProgress(next, "Other::Artist::180", 0.1)).toBeCloseTo(0.15);
  });

  it("resume with nothing held is a no-op", () => {
    expect(resumeAuto(NO_SCROLL, 0.5)).toBe(NO_SCROLL);
  });
});
