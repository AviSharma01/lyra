import { describe, it, expect } from "vitest";
import {
  isUntranslated,
  lyricsOnlyEntry,
  noLyricsEntry,
  translatedEntry,
} from "../lyrics/cacheEntry";
import { buildCacheKey } from "../lyrics/normalize";
import type { LyricLine } from "../lyrics/parseLrc";
import type { SpotifyPlayback } from "./adapters";
import { CONTROL_HOLD_MS, createLyraCore, DEBOUNCE_MS, SLOW_MS } from "./core";
import { fakeCache, fakeClock, fakeLrclib, fakeModel, fakePlayer, settle } from "./fakes";
import type { LyraState, SongMenu } from "./state";

const playback = (track: string, over: Partial<SpotifyPlayback> = {}): SpotifyPlayback => ({
  track,
  artist: "Artist",
  album: "Album",
  duration_ms: 200_000,
  position_ms: 0,
  state: "playing",
  ...over,
});

const lines = (...texts: string[]): LyricLine[] => texts.map((text, i) => ({ timeMs: i, text }));
// Invented romanized-style lines: every word is unknown, so each one is translated.
const romanized = (n: number, tag = "") =>
  lines(...Array.from({ length: n }, (_, i) => `haneul${tag}${i + 1}eun bam`));
const synced = (l: LyricLine[]) => ({ status: "synced" as const, lines: l });
const ckey = (track: string) => buildCacheKey(track, "Artist");

function setup() {
  const clock = fakeClock();
  const lrclib = fakeLrclib();
  const cache = fakeCache();
  const model = fakeModel();
  const player = fakePlayer();
  const menus: SongMenu[] = [];
  const core = createLyraCore({
    fetchLyrics: lrclib.fetchLyrics,
    cache,
    callModel: model.callModel,
    clock,
    setSongMenu: (m) => menus.push(m),
    control: player.control,
  });
  // Plays the track and waits out the debounce, so its lookup has started.
  async function play(track: string, over: Partial<SpotifyPlayback> = {}) {
    core.playback(playback(track, over));
    await clock.advance(DEBOUNCE_MS);
  }
  const state = () => core.getState();
  const lastMenu = () => menus[menus.length - 1];
  return { clock, lrclib, cache, model, player, menus, core, play, state, lastMenu };
}

function expectJsonSafe(s: LyraState): void {
  expect(JSON.parse(JSON.stringify(s))).toStrictEqual(s);
}

describe("core: playback intake", () => {
  it("starts idle, then shows the track as fetching until its lookup answers", async () => {
    const { core, lrclib, state, play } = setup();
    expect(state()).toMatchObject({ received: false, track: null, lyrics: { status: "idle" } });

    await play("A");
    expect(state().track).toMatchObject({ title: "A", artist: "Artist", artwork: null });
    expect(state().lyrics.status).toBe("fetching");
    expect(state().tick).toEqual({ positionMs: 0, timestamp: 0, playing: true });

    lrclib.answer("A", synced(lines("hello")));
    await settle();
    expect(state().lyrics).toEqual({
      status: "ready",
      synced: true,
      lines: lines("hello"),
      expected: [false],
    });

    core.playback(null);
    expect(state()).toMatchObject({ received: true, track: null, lyrics: { status: "idle" } });
  });

  it("two same-key events under 400 ms apart don't leave fetching stuck", async () => {
    const { core, clock, lrclib, state } = setup();
    core.playback(playback("A"));
    await clock.advance(200);
    core.playback(playback("A", { position_ms: 200 }));
    await clock.advance(200);
    expect(lrclib.callsFor("A")).toBe(1);
    lrclib.answer("A", synced(lines("hello")));
    await settle();
    expect(state().lyrics.status).toBe("ready");
  });

  it("a skip within 400 ms never looks the skipped track up", async () => {
    const { core, clock, lrclib } = setup();
    core.playback(playback("A"));
    await clock.advance(100);
    core.playback(playback("B"));
    await clock.advance(DEBOUNCE_MS);
    expect(lrclib.callsFor("A")).toBe(0);
    expect(lrclib.callsFor("B")).toBe(1);
  });
});

