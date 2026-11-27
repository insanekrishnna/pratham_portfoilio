import { Ratelimit } from "@upstash/ratelimit"
import { Redis } from "@upstash/redis"

import {
  rateLimit as memoryRateLimit,
  type RateLimitResult,
  type RateLimitRule,
} from "./memory"

/**
 * Rate limiter backed by Upstash Redis. The counters live outside the
 * function, so the limit holds across every serverless instance, cold
 * start and deploy - the thing the in-memory limiter cannot do.
 *
 * Needs UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN. The
 * KV_REST_API_* names are what Vercel's Upstash integration creates, so
 * either pair works.
 *
 * Without those variables, or if Redis errors or times out, this falls
 * back to the in-memory limiter instead of either blocking every visitor
 * or letting everything through.
 */

const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL
const token =
  process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN

const redis = url && token ? new Redis({ url, token }) : null

// Built once per rule and kept at module scope: Ratelimit keeps a small
// in-memory record of clients it has already blocked, so a client that is
// over the limit is rejected on a warm instance without spending a Redis
// command on it. That only works if the instance outlives the request.
const limiters = new Map<string, Ratelimit>()

function limiterFor(client: Redis, rule: RateLimitRule) {
  let limiter = limiters.get(rule.name)
  if (!limiter) {
    limiter = new Ratelimit({
      redis: client,
      // Sliding window: no double burst across a window boundary.
      limiter: Ratelimit.slidingWindow(rule.limit, `${rule.windowSeconds} s`),
      prefix: `ratelimit:${rule.name}`,
      // Give up on a slow Redis rather than hold the request open.
      timeout: 1500,
      analytics: false,
    })
    limiters.set(rule.name, limiter)
  }
  return limiter
}

let warnedMissing = false

export async function rateLimit(
  rule: RateLimitRule,
  key: string
): Promise<RateLimitResult> {
  if (!redis) {
    if (!warnedMissing && process.env.NODE_ENV === "production") {
      warnedMissing = true
      console.warn(
        "Upstash is not configured; rate limiting is per-instance only. Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN."
      )
    }
    return memoryRateLimit(rule, key)
  }

  try {
    const result = await limiterFor(redis, rule).limit(key)
    // On timeout the library reports success. Ask the local limiter
    // instead of waving the request through.
    if (result.reason === "timeout") return memoryRateLimit(rule, key)

    return {
      ok: result.success,
      limit: result.limit,
      remaining: Math.max(0, result.remaining),
      resetAt: result.reset,
    }
  } catch (error) {
    console.error("Upstash rate limit failed, using in-memory limiter:", error)
    return memoryRateLimit(rule, key)
  }
}
