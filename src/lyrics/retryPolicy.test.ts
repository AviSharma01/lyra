import { describe, it, expect } from "vitest";
import { isRetryableStatus, parseRetryAfter, retryDelay } from "./retryPolicy";

describe("isRetryableStatus", () => {
  it("retries 429 and 5xx", () => {
    for (const s of [429, 500, 502, 503, 504])
      expect(isRetryableStatus(s)).toBe(true);
  });

  it("treats other statuses as final", () => {
    for (const s of [400, 401, 403, 404, 422])
      expect(isRetryableStatus(s)).toBe(false);
  });
});

describe("parseRetryAfter", () => {
  const now = Date.parse("2026-12-09T12:00:00Z");

  it("reads delay-seconds", () => {
    expect(parseRetryAfter("10", now)).toBe(10000);
    expect(parseRetryAfter(" 0 ", now)).toBe(0);
  });

  it("reads an HTTP-date relative to now", () => {
    expect(parseRetryAfter("Wed, 09 Dec 2026 12:00:20 GMT", now)).toBe(20000);
  });

  it("clamps a past date to zero", () => {
    expect(parseRetryAfter("Wed, 09 Dec 2026 11:00:00 GMT", now)).toBe(0);
  });

  it("ignores missing, empty and garbage values", () => {
    expect(parseRetryAfter(null, now)).toBeUndefined();
    expect(parseRetryAfter("", now)).toBeUndefined();
    expect(parseRetryAfter("soon", now)).toBeUndefined();
    expect(parseRetryAfter("-5", now)).toBeUndefined();
  });
});

describe("retryDelay", () => {
  it("waits 2 s, 5 s, then 15 s", () => {
    expect([0, 1, 2].map((n) => retryDelay(n))).toEqual([2000, 5000, 15000]);
  });

  it("gives up after 3 retries", () => {
    expect(retryDelay(3)).toBeNull();
    expect(retryDelay(3, 1000)).toBeNull();
  });

  it("honours a longer Retry-After", () => {
    expect(retryDelay(0, 10000)).toBe(10000);
  });

  it("never waits less than the schedule", () => {
    expect(retryDelay(1, 1000)).toBe(5000);
    expect(retryDelay(2, 0)).toBe(15000);
  });

  it("caps Retry-After at 30 s", () => {
    expect(retryDelay(0, 120000)).toBe(30000);
  });
});
