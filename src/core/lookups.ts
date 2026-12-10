import type { LyricsResult } from "../lyrics/fetchLyrics";
import { lyricsOnlyEntry } from "../lyrics/cacheEntry";
import { buildCacheKey } from "../lyrics/normalize";
import { retryDelay } from "../lyrics/retryPolicy";
import type { LyraAdapters, TrackRequest } from "./adapters";

// LRCLIB is a free community service: a burst of skips must not become a burst of requests.
// Skipped songs keep at most this many lookups running; the song playing now gets one more.
export const MAX_LOOKUPS = 3;

// Dropped: never sent, because its track was gone by the time a slot freed; the next play
// looks it up again.
export type LookupOutcome = LyricsResult | { status: "dropped" };

export interface LookupPool {
  // key is the trackKey: a request for a key already running or waiting joins it.
  request(key: string, req: TrackRequest): Promise<LookupOutcome>;
}

interface Job {
  key: string;
  req: TrackRequest;
  done: Promise<LookupOutcome>;
  resolve: (outcome: LookupOutcome) => void;
  cancel: AbortController;
}

const DROPPED: LookupOutcome = { status: "dropped" };

function newJob(key: string, req: TrackRequest): Job {
  let resolve: (outcome: LookupOutcome) => void = () => {};
  const done = new Promise<LookupOutcome>((r) => (resolve = r));
  return { key, req, done, resolve, cancel: new AbortController() };
}

// Lookups run to the end even after their track changes, so a slow LRCLIB answer is cached
// for the next play. Only the result shown depends on the current track, and that is the
// caller's check; translation is too, so a gone track never reaches Ollama.
export function createLookupPool(
  deps: Pick<LyraAdapters, "fetchLyrics" | "cache" | "clock"> & {
    isCurrent: (key: string) => boolean;
    onRetrying: (key: string) => void;
  },
): LookupPool {
  const { fetchLyrics, cache, clock, isCurrent, onRetrying } = deps;
  // Running or waiting, by trackKey, for joining. A cancelled job leaves at once, so the
  // next play starts a fresh request instead of joining one that is about to fail.
  const joinable = new Map<string, Job>();
  // In start order, so the oldest skipped lookup is the first to give way.
  const running = new Set<Job>();
  // One slot, for requests that aren't the current song's: a newer one replaces it.
  let waiting: Job | null = null;
  // The newest trackKey asked for under each cache key, e.g. after Spotify corrects a
  // Crossfade-trimmed duration. Only its result may be cached, so a lookup made with the
  // wrong duration can't save another version of the song.
  const newestKey = new Map<string, string>();

  const sleep = (ms: number) => new Promise<void>((resolve) => clock.setTimeout(resolve, ms));

  async function attempt({ key, req, cancel }: Job): Promise<LyricsResult> {
    let result = await fetchLyrics(req, cancel.signal);
    for (let retries = 0; result.status === "failed" && result.retryable; retries++) {
      // A gone track finishes its attempt but starts no more.
      if (!isCurrent(key)) break;
      const delay = retryDelay(retries, result.retryAfterMs);
      if (delay === null) break;
      onRetrying(key);
      await sleep(delay);
      if (!isCurrent(key)) break;
      result = await fetchLyrics(req, cancel.signal);
    }
    return result;
  }

  // Saved before the job resolves, so the caller's translated entry always lands after it.
  async function save({ key, req }: Job, result: LyricsResult): Promise<void> {
    if (result.status !== "synced" && result.status !== "plain") return;
    if (result.lines.length === 0) return;
    const ckey = buildCacheKey(req.track, req.artist);
    if (newestKey.get(ckey) !== key) return;
    await cache.add(ckey, lyricsOnlyEntry(result.lines, result.status === "plain"));
  }

  async function run(job: Job): Promise<LyricsResult> {
    try {
      const result = await attempt(job);
      await save(job, result);
      return result;
    } catch {
      return { status: "failed", retryable: false };
    }
  }

  function leave(job: Job): void {
    if (joinable.get(job.key) === job) joinable.delete(job.key);
  }

  function start(job: Job): void {
    running.add(job);
    void run(job).then((result) => {
      running.delete(job);
      leave(job);
      job.resolve(result);
      startWaiting();
    });
  }

  function startWaiting(): void {
    if (!waiting || running.size >= MAX_LOOKUPS) return;
    const next = waiting;
    waiting = null;
    if (isCurrent(next.key)) {
      start(next);
    } else {
      leave(next);
      next.resolve(DROPPED);
    }
  }

  // The current song never waits behind skipped ones; to keep LRCLIB's load bounded, the
  // oldest skipped lookups give way instead (the next play of that song looks it up again).
  function makeRoomForCurrent(): void {
    const skipped = [...running].filter((job) => !isCurrent(job.key));
    for (const job of skipped.slice(0, Math.max(0, skipped.length - MAX_LOOKUPS))) {
      running.delete(job);
      leave(job);
      job.cancel.abort();
    }
  }

  return {
    request(key, req) {
      newestKey.set(buildCacheKey(req.track, req.artist), key);
      const current = isCurrent(key);
      if (current) makeRoomForCurrent();

      const existing = joinable.get(key);
      if (existing) {
        // Playing a song whose request was waiting starts it now.
        if (current && existing === waiting) {
          waiting = null;
          start(existing);
        }
        return existing.done;
      }

      const job = newJob(key, req);
      joinable.set(key, job);
      if (current || running.size < MAX_LOOKUPS) {
        start(job);
      } else {
        if (waiting) {
          leave(waiting);
          waiting.resolve(DROPPED);
        }
        waiting = job;
      }
      return job.done;
    },
  };
}
