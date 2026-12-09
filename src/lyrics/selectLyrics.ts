import { parseLrc, parsePlain } from "./parseLrc";
import {
  plainRejectedBy,
  rejectedBy,
  searchReason,
  type LookupReason,
  type LrclibEntry,
} from "./classify";
import type { LyricsResult } from "./fetchLyrics";

export interface Selection {
  result: LyricsResult;
  reason: LookupReason;
}

// Ties keep the earlier candidate, i.e. LRCLIB's own ranking.
function closest(candidates: LrclibEntry[], durationSecs: number): LrclibEntry {
  return candidates.reduce((a, b) =>
    Math.abs((a.duration ?? 0) - durationSecs) <= Math.abs((b.duration ?? 0) - durationSecs)
      ? a
      : b,
  );
}

// exact: the /api/get hit, null on 404. search: /api/search results, null when not run or failed.
// Order: synced > plain > instrumental > none; the exact hit wins within each tier.
// LRCLIB's instrumental flag is sometimes wrong, so any qualifying lyrics beat it.
export function selectLyrics(
  exact: LrclibEntry | null,
  search: LrclibEntry[] | null,
  normalizedTrack: string,
  durationSecs: number,
): Selection {
  const overridden = (reason: LookupReason): LookupReason =>
    exact?.instrumental ? "instrumental_overridden" : reason;
  const results = search ?? [];

  if (exact?.syncedLyrics) {
    return {
      result: { status: "synced", lines: parseLrc(exact.syncedLyrics) },
      reason: overridden("exact_synced"),
    };
  }

  const syncedCandidates = results.filter(
    (r) => rejectedBy(r, normalizedTrack, durationSecs) === null,
  );
  if (syncedCandidates.length) {
    const best = closest(syncedCandidates, durationSecs);
    return {
      result: { status: "synced", lines: parseLrc(best.syncedLyrics ?? "") },
      reason: overridden("search_matched"),
    };
  }

  const exactPlain = parsePlain(exact?.plainLyrics ?? "");
  if (exactPlain.length) {
    return { result: { status: "plain", lines: exactPlain }, reason: overridden("plain_exact") };
  }

  const plainCandidates = results.filter(
    (r) => plainRejectedBy(r, normalizedTrack, durationSecs) === null,
  );
  if (plainCandidates.length) {
    const best = closest(plainCandidates, durationSecs);
    return {
      result: { status: "plain", lines: parsePlain(best.plainLyrics ?? "") },
      reason: overridden("plain_search"),
    };
  }

  if (exact?.instrumental) {
    return { result: { status: "instrumental" }, reason: "exact_instrumental" };
  }

  if (search === null) return { result: { status: "none" }, reason: "exact_empty" };
  return {
    result: { status: "none" },
    reason: searchReason(search.map((r) => rejectedBy(r, normalizedTrack, durationSecs))),
  };
}
