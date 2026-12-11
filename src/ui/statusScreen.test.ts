import { describe, it, expect } from "vitest";
import type { LyraState, LyricsState, TrackInfo } from "../core/state";
import { statusScreen } from "./statusScreen";

const track: TrackInfo = {
  key: "a::b::200",
  title: "A",
  artist: "B",
  album: "C",
  durationMs: 200_000,
  artwork: null,
};

const playing = (
  lyrics: LyricsState,
  songOverride = false,
): Pick<LyraState, "received" | "track" | "lyrics" | "songOverride"> => ({
  received: true,
  track,
  lyrics,
  songOverride,
});

describe("statusScreen", () => {
  it("is blank before the first playback event", () => {
    expect(statusScreen({ ...playing({ status: "idle" }), received: false })).toBe("blank");
  });

  it("nothing playing when there is no track", () => {
    expect(statusScreen({ ...playing({ status: "idle" }), track: null })).toBe("nothing-playing");
  });

  it("maps each lookup status", () => {
    expect(statusScreen(playing({ status: "idle" }))).toBe("blank");
    expect(statusScreen(playing({ status: "fetching" }))).toBe("fetching");
    expect(statusScreen(playing({ status: "slow" }))).toBe("still-looking");
    expect(statusScreen(playing({ status: "retrying" }))).toBe("still-looking");
    expect(statusScreen(playing({ status: "none" }))).toBe("no-lyrics");
    expect(statusScreen(playing({ status: "failed" }))).toBe("failed");
  });

  it("tells the manual override apart from an LRCLIB instrumental", () => {
    expect(statusScreen(playing({ status: "instrumental" }))).toBe("instrumental");
    expect(statusScreen(playing({ status: "instrumental" }, true))).toBe("instrumental-override");
  });

  it("ready lyrics show the lyric view", () => {
    expect(statusScreen(playing({ status: "ready", synced: true, lines: [], expected: [] }))).toBe(
      "lyrics",
    );
  });
});