describe("core: slow and failing lookups", () => {
  it("a track change mid-lookup caches the old result but shows only the new one", async () => {
    const { lrclib, cache, model, state, play } = setup();
    await play("A");
    await play("B");
    lrclib.answer("A", synced(romanized(2, "a")));
    await settle();
    expect(state().lyrics.status).toBe("fetching");
    expect(state().track?.title).toBe("B");
    const a = cache.entries.get(ckey("A"));
    expect(a && isUntranslated(a)).toBe(true);
    expect(model.prompts).toHaveLength(0);

    lrclib.answer("B", synced(romanized(2, "b")));
    await settle();
    expect(state().lyrics).toMatchObject({ status: "ready", lines: romanized(2, "b") });
    expect(state().translation).toEqual({ status: "done", perLine: ["T:1", "T:2"] });
    expect(model.prompts).toHaveLength(1);
    expect(model.prompts[0].user).toContain("haneulb1eun");
  });

  it("reads slow after 10 s, lands a 60 s answer from one request, and stays ready", async () => {
    const { clock, lrclib, state, play } = setup();
    await play("A");
    await clock.advance(SLOW_MS - 1);
    expect(state().lyrics.status).toBe("fetching");
    await clock.advance(1);
    expect(state().lyrics.status).toBe("slow");

    await clock.advance(50_000);
    lrclib.answer("A", synced(lines("hello")));
    await settle();
    expect(state().lyrics.status).toBe("ready");
    expect(lrclib.callsFor("A")).toBe(1);
    await clock.advance(60_000);
    expect(state().lyrics.status).toBe("ready");
  });

  it("an answer before 10 s cancels the slow status", async () => {
    const { clock, lrclib, state, play } = setup();
    await play("A");
    await clock.advance(5_000);
    lrclib.answer("A", synced(lines("hello")));
    await clock.advance(SLOW_MS);
    expect(state().lyrics.status).toBe("ready");
  });

  it("a track change before 10 s doesn't mark the new track slow early", async () => {
    const { clock, state, play } = setup();
    await play("A");
    await clock.advance(5_000);
    await play("B");
    await clock.advance(SLOW_MS - 5_000);
    expect(state().lyrics.status).toBe("fetching");
    await clock.advance(5_000);
    expect(state().lyrics.status).toBe("slow");
  });

  it("a 429 reads retrying and retries after 2 s", async () => {
    const { clock, lrclib, state, play } = setup();
    await play("A");
    lrclib.answer("A", { status: "failed", retryable: true });
    await settle();
    expect(state().lyrics.status).toBe("retrying");
    await clock.advance(2_000);
    expect(lrclib.callsFor("A")).toBe(2);
    lrclib.answer("A", synced(lines("hello")));
    await settle();
    expect(state().lyrics.status).toBe("ready");
  });

  it("a final failure reads failed; none reads none", async () => {
    const { lrclib, state, play } = setup();
    await play("A");
    lrclib.answer("A", { status: "failed", retryable: false });
    await settle();
    expect(state().lyrics.status).toBe("failed");
    await play("B");
    lrclib.answer("B", { status: "none" });
    await settle();
    expect(state().lyrics.status).toBe("none");
  });

  it("past 3 skipped lookups the oldest is cancelled; the current one always starts", async () => {
    const { lrclib, play } = setup();
    for (const track of ["A", "B", "C", "D", "E"]) await play(track);
    expect(lrclib.callsFor("E")).toBe(1);
    expect(lrclib.cancelledFor("A")).toBe(1);
    expect(lrclib.calls.filter((c) => c.open)).toHaveLength(4);
  });
});

describe("core: translation", () => {
  it("an all-English song sends nothing to the model", async () => {
    const { lrclib, model, state, play } = setup();
    await play("A");
    lrclib.answer("A", synced(lines("I wanna stay with you tonight", "oh oh oh")));
    await settle();
    expect(model.prompts).toHaveLength(0);
    expect(state().translation).toEqual({ status: "done", perLine: [null, null] });
  });

  it("streams chunk by chunk, then caches the whole translation", async () => {
    const { lrclib, cache, model, state, play } = setup();
    model.hold();
    await play("A");
    lrclib.answer("A", synced(romanized(20)));
    await settle();
    expect(state().translation).toEqual({ status: "translating", perLine: null });

    model.releaseOne();
    await settle();
    const partial = state().translation;
    expect(partial.status).toBe("translating");
    expect(partial.perLine?.filter((t) => t !== null).length).toBeGreaterThan(0);
    expect(partial.perLine?.some((t) => t === null)).toBe(true);

    model.releaseOne();
    await settle();
    expect(state().translation.status).toBe("done");
    expect(state().translation.perLine?.every((t) => t !== null)).toBe(true);
    const entry = cache.entries.get(ckey("A"));
    expect(entry && isUntranslated(entry)).toBe(false);
    expect(entry?.perLine).toEqual(state().translation.perLine);
  });

  it("a track change aborts the translation and keeps the old song untranslated", async () => {
    const { lrclib, cache, model, play } = setup();
    model.hold();
    await play("A");
    lrclib.answer("A", synced(romanized(2)));
    await settle();
    await play("B");
    expect(model.aborts).toBe(1);
    const a = cache.entries.get(ckey("A"));
    expect(a && isUntranslated(a)).toBe(true);
  });

  it("Ollama down leaves the lyrics untranslated and cached for the next play", async () => {
    const { lrclib, cache, model, state, play } = setup();
    model.down = true;
    await play("A");
    lrclib.answer("A", synced(romanized(2)));
    await settle();
    expect(state().lyrics.status).toBe("ready");
    expect(state().translation).toEqual({ status: "failed", perLine: null });
    const a = cache.entries.get(ckey("A"));
    expect(a && isUntranslated(a)).toBe(true);
  });
});

