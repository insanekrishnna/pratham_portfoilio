import { siteUrl } from "@/lib/content/site"
import type { RateLimitResult } from "@/lib/rate-limit/memory"

/** Request helpers shared by the API routes. */

/**
 * The key a client is rate limited under: its IP, with IPv6 collapsed to
 * the /64 network. One IPv6 subscriber is handed a whole /64, so limiting
 * the full address would let a single machine rotate through 2^64 of them.
 *
 * Vercel overwrites these headers at its edge, so a client cannot forge
 * them there. Behind any other proxy, check which header it sets and
 * trust only that one.
 */
export function clientKey(request: Request): string {
  const headers = request.headers
  const raw =
    headers.get("x-vercel-forwarded-for") ??
    headers.get("x-real-ip") ??
    headers.get("x-forwarded-for") ??
    ""
  const ip = raw.split(",")[0].trim().toLowerCase()
  if (!ip) return "unknown"
  if (!ip.includes(":")) return ip

  // IPv4 carried in IPv6 form (::ffff:203.0.113.7) is still one IPv4 client.
  const mapped = ip.match(/(\d{1,3}(?:\.\d{1,3}){3})$/)
  if (mapped) return mapped[1]

  const [head, tail] = ip.split("::")
  const left = head ? head.split(":") : []
  const right = tail ? tail.split(":") : []
  const groups =
    tail === undefined
      ? left
      : [
          ...left,
          ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"),
          ...right,
        ]

  const network = groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ""))
    .join(":")
  return `${network}::/64`
}

function hostOf(value: string | null | undefined): string | null {
  if (!value) return null
  try {
    return new URL(value.includes("://") ? value : `https://${value}`).host
  } catch {
    return null
  }
}

/**
 * True when the browser says the request was made by a page on this site.
 *
 * Allowed hosts are the one the request arrived on (so previews and
 * localhost work with no config), the canonical site URL and its www/apex
 * twin, and anything listed in ALLOWED_ORIGINS (comma separated).
 *
 * This stops other sites embedding the endpoint and turns away clients
 * that send no browser headers. It is not authentication: a script can
 * send any Origin or Referer it likes, which is why the rate limit runs
 * as well.
 */
export function isOwnSiteRequest(request: Request): boolean {
  const allowed = new Set<string>()
  const allow = (value: string | null | undefined) => {
    const host = hostOf(value)
    if (!host) return
    allowed.add(host)
    allowed.add(host.startsWith("www.") ? host.slice(4) : `www.${host}`)
  }

  allow(siteUrl)
  for (const entry of (process.env.ALLOWED_ORIGINS ?? "").split(",")) {
    allow(entry.trim())
  }
  const ownHost = hostOf(request.url)
  if (ownHost) allowed.add(ownHost)
  const forwardedHost = hostOf(request.headers.get("x-forwarded-host"))
  if (forwardedHost) allowed.add(forwardedHost)

  // Origin is the authoritative one when present. Same-origin GETs do not
  // send it, so fall through to Referer, then to the fetch metadata header
  // for browsers configured to send no Referer at all.
  const origin = request.headers.get("origin")
  if (origin) return allowed.has(hostOf(origin) ?? "")

  const referer = request.headers.get("referer")
  if (referer) return allowed.has(hostOf(referer) ?? "")

  return request.headers.get("sec-fetch-site") === "same-origin"
}

/** Headers for a 429, and for telling well-behaved clients their budget. */
export function rateLimitHeaders(result: RateLimitResult) {
  const retryAfter = Math.max(
    1,
    Math.ceil((result.resetAt - Date.now()) / 1000)
  )
  return {
    "Retry-After": String(retryAfter),
    "X-RateLimit-Limit": String(result.limit),
    "X-RateLimit-Remaining": String(result.remaining),
    "X-RateLimit-Reset": String(Math.ceil(result.resetAt / 1000)),
    // A refusal must never be stored and replayed to the next visitor.
    "Cache-Control": "private, no-store",
  }
}
