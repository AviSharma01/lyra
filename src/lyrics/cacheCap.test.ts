import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  CACHE_CAP,
  cacheAdd,
  cacheGet,
  cacheSet,
  lyricsOnlyEntry,
  noLyricsEntry,
  translatedEntry,
} from "./cache";
import { resetDb, runMigrationV3, sqlite } from "./sqliteFake";

vi.mock("@tauri-apps/plugin-sql", async () => (await import("./sqliteFake")).pluginSqlFake);

const line = [{ timeMs: 0, text: "haneul" }];
const songData = JSON.stringify(translatedEntry(line, ["sky"], false));

function keys(): Set<string> {
  return new Set(
    sqlite.db
      .prepare("SELECT key FROM cached_lyrics")
      .all()
      .map((r) => String(r.key)),
  );
}

// song0 is the least recently used, all older than anything the test writes at Date.now().
function fillCache(count: number): void {
  const insert = sqlite.db.prepare(
    "INSERT INTO cached_lyrics (key, data, created_at, last_used) VALUES (?, ?, ?, ?)",
  );
  sqlite.db.exec("BEGIN");
  for (let i = 0; i < count; i++) insert.run(`song${i}`, songData, 1000 + i, 1000 + i);
  sqlite.db.exec("COMMIT");
}

// Writes through cache.ts as if at time `ms`, so it sorts before the filled songs.
async function writeAt(ms: number, write: () => Promise<void>): Promise<void> {
  const now = vi.spyOn(Date, "now").mockReturnValue(ms);
  await write();
  now.mockRestore();
}

beforeEach(() => resetDb());
afterEach(() => vi.restoreAllMocks());

describe("migration v3", () => {
  it("backfills last_used from created_at, and old rows still load", async () => {
    resetDb({ migrated: false });
    sqlite.db
      .prepare("INSERT INTO cached_lyrics (key, data, created_at) VALUES (?, ?, ?)")
      .run("old", songData, 1234);
    runMigrationV3();

    expect(sqlite.db.prepare("SELECT last_used FROM cached_lyrics").get()?.last_used).toBe(1234);
    expect((await cacheGet("old"))?.perLine).toEqual(["sky"]);
  });
});

describe("cache cap", () => {
  it("removes nothing while the cache is at or under the cap", async () => {
    fillCache(CACHE_CAP - 1);
    await cacheAdd("new", lyricsOnlyEntry(line, false));
    expect(keys().size).toBe(CACHE_CAP);
  });

  it("removes the least recently used songs past the cap", async () => {
    fillCache(CACHE_CAP);
    await cacheAdd("new", lyricsOnlyEntry(line, false));
    await cacheSet("newer", translatedEntry(line, ["sky"], false));

    const kept = keys();
    expect(kept.size).toBe(CACHE_CAP);
    expect(kept.has("new") && kept.has("newer")).toBe(true);
    expect(kept.has("song0") || kept.has("song1")).toBe(false);
    expect(kept.has("song2")).toBe(true);
  });

  it("a cache read makes a song recent again", async () => {
    fillCache(CACHE_CAP);
    await cacheGet("song0");
    await cacheAdd("new", lyricsOnlyEntry(line, false));

    const kept = keys();
    expect(kept.has("song0")).toBe(true);
    expect(kept.has("song1")).toBe(false);
  });

  it("never removes a manual No lyrics override, however old", async () => {
    await writeAt(1, () => cacheSet("override", noLyricsEntry()));
    await writeAt(2, () => cacheSet("old song", translatedEntry(line, ["sky"], false)));
    fillCache(CACHE_CAP);
    await cacheAdd("new", lyricsOnlyEntry(line, false));

    const kept = keys();
    expect(kept.has("override")).toBe(true);
    expect(kept.has("old song")).toBe(false);
    expect((await cacheGet("override"))?.instrumental).toBe(true);
  });
});
