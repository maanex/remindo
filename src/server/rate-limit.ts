import type { Context, MiddlewareHandler } from 'hono'

export type RateLimitOptions = {
  /** Max requests allowed per window */
  limit: number
  /** Window duration in milliseconds */
  windowMs: number
  /** Prefix to separate buckets (e.g. 'read' vs 'write') */
  bucket: string
  /** Whether to return JSON error body on 429 */
  json?: boolean
}

type BucketEntry = {
  count: number
  resetAt: number
}

const store = new Map<string, BucketEntry>()
let lastCleanup = Date.now()

function cleanup(now: number) {
  if (now - lastCleanup < 60_000)
    return
  lastCleanup = now
  for (const [key, entry] of store) {
    if (entry.resetAt <= now)
      store.delete(key)
  }
}

function getClientKey(c: Context): string {
  const auth = c.req.header('authorization')?.trim()
  if (auth)
    return `auth:${auth.slice(-24)}`

  const pathname = new URL(c.req.url).pathname
  const tokenMatch = /^\/(?:ical|caldav)\/([^/]+)/.exec(pathname)
  if (tokenMatch?.[1] && tokenMatch[1] !== 'principal' && tokenMatch[1] !== 'calendars')
    return `tok:${tokenMatch[1].slice(-24)}`

  const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim()
  const realIp = c.req.header('x-real-ip')?.trim()
  return `ip:${forwarded || realIp || 'local'}`
}

export function rateLimit(opts: RateLimitOptions): MiddlewareHandler {
  return async (c, next) => {
    // Allow CORS preflight without consuming quota
    if (c.req.method.toUpperCase() === 'OPTIONS')
      return next()

    const now = Date.now()
    cleanup(now)

    const key = `${opts.bucket}:${getClientKey(c)}`
    let entry = store.get(key)
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + opts.windowMs }
      store.set(key, entry)
    }

    entry.count++
    const remaining = Math.max(0, opts.limit - entry.count)
    const resetSec = Math.ceil(entry.resetAt / 1000)

    c.header('X-RateLimit-Limit', String(opts.limit))
    c.header('X-RateLimit-Remaining', String(remaining))
    c.header('X-RateLimit-Reset', String(resetSec))

    if (entry.count > opts.limit) {
      const retryAfter = Math.max(1, Math.ceil((entry.resetAt - now) / 1000))
      c.header('Retry-After', String(retryAfter))
      if (opts.json)
        return c.json({ error: 'Too many requests' }, 429)
      return c.text('Too many requests', 429)
    }

    return next()
  }
}

export function resetRateLimits() {
  store.clear()
}
