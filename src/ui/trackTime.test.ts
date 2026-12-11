import { describe, it, expect } from "vitest";
import { formatTime, positionAt } from "./trackTime";

describe("formatTime", () => {
  it("formats minutes and zero-padded seconds", () => {
    expect(formatTime(0)).toBe("0:00");
    expect(formatTime(9_999)).toBe("0:09");
    expect(formatTime(83_000)).toBe("1:23");
    expect(formatTime(600_000)).toBe("10:00");
  });

  it("reads bad values as 0:00", () => {
    expect(formatTime(-5)).toBe("0:00");
    expect(formatTime(NaN)).toBe("0:00");
  });
});

describe("positionAt", () => {
  it("moves with time only while playing", () => {
    expect(positionAt({ positionMs: 1000, timestamp: 100, playing: true }, 600)).toBe(1500);
    expect(positionAt({ positionMs: 1000, timestamp: 100, playing: false }, 600)).toBe(1000);
  });
});
