import { getDb } from "./cache";
import type { LookupReason, PlainRejectedBy, RejectedBy } from "./classify";

export interface CandidateSummary {
  trackName?: string;
  artistName?: string;
  duration?: number;
  hasSynced: boolean;
  hasPlain: boolean;
  rejectedBy: RejectedBy;
  plainRejectedBy: PlainRejectedBy;
}

export interface LookupDetail {
  exactStatus?: number;
  exactBody?: unknown;
  searchStatus?: number;
  resultCount?: number;
  candidates?: CandidateSummary[];
  searchBody?: unknown;
  error?: string;
}

export interface LookupTrace {
  reason: LookupReason;
  detail: LookupDetail;
}

export interface LookupLogRow {
  track: string;
  artist: string;
  album: string;
  durationMs: number;
  outcome: string;
  trace: LookupTrace;
}

const MAX_LOG_ROWS = 1000;
// Dev builds keep raw response bodies only on the newest rows; the rest keep the summary.
const MAX_BODY_ROWS = 50;

// Response bodies hold full lyrics, so only dev builds keep them.
function storedDetail(detail: LookupDetail): LookupDetail {
  if (import.meta.env.DEV) return detail;
  return { ...detail, exactBody: undefined, searchBody: undefined };
}

// Diagnostics only: never throws, so a logging failure can't reach the lyric lookup.
export async function writeLookupLog(row: LookupLogRow): Promise<void> {
  try {
    const conn = await getDb();
    await conn.execute(
      "INSERT INTO lookup_log (ts, track, artist, album, duration_ms, outcome, reason, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [
        Date.now(),
        row.track,
        row.artist,
        row.album,
        row.durationMs,
        row.outcome,
        row.trace.reason,
        JSON.stringify(storedDetail(row.trace.detail)),
      ],
    );
    await conn.execute(
      "DELETE FROM lookup_log WHERE id NOT IN (SELECT id FROM lookup_log ORDER BY id DESC LIMIT ?)",
      [MAX_LOG_ROWS],
    );
    // No-op in release builds, which never store bodies.
    await conn.execute(
      `UPDATE lookup_log SET detail = json_remove(detail, '$.exactBody', '$.searchBody')
       WHERE id < (SELECT id FROM lookup_log ORDER BY id DESC LIMIT 1 OFFSET ?)
         AND (json_extract(detail, '$.exactBody') IS NOT NULL
           OR json_extract(detail, '$.searchBody') IS NOT NULL)`,
      [MAX_BODY_ROWS - 1],
    );
  } catch (err) {
    if (import.meta.env.DEV) console.log("[lookup-log] write error:", err);
  }
}
