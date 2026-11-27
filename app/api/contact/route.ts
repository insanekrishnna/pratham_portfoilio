import { NextResponse } from "next/server"
import nodemailer from "nodemailer"

import { clientKey, rateLimitHeaders } from "@/lib/api-guard"
// Upstash version. For the zero-dependency version change this one import
// to "@/lib/rate-limit/memory" - same signature, nothing else changes.
// Read the limits at the top of that file first.
import { rateLimit } from "@/lib/rate-limit/upstash"

const RATE_LIMIT = { name: "contact", limit: 5, windowSeconds: 60 * 60 }

const MAX_NAME = 100
const MAX_EMAIL = 254
const MAX_MESSAGE = 2000
const MIN_MESSAGE = 10
// Room for the three fields at their caps in multi-byte text, plus JSON
// overhead. Anything larger is not a contact form submission.
const MAX_BODY_BYTES = 16 * 1024

/**
 * Honeypot. The form renders this input hidden from people, so only a bot
 * filling in every field gives it a value. Keep the name in sync with
 * components/contact/contact-form.tsx.
 */
const HONEYPOT_FIELD = "referral_code"

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char])
}

/** A missing field reads as empty; a non-string one is invalid (null). */
function readString(value: unknown): string | null {
  if (value === undefined || value === null) return ""
  return typeof value === "string" ? value.trim() : null
}

function badRequest(error: string, status = 400) {
  return NextResponse.json({ error }, { status })
}

export async function POST(request: Request) {
  // First, before the body is read or parsed, so a flood costs as little
  // as possible. Every attempt counts, valid or not.
  const limit = await rateLimit(RATE_LIMIT, clientKey(request))
  if (!limit.ok) {
    return NextResponse.json(
      { error: "Too many messages. Try again later." },
      { status: 429, headers: rateLimitHeaders(limit) }
    )
  }

  if (Number(request.headers.get("content-length") || 0) > MAX_BODY_BYTES) {
    return badRequest("Message is too large.", 413)
  }

  let data: Record<string, unknown>
  try {
    const raw = await request.text()
    // Content-Length can be absent or wrong, so measure what arrived.
    if (Buffer.byteLength(raw) > MAX_BODY_BYTES) {
      return badRequest("Message is too large.", 413)
    }
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return badRequest("Invalid request payload.")
    }
    data = parsed as Record<string, unknown>
  } catch {
    return badRequest("Invalid request payload.")
  }

  // Report success so the bot has nothing to adapt to, and send nothing.
  if (data[HONEYPOT_FIELD]) {
    return NextResponse.json({ ok: true })
  }

  const name = readString(data.name)
  const email = readString(data.email)
  const message = readString(data.message)

  if (name === null || email === null || message === null) {
    return badRequest("Invalid request payload.")
  }

  // Name is optional - the form does not ask for one - but capped if sent.
  if (name.length > MAX_NAME) {
    return badRequest(`Name must be ${MAX_NAME} characters or fewer.`)
  }

  // Length before the regex, so the pattern never runs on a huge string.
  if (!email || email.length > MAX_EMAIL || !EMAIL_RE.test(email)) {
    return badRequest("Enter a valid email.")
  }

  if (message.length < MIN_MESSAGE) {
    return badRequest("Message is too short.")
  }

  if (message.length > MAX_MESSAGE) {
    return badRequest(`Message must be ${MAX_MESSAGE} characters or fewer.`)
  }

  const host = process.env.SMTP_HOST
  const port = Number(process.env.SMTP_PORT || 0)
  const user = process.env.SMTP_USER
  const pass = process.env.SMTP_PASS
  const rawFrom = process.env.SMTP_FROM || user
  const to = process.env.CONTACT_TO || "iiprathamyadav@gmail.com"
  const isDev = process.env.NODE_ENV !== "production"
  const isPortValid = Number.isFinite(port) && port > 0

  const missing = [
    !host && "SMTP_HOST",
    !isPortValid && "SMTP_PORT",
    !user && "SMTP_USER",
    !pass && "SMTP_PASS",
    !rawFrom && "SMTP_FROM",
  ].filter(Boolean)

  if (missing.length > 0) {
    return NextResponse.json(
      {
        error: isDev
          ? `Email service is not configured: ${missing.join(", ")}.`
          : "Email service is not configured.",
      },
      { status: 500 }
    )
  }

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
  })

  // A name is a single line; keep line breaks out of the plain-text header.
  const displayName = name.replace(/[\u0000-\u001f\u007f]+/g, " ").trim()
  const sender = displayName ? `${displayName} <${email}>` : email

  try {
    if (isDev) {
      await transporter.verify()
    }
    const from = rawFrom && /@/.test(rawFrom) ? rawFrom : user
    await transporter.sendMail({
      from,
      to,
      replyTo: email,
      subject: "New portfolio message",
      text: `From: ${sender}\n\n${message}`,
      // Every user-supplied value is escaped before it reaches the markup;
      // the only tags in this string are the ones written here.
      html: `<p><strong>From:</strong> ${escapeHtml(sender)}</p><p>${escapeHtml(
        message
      ).replace(/\r?\n/g, "<br />")}</p>`,
    })
    return NextResponse.json({ ok: true })
  } catch (error) {
    console.error("Contact email failed:", error)
    const detail =
      isDev && error instanceof Error ? ` ${error.message}` : ""
    return NextResponse.json(
      { error: `Failed to send message.${detail}` },
      { status: 500 }
    )
  }
}
