/**
 * Lightweight sliding-window rate limiter per user/IP (in-memory per edge/serverless instance).
 * Pairs with Vercel WAF / Upstash Redis for multi-region production traffic.
 */

const BUCKETS = new Map<string, number[]>();

export function checkRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number,
): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const cutoff = now - windowMs;
  const list = (BUCKETS.get(key) ?? []).filter((ts) => ts > cutoff);

  if (list.length >= maxRequests) {
    const oldest = list[0] ?? now;
    const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    BUCKETS.set(key, list);
    return { allowed: false, retryAfterSec };
  }

  list.push(now);
  BUCKETS.set(key, list);

  // Prevent unbounded map growth
  if (BUCKETS.size > 5000) {
    for (const [k, v] of BUCKETS.entries()) {
      if (v.length === 0 || (v[v.length - 1] ?? 0) <= cutoff) {
        BUCKETS.delete(k);
      }
    }
  }

  return { allowed: true, retryAfterSec: 0 };
}
