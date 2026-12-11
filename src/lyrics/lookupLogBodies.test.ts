import { describe, it, expect, vi, afterEach } from "vitest";
import { writeLookupLog, type LookupLogRow } from "./lookupLog";
import { sqlite } from "./sqliteFake";

vi.mock("@tauri-apps/plugin-sql", async () => (await import("./sqliteFake")).pluginSqlFake);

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

afterEach(() => vi.unstubAllEnvs());

describe("lookup log response bodies", () => {
  it("dev builds keep bodies only on the newest 50 rows", async () => {
    vi.stubEnv("DEV", true);
    for (let i = 0; i < 60; i++) await writeLookupLog(row);

    const details = sqlite.db
      .prepare("SELECT detail FROM lookup_log ORDER BY id DESC")
      .all()
      .map((r) => JSON.parse(String(r.detail)) as Record<string, unknown>);
    expect(details).toHaveLength(60);
    expect(details.slice(0, 50).every((d) => "exactBody" in d && "searchBody" in d)).toBe(true);
    expect(details.slice(50)).toEqual(Array(10).fill({ exactStatus: 200 }));
  });
});
