import Database from "@tauri-apps/plugin-sql";
import { type LyricLine } from "./parseLrc";
import { buildCacheKey } from "./normalize";

export { buildCacheKey };

// Bump when the translation pipeline changes enough that older entries should be redone.
// Entries written before versions existed read as 1.
export const TRANSLATION_VERSION = 2;

export interface CachedEntry {
  lines: LyricLine[];
  perLine: (string | null)[];
  // Written only for plain (unsynced) entries, so every row without it, old or new, is synced.
  plain?: boolean;
  // Manual "No lyrics for this song" override: shown as instrumental, never looked up.
  instrumental?: boolean;
  version?: number;
}

export const noLyricsEntry = (): CachedEntry => ({ lines: [], perLine: [], instrumental: true });

export const translatedEntry = (
  lines: LyricLine[],
  perLine: (string | null)[],
  plain: boolean,
): CachedEntry => ({
  lines,
  perLine,
  version: TRANSLATION_VERSION,
  ...(plain ? { plain: true } : {}),
});

// An older translation is shown at once and redone in the background.
export const needsUpgrade = (entry: CachedEntry): boolean =>
  !entry.instrumental && entry.lines.length > 0 && (entry.version ?? 1) < TRANSLATION_VERSION;

interface CacheRow {
  data: string;
}

let db: Awaited<ReturnType<typeof Database.load>> | null = null;

export async function getDb() {
  if (!db) db = await Database.load("sqlite:lyrics.db");
  return db;
}

export async function cacheGet(key: string): Promise<CachedEntry | null> {
  try {
    const conn = await getDb();
    const rows = await conn.select<CacheRow[]>(
      "SELECT data FROM cached_lyrics WHERE key = ?",
      [key],
    );
    if (rows.length === 0) return null;
    const raw = JSON.parse(rows[0].data) as Record<string, unknown>;
    // Old entries stored `translations: string[]`; new shape uses `perLine: (string|null)[]`.
    // Treat old-shaped entries as a miss so they re-translate with the new numbering scheme.
    if (!Array.isArray(raw.perLine)) return null;
    return {
      lines: raw.lines as LyricLine[],
      perLine: raw.perLine as (string | null)[],
      plain: raw.plain === true,
      instrumental: raw.instrumental === true,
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
    await conn.execute(
      "INSERT OR REPLACE INTO cached_lyrics (key, data, created_at) VALUES (?, ?, ?)",
      [key, JSON.stringify(entry), Date.now()],
    );
  } catch (err) {
    if (import.meta.env.DEV) console.log("[cache] set error:", err);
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
