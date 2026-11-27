import { NextResponse } from "next/server"

import { clientKey, isOwnSiteRequest, rateLimitHeaders } from "@/lib/api-guard"
// Upstash version. For the zero-dependency version change this one import
// to "@/lib/rate-limit/memory" - same signature, nothing else changes.
// Read the limits at the top of that file first.
import { rateLimit } from "@/lib/rate-limit/upstash"

const GITHUB_API = "https://api.github.com/graphql"
const DEFAULT_USER = "insanekrishnna"

const RATE_LIMIT = { name: "github", limit: 60, windowSeconds: 60 * 60 }

// Refusals must not be stored by the CDN and replayed to real visitors.
const NO_STORE = { "Cache-Control": "private, no-store" }

export async function GET(request: Request) {
  // Cheapest check first: no Redis call, no GitHub call. This only runs
  // on a CDN miss - a cached copy is served by Vercel's edge without
  // invoking the function at all, whoever asks for it.
  if (!isOwnSiteRequest(request)) {
    return NextResponse.json(
      { error: "Forbidden." },
      { status: 403, headers: NO_STORE }
    )
  }

  const limit = await rateLimit(RATE_LIMIT, clientKey(request))
  if (!limit.ok) {
    return NextResponse.json(
      { error: "Too many requests. Try again later." },
      { status: 429, headers: rateLimitHeaders(limit) }
    )
  }

  const token =
    process.env.GITHUB_TOKEN || process.env.NEXT_PUBLIC_GITHUB_TOKEN
  const login = process.env.GITHUB_USERNAME || DEFAULT_USER

  if (!token) {
    return NextResponse.json(
      { error: "GitHub token not configured." },
      { status: 500, headers: NO_STORE }
    )
  }

  // No from/to on purpose. Passing them meant sending `new Date()` as a
  // UTC instant, so before 05:30 IST the window ended on *yesterday* and
  // today's contributions were dropped. Omitting the range makes GitHub
  // use its own trailing year in the account's timezone - the identical
  // window github.com/<login> renders, so the totals always agree.
  const query = `
    query($login: String!) {
      user(login: $login) {
        contributionsCollection {
          contributionCalendar {
            totalContributions
            weeks {
              contributionDays {
                date
                contributionCount
                contributionLevel
              }
            }
          }
        }
      }
    }
  `

  const res = await fetch(GITHUB_API, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ query, variables: { login } }),
    // Next would otherwise be free to memoise this; the CDN header below
    // is what controls freshness, so keep the upstream call uncached.
    cache: "no-store",
  })

  if (!res.ok) {
    const text = await res.text()
    return NextResponse.json(
      { error: "GitHub request failed.", detail: text },
      { status: 502, headers: NO_STORE }
    )
  }

  const json = await res.json()
  if (json.errors) {
    return NextResponse.json(
      { error: "GitHub query error.", detail: json.errors },
      { status: 502, headers: NO_STORE }
    )
  }

  const calendar =
    json?.data?.user?.contributionsCollection?.contributionCalendar

  if (!calendar) {
    return NextResponse.json(
      { error: "No GitHub contribution data found." },
      { status: 404, headers: NO_STORE }
    )
  }

  return NextResponse.json(
    {
      totalContributions: calendar.totalContributions,
      weeks: calendar.weeks,
    },
    {
      headers: {
        // 5 minutes at the CDN; `max-age=0` keeps browsers from holding
        // their own copy, so a reload is never older than that window.
        "Cache-Control":
          "public, max-age=0, s-maxage=300, stale-while-revalidate=600",
      },
    }
  )
}
