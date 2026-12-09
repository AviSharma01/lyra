import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildCacheKey } from "./normalize";
import { cacheDelete, cacheGet, cacheSet, noLyricsEntry } from "./cache";

// Stands in for cached_lyrics: key -> data, for the three statements cache.ts runs.
const rows = vi.hoisted(() => new Map<string, string>());

vi.mock("@tauri-apps/plugin-sql", () => ({
  default: {
    load: async () => ({
      select: async (_sql: string, [key]: string[]) =>
        rows.has(key) ? [{ data: rows.get(key) }] : [],
      execute: async (sql: string, [key, data]: string[]) => {
        if (sql.startsWith("INSERT")) rows.set(key, data);
        else if (sql.startsWith("DELETE")) rows.delete(key);
      },
    }),
  },
}));

describe("buildCacheKey", () => {
  it("lowercases and trims", () => {
    expect(buildCacheKey("Hello World", "The Artist")).toBe("hello world|the artist");
  });

  it("strips (feat. X) from track", () => {
    expect(buildCacheKey("Song (feat. X)", "Artist")).toBe("song|artist");
  });

  it("strips remaster suffix from track", () => {
    expect(buildCacheKey("Song - Remastered", "Artist")).toBe("song|artist");
  });

  it("normalizes artist parens too", () => {
    expect(buildCacheKey("Song", "Artist (feat. B)")).toBe("song|artist");
  });

  it("key is stable regardless of caller (no duration component)", () => {
    expect(buildCacheKey("Song", "Artist")).toBe(buildCacheKey("Song", "Artist"));
  });

  it("separates track and artist with pipe", () => {
    const key = buildCacheKey("A", "B");
    const [track, artist] = key.split("|");
    expect(track).toBe("a");
    expect(artist).toBe("b");
  });
});

describe("manual no-lyrics override", () => {
  const key = buildCacheKey("Besame Mucho", "Consuelo Velazquez");

  beforeEach(() => rows.clear());

  it("is written, read back as instrumental, and removed", async () => {
    await cacheSet(key, noLyricsEntry());
    const read = await cacheGet(key);
    expect(read?.instrumental).toBe(true);
    expect(read?.lines).toEqual([]);

    await cacheDelete(key);
    expect(await cacheGet(key)).toBeNull();
  });

  it("replaces a cached lyrics entry for the same song", async () => {
    await cacheSet(key, { lines: [{ timeMs: 0, text: "Besame" }], perLine: ["Kiss me"], plain: true });
    await cacheSet(key, noLyricsEntry());
    expect((await cacheGet(key))?.instrumental).toBe(true);
  });

  it("reads existing lyrics entries as not overridden", async () => {
    await cacheSet(key, { lines: [{ timeMs: 0, text: "Besame" }], perLine: ["Kiss me"], plain: true });
    const read = await cacheGet(key);
    expect(read?.instrumental).toBe(false);
    expect(read?.plain).toBe(true);
  });
});
