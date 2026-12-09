import { describe, it, expect } from "vitest";
import { plainRejectedBy, rejectedBy, searchReason, type LrclibEntry } from "./classify";

const synced = "[00:01.00]line";

describe("rejectedBy", () => {
  const good: LrclibEntry = { trackName: "Song", syncedLyrics: synced, duration: 200 };

  it("accepts a synced, same-title, same-duration candidate", () => {
    expect(rejectedBy(good, "song", 200)).toBeNull();
  });

  it("rejects a missing trackName as title", () => {
    expect(rejectedBy({ ...good, trackName: undefined }, "song", 200)).toBe("title");
  });

  it("rejects a candidate without synced lyrics", () => {
    expect(rejectedBy({ ...good, syncedLyrics: null, plainLyrics: "x" }, "song", 200)).toBe(
      "no_synced",
    );
  });

  it("checks synced before duration", () => {
    expect(rejectedBy({ ...good, syncedLyrics: null, duration: 999 }, "song", 200)).toBe(
      "no_synced",
    );
  });

  it("accepts a 2s duration gap and rejects 3s", () => {
    expect(rejectedBy({ ...good, duration: 202 }, "song", 200)).toBeNull();
    expect(rejectedBy({ ...good, duration: 197 }, "song", 200)).toBe("duration");
  });

  it("treats a missing duration as 0", () => {
    expect(rejectedBy({ ...good, duration: undefined }, "song", 200)).toBe("duration");
    expect(rejectedBy({ ...good, duration: undefined }, "song", 2)).toBeNull();
  });

  it("checks duration before title", () => {
    expect(rejectedBy({ ...good, trackName: "Other", duration: 999 }, "song", 200)).toBe(
      "duration",
    );
  });

  it("rejects a title mismatch", () => {
    expect(rejectedBy({ ...good, trackName: "Other" }, "song", 200)).toBe("title");
  });

  it("compares normalized titles", () => {
    expect(rejectedBy({ ...good, trackName: "Song (feat. X)" }, "song", 200)).toBeNull();
  });
});

describe("plainRejectedBy", () => {
  const good: LrclibEntry = { trackName: "Song", plainLyrics: "line", duration: 200 };

  it("accepts a plain-only, same-title, same-duration candidate", () => {
    expect(plainRejectedBy({ ...good, syncedLyrics: null }, "song", 200)).toBeNull();
  });

  it("rejects a candidate without plain lyrics", () => {
    expect(plainRejectedBy({ ...good, plainLyrics: null }, "song", 200)).toBe("no_plain");
  });

  it("rejects plain text that parses to no lines", () => {
    for (const plainLyrics of ["[Instrumental]", "[Intro]\n\n[Outro]", "  \n "]) {
      expect(plainRejectedBy({ ...good, plainLyrics }, "song", 200)).toBe("no_plain");
    }
  });

  it("rejects a missing trackName as title", () => {
    expect(plainRejectedBy({ ...good, trackName: undefined }, "song", 200)).toBe("title");
  });

  it("uses the gate's 2s duration boundary", () => {
    expect(plainRejectedBy({ ...good, duration: 202 }, "song", 200)).toBeNull();
    expect(plainRejectedBy({ ...good, duration: 197 }, "song", 200)).toBe("duration");
  });

  it("rejects a title mismatch and compares normalized titles", () => {
    expect(plainRejectedBy({ ...good, trackName: "Other" }, "song", 200)).toBe("title");
    expect(plainRejectedBy({ ...good, trackName: "Song (feat. X)" }, "song", 200)).toBeNull();
  });
});

describe("searchReason", () => {
  it("is search_empty with no results", () => {
    expect(searchReason([])).toBe("search_empty");
  });

  it("is gate_rejected when every candidate is rejected", () => {
    expect(searchReason(["title", "duration", "no_synced"])).toBe("gate_rejected");
  });

  it("is search_matched when any candidate passes", () => {
    expect(searchReason(["title", null])).toBe("search_matched");
  });
});
