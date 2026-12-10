import { describe, it, expect } from "vitest";
import type { LyricsResult } from "../lyrics/fetchLyrics";
import { isUntranslated, noLyricsEntry } from "../lyrics/cacheEntry";
import { buildCacheKey } from "../lyrics/normalize";
import { trackKey } from "../lyrics/trackKey";
import { fakeCache, fakeClock, fakeLrclib, settle } from "./fakes";
import { createLookupPool, type LookupOutcome } from "./lookups";

const song = (track: string, durationMs = 200_000) => ({
  key: trackKey({ track, artist: "Artist", duration_ms: durationMs }),
  req: { track, artist: "Artist", album: "", durationMs },
});

type Song = ReturnType<typeof song>;

const synced = (text = "la") => ({
  status: "synced" as const,
  lines: [{ timeMs: 0, text }],
});
const retryable = (retryAfterMs?: number): LyricsResult => ({
  status: "failed",
  retryable: true,
  ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
});
const final: LyricsResult = { status: "failed", retryable: false };

function setup() {
  const clock = fakeClock();
  const lrclib = fakeLrclib();
  const cache = fakeCache();
  const retrying: string[] = [];
  let current: string | null = null;
  const pool = createLookupPool({
    fetchLyrics: lrclib.fetchLyrics,
    cache,
    clock,
    isCurrent: (key) => key === current,
    onRetrying: (key) => retrying.push(key),
  });
  // Asks for the song's lyrics without playing it; the outcome is recorded once it arrives.
  function ask(s: Song) {
    const seen: { outcome: LookupOutcome | null } = { outcome: null };
    void pool.request(s.key, s.req).then((o) => (seen.outcome = o));
    return seen;
  }
  // Plays the song and asks for its lyrics, as the core does on a cache miss.
  function play(s: Song) {
    current = s.key;
    return ask(s);
  }
  const playOnly = (s: Song) => (current = s.key);
  const playOther = () => (current = "something else");
  const saved = (track: string) => cache.entries.get(buildCacheKey(track, "Artist"));
  return { clock, lrclib, cache, pool, retrying, ask, play, playOnly, playOther, saved };
}

describe("lookup pool: slow answers", () => {
  it("waits for a 60 s answer, sends it once, and caches it untranslated", async () => {
    const { clock, lrclib, play, saved } = setup();
    const a = play(song("A"));
    await clock.advance(60_000);
    expect(a.outcome).toBeNull();

    lrclib.answer("A", synced());
    await settle();
    expect(a.outcome).toEqual(synced());
    expect(lrclib.callsFor("A")).toBe(1);
    const entry = saved("A");
    expect(entry && isUntranslated(entry)).toBe(true);
  });

  it("finishes and caches after its track changes", async () => {
    const { lrclib, play, playOther, saved } = setup();
    const a = play(song("A"));
    playOther();
    lrclib.answer("A", synced());
    await settle();
    expect(a.outcome).toEqual(synced());
    expect(saved("A")?.lines).toEqual(synced().lines);
  });

  it("a second request for the same track joins the first", async () => {
    const { lrclib, pool, play } = setup();
    const a = song("A");
    play(a);
    const again = pool.request(a.key, a.req);
    lrclib.answer("A", synced());
    expect(await again).toEqual(synced());
    expect(lrclib.callsFor("A")).toBe(1);
  });

  it("once finished, the next play looks it up again", async () => {
    const { lrclib, play } = setup();
    play(song("A"));
    lrclib.answer("A", final);
    await settle();
    play(song("A"));
    expect(lrclib.callsFor("A")).toBe(2);
  });
});

describe("lookup pool: retries", () => {
  it("retries 429/5xx after 2 s, 5 s and 15 s, then gives up", async () => {
    const { clock, lrclib, retrying, play } = setup();
    const s = song("A");
    const a = play(s);
    const failAndWait = async (ms: number, calls: number) => {
      lrclib.answer("A", retryable());
      await clock.advance(ms - 1);
      expect(lrclib.callsFor("A")).toBe(calls - 1);
      await clock.advance(1);
      expect(lrclib.callsFor("A")).toBe(calls);
    };
    await failAndWait(2000, 2);
    await failAndWait(5000, 3);
    await failAndWait(15000, 4);

    lrclib.answer("A", retryable());
    await clock.advance(60_000);
    expect(lrclib.callsFor("A")).toBe(4);
    expect(a.outcome).toEqual(retryable());
    expect(retrying).toEqual([s.key, s.key, s.key]);
  });

  it("waits out a longer Retry-After", async () => {
    const { clock, lrclib, play } = setup();
    play(song("A"));
    lrclib.answer("A", retryable(20_000));
    await clock.advance(19_999);
    expect(lrclib.callsFor("A")).toBe(1);
    await clock.advance(1);
    expect(lrclib.callsFor("A")).toBe(2);
  });

  it("never retries a final failure such as a timeout", async () => {
    const { clock, lrclib, retrying, play } = setup();
    const a = play(song("A"));
    lrclib.answer("A", final);
    await clock.advance(60_000);
    expect(lrclib.callsFor("A")).toBe(1);
    expect(retrying).toEqual([]);
    expect(a.outcome).toEqual(final);
  });

  it("a gone track finishes its attempt but starts no retry", async () => {
    const { clock, lrclib, retrying, play, playOther } = setup();
    const a = play(song("A"));
    playOther();
    lrclib.answer("A", retryable());
    await clock.advance(60_000);
    expect(lrclib.callsFor("A")).toBe(1);
    expect(retrying).toEqual([]);
    expect(a.outcome).toEqual(retryable());
  });

  it("a track that changes during the wait is not retried", async () => {
    const { clock, lrclib, play, playOther } = setup();
    const a = play(song("A"));
    lrclib.answer("A", retryable());
    await settle();
    playOther();
    await clock.advance(60_000);
    expect(lrclib.callsFor("A")).toBe(1);
    expect(a.outcome).toEqual(retryable());
  });
});

