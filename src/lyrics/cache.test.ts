import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildCacheKey } from "./normalize";
import {
  TRANSLATION_VERSION,
  cacheAdd,
  cacheDelete,
  cacheGet,
  cacheSet,
  isUntranslated,
  lyricsOnlyEntry,
  needsUpgrade,
  noLyricsEntry,
  translatedEntry,
} from "./cache";

// Stands in for cached_lyrics: key -> data, for the statements cache.ts runs.
const rows = vi.hoisted(() => new Map<string, string>());

vi.mock("@tauri-apps/plugin-sql", () => ({
  default: {
    load: async () => ({
      select: async (_sql: string, [key]: string[]) =>
        rows.has(key) ? [{ data: rows.get(key) }] : [],
      execute: async (sql: string, [key, data]: string[]) => {
        if (sql.startsWith("INSERT OR IGNORE")) {
          if (!rows.has(key)) rows.set(key, data);
        } else if (sql.startsWith("INSERT")) rows.set(key, data);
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
    await cacheSet(key, {
      lines: [{ timeMs: 0, text: "Besame" }],
      perLine: ["Kiss me"],
      plain: true,
    });
    await cacheSet(key, noLyricsEntry());
    expect((await cacheGet(key))?.instrumental).toBe(true);
  });

  it("reads existing lyrics entries as not overridden", async () => {
    await cacheSet(key, {
      lines: [{ timeMs: 0, text: "Besame" }],
      perLine: ["Kiss me"],
      plain: true,
    });
    const read = await cacheGet(key);
    expect(read?.instrumental).toBe(false);
    expect(read?.plain).toBe(true);
  });
});

describe("translation version", () => {
  const key = buildCacheKey("Song", "Artist");
  const line = [{ timeMs: 0, text: "haneul" }];

  beforeEach(() => rows.clear());

  it("new entries carry the current version and need no upgrade", async () => {
    await cacheSet(key, translatedEntry(line, ["T"], false));
    const read = await cacheGet(key);
    expect(read?.version).toBe(TRANSLATION_VERSION);
    expect(read && needsUpgrade(read)).toBe(false);
  });

  it("entries written before versions existed read as version 1 and need an upgrade", async () => {
    rows.set(key, JSON.stringify({ lines: line, perLine: ["T"] }));
    const read = await cacheGet(key);
    expect(read?.version).toBe(1);
    expect(read && needsUpgrade(read)).toBe(true);
  });

  it("plain is kept on new entries", async () => {
    await cacheSet(key, translatedEntry(line, ["T"], true));
    expect((await cacheGet(key))?.plain).toBe(true);
  });

  it("no-lyrics overrides and empty entries never upgrade", () => {
    expect(needsUpgrade(noLyricsEntry())).toBe(false);
    expect(needsUpgrade({ lines: [], perLine: [] })).toBe(false);
  });
});

describe("lyrics-only entries", () => {
  const key = buildCacheKey("Song", "Artist");
  const line = [{ timeMs: 0, text: "haneul" }];

  beforeEach(() => rows.clear());

  it("read back as untranslated, keep plain, and need no upgrade", async () => {
    await cacheSet(key, lyricsOnlyEntry(line, true));
    const read = await cacheGet(key);
    expect(read && isUntranslated(read)).toBe(true);
    expect(read?.plain).toBe(true);
    expect(read?.lines).toEqual(line);
    expect(read && needsUpgrade(read)).toBe(false);
  });

  it("a translated entry replacing one is no longer untranslated", async () => {
    await cacheSet(key, lyricsOnlyEntry(line, false));
    await cacheSet(key, translatedEntry(line, ["sky"], false));
    const read = await cacheGet(key);
    expect(read && isUntranslated(read)).toBe(false);
    expect(read?.perLine).toEqual(["sky"]);
  });

  it("an all-English song (every perLine null) is translated, not untranslated", async () => {
    await cacheSet(key, translatedEntry([{ timeMs: 0, text: "hello" }], [null], false));
    const read = await cacheGet(key);
    expect(read && isUntranslated(read)).toBe(false);
    expect(read && needsUpgrade(read)).toBe(false);
  });

  it("entries written before the marker existed read as translated", async () => {
    rows.set(key, JSON.stringify({ lines: line, perLine: [] }));
    const read = await cacheGet(key);
    expect(read && isUntranslated(read)).toBe(false);
  });
});

describe("cacheAdd", () => {
  const key = buildCacheKey("Song", "Artist");
  const line = [{ timeMs: 0, text: "haneul" }];

  beforeEach(() => rows.clear());

  it("writes when the song has no entry", async () => {
    await cacheAdd(key, lyricsOnlyEntry(line, false));
    expect((await cacheGet(key))?.lines).toEqual(line);
  });

  it("never replaces an override or a saved translation", async () => {
    await cacheSet(key, noLyricsEntry());
    await cacheAdd(key, lyricsOnlyEntry(line, false));
    expect((await cacheGet(key))?.instrumental).toBe(true);

    await cacheSet(key, translatedEntry(line, ["sky"], false));
    await cacheAdd(key, lyricsOnlyEntry(line, false));
    expect((await cacheGet(key))?.perLine).toEqual(["sky"]);
  });
});
