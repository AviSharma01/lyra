import Database from "@tauri-apps/plugin-sql";
import { type LyricLine } from "./parseLrc";
import { buildCacheKey } from "./normalize";
import { type CachedEntry } from "./cacheEntry";

export { buildCacheKey };
export {
  TRANSLATION_VERSION,
  isUntranslated,
  lyricsOnlyEntry,
  needsUpgrade,
  noLyricsEntry,
  translatedEntry,
  type CachedEntry,
} from "./cacheEntry";

interface CacheRow {
  data: string;
}

type Db = Awaited<ReturnType<typeof Database.load>>;

let db: Db | null = null;

// The newest songs by last use are kept; older manual "No lyrics" overrides are never removed.
export const CACHE_CAP = 5000;

export async function getDb() {
  if (!db) db = await Database.load("sqlite:lyrics.db");
  return db;
}

// Called after each write. The cutoff (the CACHE_CAP-th newest last_used) is an index walk,
// and NULL while the cache is under the cap, so only rows past it are ever read.
async function pruneCache(conn: Db): Promise<void> {
  await conn.execute(
    `DELETE FROM cached_lyrics
     WHERE last_used < (SELECT last_used FROM cached_lyrics ORDER BY last_used DESC LIMIT 1 OFFSET ?)
       AND json_extract(data, '$.instrumental') IS NOT 1`,
    [CACHE_CAP - 1],
  );
}

export async function cacheGet(key: string): Promise<CachedEntry | null> {
  try {
    const conn = await getDb();
    const rows = await conn.select<CacheRow[]>("SELECT data FROM cached_lyrics WHERE key = ?", [
      key,
    ]);
    if (rows.length === 0) return null;
    // A failed touch only makes the song look older to the cap; the read still counts.
    await conn
      .execute("UPDATE cached_lyrics SET last_used = ? WHERE key = ?", [Date.now(), key])
      .catch(() => {});
    const raw = JSON.parse(rows[0].data) as Record<string, unknown>;
    // Old entries stored `translations: string[]`; new shape uses `perLine: (string|null)[]`.
    // Treat old-shaped entries as a miss so they re-translate with the new numbering scheme.
    if (!Array.isArray(raw.perLine)) return null;
    return {
      lines: raw.lines as LyricLine[],
      perLine: raw.perLine as (string | null)[],
      plain: raw.plain === true,
      instrumental: raw.instrumental === true,
      translated: raw.translated !== false,
      version: typeof raw.version === "number" ? raw.version : 1,
    };
  } catch (err) {
    if (import.meta.env.DEV) console.log("[cache] get error:", err);
    return null;
  }
}

export async function cacheSet(key: string, entry: CachedEntry): Promise<void> {
  try {
    const conn = await getDb();
    const now = Date.now();
    await conn.execute(
      "INSERT OR REPLACE INTO cached_lyrics (key, data, created_at, last_used) VALUES (?, ?, ?, ?)",
      [key, JSON.stringify(entry), now, now],
    );
    await pruneCache(conn);
  } catch (err) {
    if (import.meta.env.DEV) console.log("[cache] set error:", err);
  }
}

// Never replaces a row: a background lookup must not overwrite an override or a translation
// saved while it was in flight. One statement, so nothing can land between a check and a write.
export async function cacheAdd(key: string, entry: CachedEntry): Promise<void> {
  try {
    const conn = await getDb();
    const now = Date.now();
    await conn.execute(
      "INSERT OR IGNORE INTO cached_lyrics (key, data, created_at, last_used) VALUES (?, ?, ?, ?)",
      [key, JSON.stringify(entry), now, now],
    );
    await pruneCache(conn);
  } catch (err) {
    if (import.meta.env.DEV) console.log("[cache] add error:", err);
  }
}

export async function cacheDelete(key: string): Promise<void> {
  try {
    const conn = await getDb();
    await conn.execute("DELETE FROM cached_lyrics WHERE key = ?", [key]);
  } catch (err) {
    if (import.meta.env.DEV) console.log("[cache] delete error:", err);
  }
}
