/**
 * Zero-dependency rate limiter: a fixed-window counter held in process memory.
 *
 * LIMITS - read these before relying on this alone on Vercel:
 *
 *  1. The counters live in one function instance. Vercel runs as many
 *     instances as traffic needs and each has its own Map, so the real
 *     ceiling is `limit x live instances`, not `limit`. A flood is exactly
 *     when instances multiply, so this is weakest when it matters most.
 *  2. The Map is wiped on every cold start and every deploy, which resets
 *     everyone's count.
 *  3. Fixed windows allow a burst of up to 2x the limit across a window
 *     boundary (the end of one window plus the start of the next).
 *  4. It runs inside the function, so a blocked request is still a billed
 *     invocation. It protects SMTP and the GitHub token, not the Vercel
 *     quota - only a Vercel Firewall rule stops requests before they bill.
 *
 * It is still worth having: it costs nothing, it stops a single client
 * hammering a warm instance, and `./upstash` falls back to it when Redis
 * is unreachable or not configured.
 */

export type RateLimitRule = {
  /** Namespaces the counters, so each route gets its own budget. */
  name: string
  /** Requests allowed per window. */
  limit: number
  windowSeconds: number
}

export type RateLimitResult = {
  ok: boolean
  limit: number
  remaining: number
  /** Epoch milliseconds at which the client may try again. */
  resetAt: number
}

type Bucket = { count: number; resetAt: number }

/** Hard cap on tracked clients so a flood of unique IPs cannot grow memory. */
const MAX_BUCKETS = 10_000

const buckets = new Map<string, Bucket>()

function evict(now: number) {
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key)
  }
  // Still full of live buckets: drop the oldest. Map iterates in insertion
  // order, so the first keys are the ones that have been around longest.
  for (const key of buckets.keys()) {
    if (buckets.size < MAX_BUCKETS) break
    buckets.delete(key)
  }
}

/** Async only so it is a drop-in swap for the Upstash limiter. */
export async function rateLimit(
  rule: RateLimitRule,
  key: string
): Promise<RateLimitResult> {
  const now = Date.now()
  const id = `${rule.name}:${key}`
  let bucket = buckets.get(id)

  if (!bucket || bucket.resetAt <= now) {
    if (buckets.size >= MAX_BUCKETS) evict(now)
    bucket = { count: 0, resetAt: now + rule.windowSeconds * 1000 }
    buckets.set(id, bucket)
  }

  bucket.count += 1

  return {
    ok: bucket.count <= rule.limit,
    limit: rule.limit,
    remaining: Math.max(0, rule.limit - bucket.count),
    resetAt: bucket.resetAt,
  }
}