describe("core: cached songs", () => {
  it("shows a translated entry at once, with no lookup and no model call", async () => {
    const { cache, lrclib, model, state, play } = setup();
    await cache.set(ckey("A"), translatedEntry(romanized(2), ["T:1", "T:2"], true));
    await play("A");
    expect(state().lyrics).toEqual({
      status: "ready",
      synced: false,
      lines: romanized(2),
      expected: [true, true],
    });
    expect(state().translation).toEqual({ status: "done", perLine: ["T:1", "T:2"] });
    expect(lrclib.calls).toHaveLength(0);
    expect(model.prompts).toHaveLength(0);
  });

  it("translates an untranslated entry on a later play and saves it translated", async () => {
    const { cache, lrclib, model, state, play } = setup();
    await cache.set(ckey("A"), lyricsOnlyEntry(romanized(2), false));
    await play("A");
    expect(lrclib.calls).toHaveLength(0);
    expect(model.prompts).toHaveLength(1);
    expect(state().translation).toEqual({ status: "done", perLine: ["T:1", "T:2"] });
    const entry = cache.entries.get(ckey("A"));
    expect(entry && isUntranslated(entry)).toBe(false);
    expect(entry?.perLine).toEqual(["T:1", "T:2"]);
  });

  it("a finished all-English entry is never sent to the model again", async () => {
    const { cache, model, state, play } = setup();
    const english = lines("I wanna stay with you tonight", "oh oh oh");
    await cache.set(ckey("A"), translatedEntry(english, [null, null], false));
    await play("A");
    expect(model.prompts).toHaveLength(0);
    expect(state().translation).toEqual({ status: "done", perLine: [null, null] });
  });

  it("quietly upgrades an old translation; a failed upgrade isn't retried this session", async () => {
    const { cache, core, model, state, play } = setup();
    await cache.set(ckey("A"), { lines: romanized(2), perLine: ["old 1", "old 2"], version: 1 });
    await play("A");
    expect(state().translation.perLine).toEqual(["T:1", "T:2"]);
    expect(cache.entries.get(ckey("A"))?.perLine).toEqual(["T:1", "T:2"]);

    await cache.set(ckey("B"), { lines: romanized(2), perLine: ["old 1", "old 2"], version: 1 });
    model.down = true;
    await play("B");
    expect(state().translation.perLine).toEqual(["old 1", "old 2"]);
    const calls = model.prompts.length;
    core.playback(null);
    await play("B");
    expect(model.prompts).toHaveLength(calls);
  });
});

