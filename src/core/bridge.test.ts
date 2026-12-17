import { describe, it, expect } from "vitest";
import type { LyricLine } from "../lyrics/parseLrc";
import type { SpotifyPlayback } from "./adapters";
import { bridgeMessages, type BridgeMessage } from "./bridge";
import { createLyraCore, DEBOUNCE_MS } from "./core";
import { fakeCache, fakeClock, fakeLrclib, fakeModel, fakePlayer, settle } from "./fakes";

const playback = (track: string, over: Partial<SpotifyPlayback> = {}): SpotifyPlayback => ({
  track,
  artist: "Artist",
  album: "Album",
  duration_ms: 200_000,
  position_ms: 0,
  state: "playing",
  ...over,
});

// Romanized-style lines: unknown words, so they are sent for translation.
const lines: LyricLine[] = [
  { timeMs: 0, text: "haneul bam" },
  { timeMs: 1000, text: "nareul bwa" },
];

// A real core with the bridge attached the way coreHost does it.
function setup() {
  const clock = fakeClock();
  const lrclib = fakeLrclib();
  const model = fakeModel();
  const core = createLyraCore({
    fetchLyrics: lrclib.fetchLyrics,
    cache: fakeCache(),
    callModel: model.callModel,
    clock,
    setSongMenu: () => {},
    control: fakePlayer().control,
  });
  const sent: BridgeMessage[] = [];
  let last = core.getState();
  core.subscribe(() => {
    const next = core.getState();
    sent.push(...bridgeMessages(last, next));
    last = next;
  });
  // What was sent since the last call.
  const take = () => sent.splice(0);
  const types = () => take().map((m) => m.type);
  async function playWithLyrics(track: string) {
    core.playback(playback(track));
    await clock.advance(DEBOUNCE_MS);
    lrclib.answer(track, { status: "synced", lines });
    await settle();
  }
  return { clock, lrclib, model, core, take, types, playWithLyrics };
}

describe("bridgeMessages", () => {
  it("sends nothing before the first playback event, then every part", () => {
    const { core, take } = setup();
    const start = core.getState();
    expect(bridgeMessages(start, start)).toEqual([]);

    core.playback(playback("A", { position_ms: 5, artwork_data: "data:x" }));
    expect(take()).toEqual([
      {
        v: 1,
        type: "track",
        key: "A::Artist::200",
        title: "A",
        artist: "Artist",
        album: "Album",
        durationMs: 200_000,
        artwork: "data:x",
      },
      { v: 1, type: "lyrics", status: "fetching", synced: false, lines: [], expected: [] },
      { v: 1, type: "translation", status: "none", perLine: null },
      { v: 1, type: "tick", positionMs: 5, timestamp: 0, playing: true },
    ]);
  });

  it("sends only the tick for a poll of the same track", async () => {
    const { clock, core, types, playWithLyrics } = setup();
    await playWithLyrics("A");
    types();
    await clock.advance(1000);
    core.playback(playback("A", { position_ms: 1000 }));
    expect(types()).toEqual(["tick"]);
  });

  it("sends only the track when its artwork arrives late", async () => {
    const { clock, core, take } = setup();
    core.playback(playback("A"));
    take();
    await clock.advance(10);
    core.playback(playback("A", { artwork_data: "data:x" }));
    const sent = take().filter((m) => m.type !== "tick");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "track", artwork: "data:x" });
  });

  it("sends the lyrics, then each translation step, without resending the lines", async () => {
    const { clock, lrclib, model, core, take } = setup();
    model.hold();
    core.playback(playback("A"));
    await clock.advance(DEBOUNCE_MS);
    take();
    lrclib.answer("A", { status: "synced", lines });
    await settle();
    const [lyrics, translating, ...rest] = take();
    expect(lyrics).toMatchObject({ type: "lyrics", status: "ready", synced: true, lines });
    expect(translating).toMatchObject({ type: "translation", status: "translating" });
    expect(rest).toEqual([]);

    model.releaseOne();
    await settle();
    const steps = take();
    expect(new Set(steps.map((m) => m.type))).toEqual(new Set(["translation"]));
    expect(steps[steps.length - 1]).toMatchObject({ status: "done", perLine: ["T:1", "T:2"] });
  });

  it("starts a new song with its track, and clears the old lyrics", async () => {
    const { core, take, playWithLyrics } = setup();
    await playWithLyrics("A");
    take();
    core.playback(playback("B"));
    const sent = take();
    expect(sent[0]).toMatchObject({ type: "track", title: "B" });
    expect(sent).toContainEqual({
      v: 1,
      type: "lyrics",
      status: "fetching",
      synced: false,
      lines: [],
      expected: [],
    });
  });

  it("says once that nothing is playing", async () => {
    const { core, take, types, playWithLyrics } = setup();
    await playWithLyrics("A");
    take();
    core.playback(null);
    const sent = take();
    expect(sent[0]).toMatchObject({ type: "track", key: null, title: null, artwork: null });
    expect(sent).toContainEqual({
      v: 1,
      type: "tick",
      positionMs: null,
      timestamp: null,
      playing: false,
    });
    core.playback(null);
    expect(types()).toEqual([]);
  });

  it("keeps the same keys when empty or full, and survives JSON", async () => {
    const { core, take, playWithLyrics } = setup();
    core.playback(null);
    await playWithLyrics("A");
    core.playback(null);
    const keys = new Map<string, string>();
    for (const message of take()) {
      expect(JSON.parse(JSON.stringify(message))).toStrictEqual(message);
      const shape = Object.keys(message).join();
      expect(keys.get(message.type) ?? shape).toBe(shape);
      keys.set(message.type, shape);
    }
    expect([...keys.keys()].sort()).toEqual(["lyrics", "tick", "track", "translation"]);
  });
});
