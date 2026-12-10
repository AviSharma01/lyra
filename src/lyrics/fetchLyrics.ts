import { fetch } from "@tauri-apps/plugin-http";
import { type LyricLine } from "./parseLrc";
import { normalizeName } from "./normalize";
import { plainRejectedBy, rejectedBy, type LrclibEntry } from "./classify";
import { selectLyrics } from "./selectLyrics";
import { writeLookupLog, type LookupDetail, type LookupTrace } from "./lookupLog";
import { isRetryableStatus, parseRetryAfter } from "./retryPolicy";

export type FailedResult = { status: "failed"; retryable: boolean; retryAfterMs?: number };

export type LyricsResult =
  | { status: "synced"; lines: LyricLine[] }
  | { status: "plain"; lines: LyricLine[] }
  | { status: "instrumental" }
  | { status: "none" }
  | FailedResult;

const BASE = "https://lrclib.net";
// User-Agent is set explicitly so it lands on the native reqwest request,
// not the webview — plugin-http passes headers to Rust before the OS call.
const HEADERS = { "User-Agent": "Lyra/0.1 (github.com/AviSharma01/lyra)" };
// LRCLIB has taken 45-105 s to answer: a slow answer is waited for, never restarted.
const TIMEOUT_MS = 120_000;

// The signal covers the body read too: plugin-http cancels the Rust request on abort.
// Each timer is kept so the lookup can tell a timeout from a network error: plugin-http
// reports both as a plain Error.
function lrclibFetch(
  url: string,
  timers: AbortSignal[],
  cancel: AbortSignal | undefined,
): Promise<Response> {
  const timer = AbortSignal.timeout(TIMEOUT_MS);
  timers.push(timer);
  const signal = cancel ? AbortSignal.any([timer, cancel]) : timer;
  return fetch(url, { headers: HEADERS, signal });
}

function httpFailure(res: Response): FailedResult {
  return {
    status: "failed",
    retryable: isRetryableStatus(res.status),
    retryAfterMs: parseRetryAfter(res.headers.get("Retry-After"), Date.now()),
  };
}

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
  // Cancels the lookup; it then fails without a retry.
  cancel?: AbortSignal,
): Promise<LyricsResult> {
  const trace: LookupTrace = { reason: "threw", detail: {} };
  const result = await lookup(track, artist, album, durationMs, trace, cancel);
  void writeLookupLog({ track, artist, album, durationMs, outcome: result.status, trace });
  return result;
}

// Returns the failure on a non-OK status; a network error or timeout throws.
async function search(
  track: string,
  artist: string,
  normalizedTrack: string,
  durationSecs: number,
  detail: LookupDetail,
  timers: AbortSignal[],
  cancel: AbortSignal | undefined,
): Promise<LrclibEntry[] | FailedResult> {
  const res = await lrclibFetch(searchUrl(track, artist), timers, cancel);
  detail.searchStatus = res.status;
  if (!res.ok) return httpFailure(res);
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
  cancel: AbortSignal | undefined,
): Promise<LyricsResult> {
  const start = Date.now();
  const durationSecs = Math.round(durationMs / 1000);
  const timers: AbortSignal[] = [];

  try {
    const exactParams = new URLSearchParams({
      track_name: track,
      artist_name: artist,
      duration: String(durationSecs),
    });
    if (album) exactParams.set("album_name", album);
    const exactUrl = `${BASE}/api/get?${exactParams}`;

    const exactRes = await lrclibFetch(exactUrl, timers, cancel);
    trace.detail.exactStatus = exactRes.status;

    const normalizedTrack = normalizeName(track);
    let exact: LrclibEntry | null = null;

    if (exactRes.ok) {
      exact = (await exactRes.json()) as LrclibEntry;
      trace.detail.exactBody = exact;
    } else if (exactRes.status !== 404) {
      // 404 = normal no-exact-match signal; anything else is a server error.
      trace.reason = "http_error";
      if (import.meta.env.DEV)
        console.log(`[lyrics] non-404 from /api/get; failing (${Date.now() - start}ms total)`);
      return httpFailure(exactRes);
    }

    // A non-synced exact hit still searches: a synced upload may exist, and its flags can be wrong.
    let results: LrclibEntry[] | null = null;
    if (!exact?.syncedLyrics) {
      let failure: FailedResult | null = null;
      try {
        const searched = await search(
          track,
          artist,
          normalizedTrack,
          durationSecs,
          trace.detail,
          timers,
          cancel,
        );
        if (Array.isArray(searched)) results = searched;
        else failure = searched;
      } catch (err) {
        if (!exact) throw err;
        trace.detail.error = String(err);
      }
      if (failure && !exact) {
        trace.reason = "http_error";
        if (import.meta.env.DEV)
          console.log(
            `[lyrics] search → ${trace.detail.searchStatus}; failing (${Date.now() - start}ms total)`,
          );
        return failure;
      }
    }

    const { result, reason } = selectLyrics(exact, results, normalizedTrack, durationSecs);
    trace.reason = reason;
    return result;
  } catch (err) {
    trace.reason = "threw";
    // plugin-http reports a cancel as "Request cancelled", like a timeout; the log tells
    // them apart.
    trace.detail.error = cancel?.aborted ? "cancelled for newer lookup" : String(err);
    if (import.meta.env.DEV)
      console.log(`[lyrics] fetch threw: ${err} (${Date.now() - start}ms elapsed)`);
    // A network error is worth another attempt; after a timeout or a cancel the next play
    // retries.
    const stopped = cancel?.aborted || timers.some((t) => t.aborted);
    return { status: "failed", retryable: !stopped };
  }
}
