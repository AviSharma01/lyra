import { describe, it, expect, vi, afterEach } from "vitest";
import { writeLookupLog, type LookupLogRow } from "./lookupLog";

// Records every statement lookupLog.ts runs.
const statements = vi.hoisted(() => [] as { sql: string; params: unknown[] }[]);

vi.mock("@tauri-apps/plugin-sql", () => ({
  default: {
    load: async () => ({
      execute: async (sql: string, params: unknown[]) => {
        statements.push({ sql, params });
      },
    }),
  },
}));

const row: LookupLogRow = {
  track: "Song",
  artist: "Artist",
  album: "Album",
  durationMs: 200000,
  outcome: "synced",
  trace: {
    reason: "exact_synced",
    detail: { exactStatus: 200, exactBody: { plainLyrics: "a line" }, searchBody: [] },
  },
};

async function storedDetail(): Promise<Record<string, unknown>> {
  statements.length = 0;
  await writeLookupLog(row);
  const insert = statements.find((s) => s.sql.startsWith("INSERT"));
  return JSON.parse(insert?.params[7] as string) as Record<string, unknown>;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("writeLookupLog", () => {
  it("keeps response bodies in dev builds", async () => {
    vi.stubEnv("DEV", true);
    expect(await storedDetail()).toEqual(row.trace.detail);
  });

  it("drops response bodies in release builds, keeping the rest", async () => {
    vi.stubEnv("DEV", false);
    expect(await storedDetail()).toEqual({ exactStatus: 200 });
  });

  it("prunes the log to the newest 1000 rows after each write", async () => {
    await storedDetail();
    const prune = statements.find((s) => s.sql.startsWith("DELETE"));
    expect(prune?.params).toEqual([1000]);
  });
});