describe("core: tray commands", () => {
  it("the no-lyrics override switches state, cache and menu, and back", async () => {
    const { cache, core, lrclib, state, play, lastMenu } = setup();
    await cache.set(ckey("A"), translatedEntry(romanized(2), ["T:1", "T:2"], false));
    await play("A");
    expect(lastMenu()).toEqual({
      overridden: false,
      toggleEnabled: true,
      retranslateEnabled: true,
    });

    await core.toggleSongLyrics();
    expect(state()).toMatchObject({ lyrics: { status: "instrumental" }, songOverride: true });
    expect(cache.entries.get(ckey("A"))).toEqual(noLyricsEntry());
    expect(lastMenu()).toEqual({
      overridden: true,
      toggleEnabled: true,
      retranslateEnabled: false,
    });

    const shown = core.toggleSongLyrics();
    await settle();
    expect(cache.entries.has(ckey("A"))).toBe(false);
    expect(lrclib.callsFor("A")).toBe(1);
    lrclib.answer("A", synced(romanized(2)));
    await shown;
    expect(state()).toMatchObject({ lyrics: { status: "ready" }, songOverride: false });
    expect(lastMenu()).toEqual({
      overridden: false,
      toggleEnabled: true,
      retranslateEnabled: true,
    });
  });

  it("a cached override shows instrumental with the override on", async () => {
    const { cache, state, play, lastMenu } = setup();
    await cache.set(ckey("A"), noLyricsEntry());
    await play("A");
    expect(state()).toMatchObject({ lyrics: { status: "instrumental" }, songOverride: true });
    expect(lastMenu().overridden).toBe(true);
  });

  it("the override during a lookup isn't overwritten by its answer", async () => {
    const { cache, core, lrclib, state, play } = setup();
    await play("A");
    await core.toggleSongLyrics();
    lrclib.answer("A", synced(romanized(2)));
    await settle();
    expect(state().lyrics.status).toBe("instrumental");
    expect(cache.entries.get(ckey("A"))?.instrumental).toBe(true);
  });

  it("re-translate keeps the old translation until the new one is done, then saves it", async () => {
    const { cache, core, model, state, play, lastMenu } = setup();
    await cache.set(ckey("A"), translatedEntry(romanized(2), ["T:1", "T:2"], false));
    await play("A");
    model.hold();
    model.answer = (id) => `U:${id}`;

    const done = core.retranslateSong();
    await settle();
    expect(state()).toMatchObject({
      retranslating: true,
      translation: { perLine: ["T:1", "T:2"] },
    });
    expect(lastMenu().retranslateEnabled).toBe(false);

    model.releaseOne();
    await done;
    expect(state()).toMatchObject({
      retranslating: false,
      translation: { status: "done", perLine: ["U:1", "U:2"] },
    });
    expect(lastMenu().retranslateEnabled).toBe(true);
    expect(cache.entries.get(ckey("A"))?.perLine).toEqual(["U:1", "U:2"]);
  });

  it("menu: nothing playing disables both items; changes are sent only once", async () => {
    const { core, menus, play } = setup();
    expect(menus).toEqual([{ overridden: false, toggleEnabled: false, retranslateEnabled: false }]);
    await play("A");
    core.playback(playback("A", { position_ms: 1000 }));
    expect(menus).toEqual([
      { overridden: false, toggleEnabled: false, retranslateEnabled: false },
      { overridden: false, toggleEnabled: true, retranslateEnabled: false },
    ]);
  });
});

describe("core: try again", () => {
  it("looks the song up again after none, and translates the new answer", async () => {
    const { core, lrclib, state, play } = setup();
    await play("A");
    lrclib.answer("A", { status: "none" });
    await settle();
    expect(state().lyrics.status).toBe("none");

    const done = core.retryLookup();
    expect(state().lyrics.status).toBe("fetching");
    await settle();
    expect(lrclib.callsFor("A")).toBe(2);
    lrclib.answer("A", synced(romanized(2)));
    await done;
    expect(state().lyrics).toMatchObject({ status: "ready", lines: romanized(2) });
    expect(state().translation).toEqual({ status: "done", perLine: ["T:1", "T:2"] });
  });

  it("also retries after a final failure", async () => {
    const { core, lrclib, state, play } = setup();
    await play("A");
    lrclib.answer("A", { status: "failed", retryable: false });
    await settle();
    void core.retryLookup();
    await settle();
    expect(lrclib.callsFor("A")).toBe(2);
    expect(state().lyrics.status).toBe("fetching");
  });

  it("does nothing while lyrics are showing or still loading", async () => {
    const { core, lrclib, state, play } = setup();
    await play("A");
    await core.retryLookup();
    expect(lrclib.callsFor("A")).toBe(1);
    lrclib.answer("A", synced(lines("hello")));
    await settle();
    await core.retryLookup();
    expect(lrclib.callsFor("A")).toBe(1);
    expect(state().lyrics.status).toBe("ready");
  });

  it("a track change during the retry wins", async () => {
    const { core, lrclib, state, play } = setup();
    await play("A");
    lrclib.answer("A", { status: "none" });
    await settle();
    void core.retryLookup();
    await settle();
    await play("B");
    lrclib.answer("A", synced(lines("old")));
    await settle();
    expect(state().track?.title).toBe("B");
    expect(state().lyrics.status).toBe("fetching");
  });
});

