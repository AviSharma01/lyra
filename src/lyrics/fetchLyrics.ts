import { fetch } from "@tauri-apps/plugin-http";
import { type LyricLine } from "./parseLrc";
import { normalizeName } from "./normalize";
import { plainRejectedBy, rejectedBy, type LrclibEntry } from "./classify";
import { selectLyrics } from "./selectLyrics";
import { writeLookupLog, type LookupDetail, type LookupTrace } from "./lookupLog";

export type LyricsResult =
  | { status: "synced"; lines: LyricLine[] }
  | { status: "plain"; lines: LyricLine[] }
  | { status: "instrumental" }
  | { status: "none" }
  | { status: "failed" };

const BASE = "https://lrclib.net";
// User-Agent is set explicitly so it lands on the native reqwest request,
// not the webview — plugin-http passes headers to Rust before the OS call.
const HEADERS = { "User-Agent": "Lyra/0.1 (github.com/avisharma/lyra)" };

function searchUrl(track: string, artist: string): string {
  const searchParams = new URLSearchParams({ track_name: track, artist_name: artist });
  return `${BASE}/api/search?${searchParams}`;
}

function traceCandidates(
  results: LrclibEntry[],
  normalizedTrack: string,
  durationSecs: number,
  detail: LookupDetail,
): void {
  detail.resultCount = results.length;
  detail.searchBody = results;
  detail.candidates = results.map((r) => ({
    trackName: r.trackName,
    artistName: r.artistName,
    duration: r.duration,
    hasSynced: !!r.syncedLyrics,
    hasPlain: !!r.plainLyrics,
    rejectedBy: rejectedBy(r, normalizedTrack, durationSecs),
    plainRejectedBy: plainRejectedBy(r, normalizedTrack, durationSecs),
  }));
}

export async function fetchLyrics(
  track: string,
  artist: string,
  album: string,
  durationMs: number,
): Promise<LyricsResult> {
  const trace: LookupTrace = { reason: "threw", detail: {} };
  const result = await lookup(track, artist, album, durationMs, trace);
  void writeLookupLog({ track, artist, album, durationMs, outcome: result.status, trace });
  return result;
}

// Returns null on a non-OK status; a network error throws.
async function search(
  track: string,
  artist: string,
  normalizedTrack: string,
  durationSecs: number,
  detail: LookupDetail,
): Promise<LrclibEntry[] | null> {
  const res = await fetch(searchUrl(track, artist), { headers: HEADERS });
  detail.searchStatus = res.status;
  if (!res.ok) return null;
  const results = (await res.json()) as LrclibEntry[];
  traceCandidates(results, normalizedTrack, durationSecs, detail);
  return results;
}

async function lookup(
  track: string,
  artist: string,
  album: string,
  durationMs: number,
  trace: LookupTrace,
): Promise<LyricsResult> {
  const start = Date.now();
  const durationSecs = Math.round(durationMs / 1000);

  try {
    const exactParams = new URLSearchParams({
      track_name: track,
      artist_name: artist,
      duration: String(durationSecs),
    });
    if (album) exactParams.set("album_name", album);
    const exactUrl = `${BASE}/api/get?${exactParams}`;

    const exactRes = await fetch(exactUrl, { headers: HEADERS });
    trace.detail.exactStatus = exactRes.status;

    const normalizedTrack = normalizeName(track);
    let exact: LrclibEntry | null = null;

    if (exactRes.ok) {
      exact = (await exactRes.json()) as LrclibEntry;
      trace.detail.exactBody = exact;
    } else if (exactRes.status !== 404) {
      // 404 = normal no-exact-match signal; anything else is a server error.
      trace.reason = "http_error";
      if (import.meta.env.DEV) console.log(`[lyrics] non-404 from /api/get; failing (${Date.now() - start}ms total)`);
      return { status: "failed" };
    }

    // A non-synced exact hit still searches: a synced upload may exist, and its flags can be wrong.
    let results: LrclibEntry[] | null = null;
    if (!exact?.syncedLyrics) {
      try {
        results = await search(track, artist, normalizedTrack, durationSecs, trace.detail);
      } catch (err) {
        if (!exact) throw err;
        trace.detail.error = String(err);
      }
      if (!results && !exact) {
        trace.reason = "http_error";
        if (import.meta.env.DEV)
          console.log(
            `[lyrics] search → ${trace.detail.searchStatus}; failing (${Date.now() - start}ms total)`,
          );
        return { status: "failed" };
      }
    }

    const { result, reason } = selectLyrics(exact, results, normalizedTrack, durationSecs);
    trace.reason = reason;
    return result;
  } catch (err) {
    trace.reason = "threw";
    trace.detail.error = String(err);
    if (import.meta.env.DEV) console.log(`[lyrics] fetch threw: ${err} (${Date.now() - start}ms elapsed)`);
    return { status: "failed" };
  }
}
