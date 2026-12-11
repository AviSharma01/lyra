// Test-only stand-in for @tauri-apps/plugin-sql that runs statements on an in-memory SQLite,
// so the cache cap and log pruning are tested against real SQL.
import { DatabaseSync } from "node:sqlite";
import migrationV3 from "../../src-tauri/migrations/003_cache_last_used.sql?raw";

// Migrations 1 and 2 as written in src-tauri/src/lib.rs.
const MIGRATION_V1 =
  "CREATE TABLE IF NOT EXISTS cached_lyrics (key TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL)";
const MIGRATION_V2 =
  "CREATE TABLE IF NOT EXISTS lookup_log (id INTEGER PRIMARY KEY, ts INTEGER, track TEXT, artist TEXT, album TEXT, duration_ms INTEGER, outcome TEXT, reason TEXT, detail TEXT)";

function openDb(migrated: boolean): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(MIGRATION_V1);
  db.exec(MIGRATION_V2);
  if (migrated) db.exec(migrationV3);
  return db;
}

// The database the fake talks to; replaced by resetDb.
export const sqlite = { db: openDb(true) };

export function resetDb({ migrated = true } = {}): void {
  sqlite.db = openDb(migrated);
}

export function runMigrationV3(): void {
  sqlite.db.exec(migrationV3);
}

type Params = (string | number)[];

export const pluginSqlFake = {
  default: {
    load: async () => ({
      select: async (sql: string, params: Params = []) => sqlite.db.prepare(sql).all(...params),
      execute: async (sql: string, params: Params = []) => {
        sqlite.db.prepare(sql).run(...params);
      },
    }),
  },
};