describe("core: playback controls", () => {
  it("play/pause pauses at once; a poll during the command is ignored, the next one wins", async () => {
    const { core, clock, player, state } = setup();
    player.hold();
    core.playback(playback("A", { position_ms: 10_000 }));
    await clock.advance(1_500);
    core.playPause();
    expect(state().tick).toEqual({ positionMs: 11_500, timestamp: 1_500, playing: false });
    expect(player.sent).toEqual([{ action: "playPause" }]);

    // Read from Spotify just before the pause landed.
    core.playback(playback("A", { position_ms: 11_400, state: "playing" }));
    expect(state().tick).toEqual({ positionMs: 11_500, timestamp: 1_500, playing: false });

    player.settleAll();
    await settle();
    core.playback(playback("A", { position_ms: 11_600, state: "paused" }));
    expect(state().tick).toEqual({ positionMs: 11_600, timestamp: 1_500, playing: false });
  });

  it("play/pause from paused plays from the same spot", () => {
    const { core, state } = setup();
    core.playback(playback("A", { position_ms: 30_000, state: "paused" }));
    core.playPause();
    expect(state().tick).toEqual({ positionMs: 30_000, timestamp: 0, playing: true });
  });

  it("seek moves the tick at once, keeps playing as it was, and sends a whole, clamped ms", async () => {
    const { core, player, state } = setup();
    player.hold();
    core.playback(playback("A", { position_ms: 10_000, state: "paused" }));
    core.seek(42_000.6);
    expect(state().tick).toEqual({ positionMs: 42_001, timestamp: 0, playing: false });
    core.seek(-5);
    expect(state().tick?.positionMs).toBe(0);
    core.seek(999_999);
    expect(state().tick?.positionMs).toBe(200_000);
    core.seek(Number.NaN);
    expect(player.sent).toEqual([
      { action: "seek", positionMs: 42_001 },
      { action: "seek", positionMs: 0 },
      { action: "seek", positionMs: 200_000 },
    ]);

    core.playback(playback("A", { position_ms: 10_000, state: "paused" }));
    expect(state().tick?.positionMs).toBe(200_000);
    player.settleAll();
    await settle();
    core.playback(playback("A", { position_ms: 199_000, state: "paused" }));
    expect(state().tick?.positionMs).toBe(199_000);
  });

  it("next and previous only send; a new track's poll shows in full even while pending", () => {
    const { core, player, state } = setup();
    player.hold();
    core.playback(playback("A", { position_ms: 5_000 }));
    const before = state().tick;
    core.next();
    core.previous();
    expect(state().tick).toBe(before);
    expect(player.sent).toEqual([{ action: "next" }, { action: "previous" }]);

    core.playback(playback("B", { position_ms: 0 }));
    expect(state().track?.title).toBe("B");
    expect(state().tick).toEqual({ positionMs: 0, timestamp: 0, playing: true });
  });

  it("does nothing while nothing is playing", () => {
    const { core, player, state } = setup();
    const untouched = state();
    core.playPause();
    core.next();
    core.previous();
    core.seek(1_000);
    core.playback(null);
    const stopped = state();
    core.playPause();
    core.seek(1_000);
    expect(state()).toBe(stopped);
    expect(untouched.tick).toBeNull();
    expect(player.sent).toEqual([]);
  });

  it("a control that never settles holds poll ticks back for 2 s at most", async () => {
    const { core, clock, player, state } = setup();
    player.hold();
    core.playback(playback("A", { position_ms: 10_000 }));
    core.seek(50_000);
    await clock.advance(CONTROL_HOLD_MS - 1);
    core.playback(playback("A", { position_ms: 12_000 }));
    expect(state().tick?.positionMs).toBe(50_000);
    await clock.advance(1);
    core.playback(playback("A", { position_ms: 12_000 }));
    expect(state().tick?.positionMs).toBe(12_000);
  });

  it("a failed control stops holding at once, so the next poll corrects the tick", async () => {
    const { core, player, state } = setup();
    player.hold();
    core.playback(playback("A", { position_ms: 10_000 }));
    core.playPause();
    player.failAll();
    await settle();
    core.playback(playback("A", { position_ms: 10_100, state: "playing" }));
    expect(state().tick).toEqual({ positionMs: 10_100, timestamp: 0, playing: true });
  });
});

describe("core: LyraState is JSON-safe", () => {
  it("survives a JSON round trip unchanged at every stage", async () => {
    const { core, lrclib, state, play } = setup();
    expectJsonSafe(state());
    await play("A", { artwork_data: "data:image/png;base64,AAAA" });
    expectJsonSafe(state());
    lrclib.answer("A", synced(romanized(2)));
    await settle();
    expect(state().translation.status).toBe("done");
    expectJsonSafe(state());
    await core.toggleSongLyrics();
    expectJsonSafe(state());
    core.seek(1_234.5);
    core.playPause();
    expectJsonSafe(state());
    core.playback(null);
    expectJsonSafe(state());
  });
});
