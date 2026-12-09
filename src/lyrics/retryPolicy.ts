// LRCLIB is a free community service: never more retries, or shorter waits, than this.
const RETRY_DELAYS_MS = [2000, 5000, 15000];
const RETRY_AFTER_CAP_MS = 30000;

export function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

// Retry-After is either delay-seconds or an HTTP-date; anything else is ignored.
// HTTP-dates end in GMT, which keeps Date.parse from reading "-5" as a year.
export function parseRetryAfter(
  header: string | null,
  now: number,
): number | undefined {
  if (header === null) return undefined;
  const value = header.trim();
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  if (!value.endsWith("GMT")) return undefined;
  const date = Date.parse(value);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - now);
}

// null means give up. The server's Retry-After can lengthen a wait, never shorten it.
export function retryDelay(
  retriesSoFar: number,
  retryAfterMs?: number,
): number | null {
  const scheduled = RETRY_DELAYS_MS[retriesSoFar];
  if (scheduled === undefined) return null;
  return Math.min(Math.max(scheduled, retryAfterMs ?? 0), RETRY_AFTER_CAP_MS);
}
