import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fetch } from "@tauri-apps/plugin-http";
import { fetchLyrics } from "./fetchLyrics";
import { writeLookupLog } from "./lookupLog";
import { fixtures } from "./fixtures/lrclib";

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));
vi.mock("./lookupLog", () => ({ writeLookupLog: vi.fn() }));

const TIMEOUT = Symbol("timeout");
type Reply = Response | Error | typeof TIMEOUT;

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const status = (code: number, headers: Record<string, string> = {}) =>
  new Response(null, { status: code, headers });
const timeout = (): Reply => TIMEOUT;
const networkError = () => new Error("error sending request for url");

// The request timers, made controllable so a test can fire one.
const timers = new Map<AbortSignal, AbortController>();

// Routes /api/get and /api/search to canned replies. A timeout fires the request's own
// timer and then fails the way plugin-http does; an Error is thrown as is.
function lrclib(exact: Reply, search: Reply): void {
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const reply = String(input).includes("/api/get") ? exact : search;
    if (reply === TIMEOUT) {
      if (init?.signal) timers.get(init.signal)?.abort();
      throw new Error("Request cancelled");
    }
    if (reply instanceof Error) throw reply;
    return reply;
  });
}

const { track, durationMs } = fixtures.besameMucho;
const run = () => fetchLyrics(track, "Consuelo Velázquez", "", durationMs);

beforeEach(() => {
  vi.mocked(fetch).mockReset();
  timers.clear();
  vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
    const controller = new AbortController();
    timers.set(controller.signal, controller);
    return controller.signal;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("fetchLyrics: timeouts", () => {
  it("every request carries its own 120 s timeout", async () => {
    lrclib(json(fixtures.besameMucho.exact), json(fixtures.besameMucho.search));
    await run();
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2);
    for (const [, init] of vi.mocked(fetch).mock.calls) {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    }
    expect(vi.mocked(AbortSignal.timeout).mock.calls).toEqual([[120_000], [120_000]]);
  });

  it("a timed-out search after a plain exact hit still returns plain", async () => {
    lrclib(json(fixtures.besameMucho.exact), timeout());
    const result = await run();
    expect(result.status).toBe("plain");
    expect(result.status === "plain" && result.lines[0]?.text).toBe("exact plain");
  });

  it("a timed-out search after a 404 is a final failure", async () => {
    lrclib(status(404), timeout());
    expect(await run()).toEqual({ status: "failed", retryable: false });
  });

  it("a timed-out exact request is a final failure", async () => {
    lrclib(timeout(), json([]));
    expect(await run()).toEqual({ status: "failed", retryable: false });
  });

  it("a cancelled lookup is a final failure", async () => {
    const cancel = new AbortController();
    // The cancel must reach the request itself, or the request answers normally.
    vi.mocked(fetch).mockImplementation(async (_input, init) => {
      cancel.abort();
      if (init?.signal?.aborted) throw new Error("Request cancelled");
      return json(fixtures.besameMucho.exact);
    });
    const result = await fetchLyrics(track, "Consuelo Velázquez", "", durationMs, cancel.signal);
    expect(result).toEqual({ status: "failed", retryable: false });
    expect(vi.mocked(writeLookupLog).mock.lastCall?.[0].trace.detail.error).toBe(
      "cancelled for newer lookup",
    );
  });

  it("a network error is retryable", async () => {
    lrclib(networkError(), json([]));
    expect(await run()).toEqual({ status: "failed", retryable: true });
  });
});

describe("fetchLyrics: failure classification", () => {
  it("an exact 503 is retryable and carries Retry-After", async () => {
    lrclib(status(503, { "Retry-After": "5" }), json([]));
    expect(await run()).toEqual({
      status: "failed",
      retryable: true,
      retryAfterMs: 5000,
    });
  });

  it("an exact 400 is final", async () => {
    lrclib(status(400), json([]));
    expect(await run()).toMatchObject({ status: "failed", retryable: false });
  });

  it("a search 429 after a 404 is retryable", async () => {
    lrclib(status(404), status(429));
    expect(await run()).toMatchObject({ status: "failed", retryable: true });
  });

  it("a search 503 after a plain exact hit still returns plain", async () => {
    lrclib(json(fixtures.besameMucho.exact), status(503));
    expect((await run()).status).toBe("plain");
  });
});
