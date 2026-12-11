// Test fakes for the core's adapters. Not imported by app code.
import type { LyricsResult } from "../lyrics/fetchLyrics";
import type { CachedEntry } from "../lyrics/cacheEntry";
import type { CallModel, ModelPrompt } from "../lyrics/translate";
import type { Clock, LyricCache, PlayerControl, TrackRequest } from "./adapters";

// Lets pending promise callbacks run; a macrotask comes after every queued microtask.
export const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export interface FakeClock extends Clock {
  // Moves time forward, firing due timers in order and settling after each.
  advance(ms: number): Promise<void>;
}

export function fakeClock(): FakeClock {
  let now = 0;
  let nextId = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();

  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return () => timers.delete(id);
    },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        await settle();
        let due: [number, { at: number; fn: () => void }] | null = null;
        for (const entry of timers) {
          if (entry[1].at <= end && (due === null || entry[1].at < due[1].at)) due = entry;
        }
        if (due === null) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
      await settle();
    },
  };
}

interface Call {
  req: TrackRequest;
  open: boolean;
  cancelled: boolean;
  resolve: (result: LyricsResult) => void;
}

// Each request waits until the test answers it, so "slow" is just answering later.
// A cancel ends it the way fetchLyrics does: a final failure.
export function fakeLrclib() {
  const calls: Call[] = [];
  return {
    calls,
    fetchLyrics: (req: TrackRequest, cancel: AbortSignal) =>
      new Promise<LyricsResult>((resolve) => {
        const call: Call = { req, open: true, cancelled: false, resolve };
        calls.push(call);
        cancel.addEventListener("abort", () => {
          if (!call.open) return;
          call.open = false;
          call.cancelled = true;
          resolve({ status: "failed", retryable: false });
        });
      }),
    callsFor: (track: string) => calls.filter((c) => c.req.track === track).length,
    cancelledFor: (track: string) =>
      calls.filter((c) => c.req.track === track && c.cancelled).length,
    // Answers the oldest open request for the track.
    answer(track: string, result: LyricsResult): void {
      const call = calls.find((c) => c.open && c.req.track === track);
      if (!call) throw new Error(`no open LRCLIB request for ${track}`);
      call.open = false;
      call.resolve(result);
    },
  };
}

// Stores copies, as SQLite would, so a test can't pass by sharing an object with the core.
export function fakeCache(): LyricCache & { entries: Map<string, CachedEntry> } {
  const entries = new Map<string, CachedEntry>();
  const copy = (entry: CachedEntry) => JSON.parse(JSON.stringify(entry)) as CachedEntry;
  return {
    entries,
    get: async (key) => {
      const entry = entries.get(key);
      return entry ? copy(entry) : null;
    },
    set: async (key, entry) => {
      entries.set(key, copy(entry));
    },
    add: async (key, entry) => {
      if (!entries.has(key)) entries.set(key, copy(entry));
    },
    delete: async (key) => {
      entries.delete(key);
    },
  };
}

const NUMBERED = "Translate only these numbered lines:\n";

const requestedIds = (prompt: ModelPrompt): number[] =>
  [...(prompt.user.split(NUMBERED)[1] ?? "").matchAll(/^\[\[(\d+)\]\]/gm)].map((m) => Number(m[1]));

// Answers every numbered line with answer(id), "T:<id>" by default. hold() makes calls wait
// until releaseOne(); down makes them fail like Ollama being off. An abort fails the call.
export function fakeModel() {
  const prompts: ModelPrompt[] = [];
  const held: (() => void)[] = [];
  const model = {
    prompts,
    holding: false,
    down: false,
    aborts: 0,
    answer: (id: number) => `T:${id}`,
    callModel: ((prompt, signal) =>
      new Promise<string>((resolve, reject) => {
        prompts.push(prompt);
        const reply = () => {
          if (model.down) reject(new Error("Ollama down"));
          else
            resolve(
              requestedIds(prompt)
                .map((id) => `[[${id}]] ${model.answer(id)}`)
                .join("\n"),
            );
        };
        signal?.addEventListener("abort", () => {
          model.aborts++;
          reject(new Error("aborted"));
        });
        if (model.holding) held.push(reply);
        else reply();
      })) as CallModel,
    hold() {
      model.holding = true;
    },
    releaseOne() {
      const reply = held.shift();
      if (!reply) throw new Error("no held model call");
      reply();
    },
  };
  return model;
}

// Records every control. Controls settle at once unless hold() was called; then they wait
// for settleAll() or failAll() (Spotify refusing, or closed).
export function fakePlayer() {
  const sent: PlayerControl[] = [];
  const pending: { resolve: () => void; reject: (err: Error) => void }[] = [];
  const player = {
    sent,
    holding: false,
    control: (c: PlayerControl) => {
      sent.push(c);
      if (!player.holding) return Promise.resolve();
      return new Promise<void>((resolve, reject) => pending.push({ resolve, reject }));
    },
    hold() {
      player.holding = true;
    },
    settleAll() {
      for (const p of pending.splice(0)) p.resolve();
    },
    failAll() {
      for (const p of pending.splice(0)) p.reject(new Error("Spotify not running"));
    },
  };
  return player;
}
