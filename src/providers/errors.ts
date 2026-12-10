/** Chyba poskytovatele pošty. `retryAfterSec` = kdy to zkusit znovu (HTTP 429/503 s Retry-After). */
export class ProviderError extends Error {
  constructor(message: string, readonly retryAfterSec?: number) { super(message); }
}

/** Retry-After může být počet sekund nebo HTTP datum. */
export function parseRetryAfter(v: string | null | undefined, now = Date.now()): number | undefined {
  if (!v) return undefined;
  const n = Number(v);
  if (Number.isFinite(n) && n >= 0) return Math.ceil(n);
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, Math.ceil((t - now) / 1000)) : undefined;
}
