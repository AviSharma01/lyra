import { describe, it, expect, vi, beforeEach } from "vitest";
import { fetch } from "@tauri-apps/plugin-http";
import { fetchLyrics } from "./fetchLyrics";
import { fixtures } from "./fixtures/lrclib";

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));
vi.mock("./lookupLog", () => ({ writeLookupLog: vi.fn() }));

type Reply = Response | DOMException;

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200 });
const status = (code: number, headers: Record<string, string> = {}) =>
  new Response(null, { status: code, headers });
const timeout = () =>
  new DOMException("The operation timed out.", "TimeoutError");

// Routes /api/get and /api/search to canned replies; anything but a Response is thrown.
function lrclib(exact: Reply, search: Reply): void {
  vi.mocked(fetch).mockImplementation(async (input) => {
    const reply = String(input).includes("/api/get") ? exact : search;
    if (!(reply instanceof Response)) throw reply;
    return reply;
  });
}

const { track, durationMs } = fixtures.besameMucho;
const run = () => fetchLyrics(track, "Consuelo Velázquez", "", durationMs);

beforeEach(() => {
  vi.mocked(fetch).mockReset();
});

describe("fetchLyrics: timeouts", () => {
  it("every request carries an abort signal", async () => {
    lrclib(json(fixtures.besameMucho.exact), json(fixtures.besameMucho.search));
    await run();
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2);
    for (const [, init] of vi.mocked(fetch).mock.calls) {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it("a timed-out search after a plain exact hit still returns plain", async () => {
    lrclib(json(fixtures.besameMucho.exact), timeout());
    const result = await run();
    expect(result.status).toBe("plain");
    expect(result.status === "plain" && result.lines[0]?.text).toBe(
      "exact plain",
    );
  });

  it("a timed-out search after a 404 is a retryable failure", async () => {
    lrclib(status(404), timeout());
    expect(await run()).toEqual({ status: "failed", retryable: true });
  });

  it("a timed-out exact request is a retryable failure", async () => {
    lrclib(timeout(), json([]));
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