describe("lookup pool: the current song never waits", () => {
  it("starts at once with 3 skipped-song lookups in flight", async () => {
    const { lrclib, play } = setup();
    play(song("A"));
    play(song("B"));
    play(song("C"));
    play(song("D"));
    expect(lrclib.callsFor("D")).toBe(1);
    expect(lrclib.calls.filter((c) => c.cancelled)).toEqual([]);
  });

  it("a 4th skipped lookup cancels the oldest, keeping at most 3 skipped + 1 current", async () => {
    const { lrclib, play } = setup();
    const a = play(song("A"));
    play(song("B"));
    play(song("C"));
    play(song("D"));
    play(song("E"));
    await settle();
    expect(lrclib.callsFor("E")).toBe(1);
    expect(lrclib.cancelledFor("A")).toBe(1);
    expect(lrclib.calls.filter((c) => c.open).map((c) => c.req.track)).toEqual([
      "B",
      "C",
      "D",
      "E",
    ]);
    expect(a.outcome).toEqual({ status: "failed", retryable: false });
  });

  it("playing a cancelled song again sends a fresh request", async () => {
    const { lrclib, play } = setup();
    for (const track of ["A", "B", "C", "D", "E"]) play(song(track));
    const again = play(song("A"));
    expect(lrclib.callsFor("A")).toBe(2);
    lrclib.answer("A", synced());
    await settle();
    expect(again.outcome).toEqual(synced());
  });
});

describe("lookup pool: requests for songs not playing", () => {
  it("wait while 3 run, and a newer one replaces the waiting one", async () => {
    const { lrclib, ask, play, playOther } = setup();
    play(song("A"));
    play(song("B"));
    play(song("C"));
    playOther();
    const d = ask(song("D"));
    expect(lrclib.callsFor("D")).toBe(0);
    ask(song("E"));
    await settle();
    expect(d.outcome).toEqual({ status: "dropped" });
    expect(lrclib.callsFor("E")).toBe(0);
  });

  it("a waiting request starts when a slot frees if its song is playing by then", async () => {
    const { lrclib, ask, play, playOnly, playOther } = setup();
    play(song("A"));
    play(song("B"));
    play(song("C"));
    playOther();
    const e = ask(song("E"));
    playOnly(song("E"));
    lrclib.answer("A", synced());
    await settle();
    expect(lrclib.callsFor("E")).toBe(1);
    lrclib.answer("E", synced());
    await settle();
    expect(e.outcome).toEqual(synced());
  });

  it("a waiting request whose song is gone when a slot frees is dropped unsent", async () => {
    const { lrclib, ask, play, playOther } = setup();
    play(song("A"));
    play(song("B"));
    play(song("C"));
    playOther();
    const d = ask(song("D"));
    lrclib.answer("A", synced());
    await settle();
    expect(d.outcome).toEqual({ status: "dropped" });
    expect(lrclib.callsFor("D")).toBe(0);
  });

  it("playing a song whose request is waiting starts it at once", async () => {
    const { lrclib, ask, play, playOther } = setup();
    play(song("A"));
    play(song("B"));
    play(song("C"));
    playOther();
    const d = ask(song("D"));
    play(song("D"));
    expect(lrclib.callsFor("D")).toBe(1);
    lrclib.answer("D", synced());
    await settle();
    expect(d.outcome).toEqual(synced());
  });
});

describe("lookup pool: cache writes", () => {
  it("never replaces an override saved while the request was in flight", async () => {
    const { cache, lrclib, play, saved } = setup();
    play(song("A"));
    await cache.set(buildCacheKey("A", "Artist"), noLyricsEntry());
    lrclib.answer("A", synced());
    await settle();
    expect(saved("A")?.instrumental).toBe(true);
  });

  it("a lookup made with a since-corrected duration is not saved", async () => {
    const { lrclib, play, saved } = setup();
    play(song("A", 190_000));
    play(song("A", 200_000));
    lrclib.answer("A", synced("trimmed version"));
    await settle();
    expect(saved("A")).toBeUndefined();

    lrclib.answer("A", synced("full version"));
    await settle();
    expect(saved("A")?.lines).toEqual(synced("full version").lines);
  });

  it("caches nothing for none, instrumental, failed or 0-line results", async () => {
    const { lrclib, play, cache } = setup();
    const results: [string, LyricsResult][] = [
      ["A", { status: "none" }],
      ["B", { status: "instrumental" }],
      ["C", final],
      ["D", { status: "plain", lines: [] }],
    ];
    for (const [track, result] of results) {
      play(song(track));
      lrclib.answer(track, result);
      await settle();
    }
    expect(cache.entries.size).toBe(0);
  });

  it("keeps plain on a plain result", async () => {
    const { lrclib, play, saved } = setup();
    play(song("A"));
    lrclib.answer("A", { status: "plain", lines: [{ timeMs: 0, text: "la" }] });
    await settle();
    expect(saved("A")?.plain).toBe(true);
  });
});
