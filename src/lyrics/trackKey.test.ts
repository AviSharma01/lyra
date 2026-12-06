import { describe, it, expect } from "vitest";
import { trackKey } from "./trackKey";

const base = { track: "Unspecial", artist: "Artist" };

describe("trackKey", () => {
  it("gives the same key for durations that round to the same second", () => {
    expect(trackKey({ ...base, duration_ms: 198400 })).toBe(
      trackKey({ ...base, duration_ms: 198499 }),
    );
  });

  it("rounds to the nearest second rather than truncating", () => {
    expect(trackKey({ ...base, duration_ms: 198600 })).toBe(
      trackKey({ ...base, duration_ms: 199000 }),
    );
  });

  it("gives different keys for different durations", () => {
    expect(trackKey({ ...base, duration_ms: 189000 })).not.toBe(
      trackKey({ ...base, duration_ms: 198000 }),
    );
  });

  it("uses title and artist as-is", () => {
    const key = trackKey({
      track: "  Love is Blind ",
      artist: "Foo, Bar!",
      duration_ms: 160000,
    });
    expect(key).toBe("  Love is Blind ::Foo, Bar!::160");
  });
});
