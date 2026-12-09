import { normalizeName } from "./normalize";
import { parsePlain } from "./parseLrc";

export interface LrclibEntry {
  trackName?: string;
  artistName?: string;
  syncedLyrics?: string | null;
  plainLyrics?: string | null;
  instrumental?: boolean;
  duration?: number;
}

export type RejectedBy = "no_synced" | "duration" | "title" | null;

export type PlainRejectedBy = "no_plain" | "duration" | "title" | null;

export type ExactReason = "exact_synced" | "exact_instrumental" | "exact_empty";

export type SearchReason = "search_matched" | "search_empty" | "gate_rejected";

export type PlainReason = "plain_exact" | "plain_search";

export type LookupReason =
  ExactReason | SearchReason | PlainReason | "instrumental_overridden" | "http_error" | "threw";

// The gate's title and duration rules, shared by the synced and plain gates so they can't drift.
function matchRejection(
  entry: LrclibEntry,
  normalizedTrack: string,
  durationSecs: number,
): "duration" | "title" | null {
  if (!entry.trackName) return "title";
  if (Math.abs((entry.duration ?? 0) - durationSecs) > 2) return "duration";
  if (normalizeName(entry.trackName) !== normalizedTrack) return "title";
  return null;
}

// This is the search gate itself: a candidate is accepted iff this returns null.
// A missing trackName counts as a title failure (not a match, not a throw).
export function rejectedBy(
  entry: LrclibEntry,
  normalizedTrack: string,
  durationSecs: number,
): RejectedBy {
  if (!entry.trackName) return "title";
  if (!entry.syncedLyrics) return "no_synced";
  return matchRejection(entry, normalizedTrack, durationSecs);
}

// The same gate with only the synced requirement swapped for plain lyrics.
// Text that parses to no lines (only labels like "[Instrumental]", or whitespace) is not plain.
export function plainRejectedBy(
  entry: LrclibEntry,
  normalizedTrack: string,
  durationSecs: number,
): PlainRejectedBy {
  if (!entry.trackName) return "title";
  if (!entry.plainLyrics || parsePlain(entry.plainLyrics).length === 0) return "no_plain";
  return matchRejection(entry, normalizedTrack, durationSecs);
}

export function searchReason(rejections: RejectedBy[]): SearchReason {
  if (!rejections.length) return "search_empty";
  return rejections.includes(null) ? "search_matched" : "gate_rejected";
}
