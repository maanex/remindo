import { randomBytes } from 'node:crypto'
import { sign, verify } from 'hono/jwt'
import { getMetadata, setMetadata } from '../../db'

export type IcalEvent = {
  uid: string
  start: number
  /** duration in ms, defaults to 15 minutes */
  duration?: number
  summary: string
  description?: string | null
  url?: string | null
  /** raw rrule string as stored in the db, may include a DTSTART line */
  rrule?: string | null
  createdAt?: number
}

export type IcalTodo = {
  uid: string
  summary: string
  description?: string | null
  completed: boolean
  createdAt: number
  updatedAt: number
}

export type ParsedVtodo = {
  uid?: string
  summary?: string
  description?: string | null
  completed: boolean
}

const DEFAULT_DURATION = 15 * 60 * 1000

/** Escapes a TEXT value per RFC 5545 §3.3.11 */
export function escapeIcalText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n')
}

/** Unescapes a TEXT value per RFC 5545 §3.3.11 */
export function unescapeIcalText(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!
    if (ch === '\\' && i + 1 < value.length) {
      const next = value[++i]!
      if (next === 'n' || next === 'N') out += '\n'
      else out += next
    } else {
      out += ch
    }
  }
  return out
}

/** Unfolds RFC 5545 folded lines (\r\n followed by space or tab) */
export function unfoldIcalLines(raw: string): string[] {
  return raw
    .replace(/\r\n[ \t]/g, '')
    .replace(/\n[ \t]/g, '')
    .split(/\r?\n/)
    .filter(l => l.length > 0)
}

/** Folds a content line to at most 75 octets per RFC 5545 §3.1 */
export function foldIcalLine(line: string): string {
  const encoder = new TextEncoder()
  if (encoder.encode(line).length <= 75)
    return line

  const parts: string[] = []
  let current = ''
  let currentLen = 0
  // the first line may hold 75 octets, continuation lines 74 (plus the leading space)
  let limit = 75
  for (const char of line) {
    const charLen = encoder.encode(char).length
    if (currentLen + charLen > limit) {
      parts.push(current)
      current = ''
      currentLen = 0
      limit = 74
    }
    current += char
    currentLen += charLen
  }
  parts.push(current)
  return parts.join('\r\n ')
}

export function formatIcalUtc(time: number): string {
  return new Date(time).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
}

/** Formats a timestamp as local floating time (YYYYMMDDTHHMMSS) in the given IANA time zone */
export function formatIcalInZone(time: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(time))
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '00'
  return `${get('year')}${get('month')}${get('day')}T${get('hour')}${get('minute')}${get('second')}`
}

/**
 * Builds DTSTART/DTEND/RRULE lines for an event. For recurring events the stored DTSTART line is
 * replaced with the next occurrence, keeping the original TZID so recurrences stay DST-correct.
 */
function buildTimeLines(event: IcalEvent): string[] {
  const end = event.start + (event.duration ?? DEFAULT_DURATION)

  if (!event.rrule)
    return [ `DTSTART:${formatIcalUtc(event.start)}`, `DTEND:${formatIcalUtc(end)}` ]

  const lines = event.rrule.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const tzid = lines
    .find(l => l.startsWith('DTSTART'))
    ?.match(/TZID=([^:;]+)/)?.[1]
  const ruleLines = lines.filter(l => /^(RRULE|EXRULE|RDATE|EXDATE)[:;]/.test(l))

  let timeLines: string[]
  try {
    timeLines = tzid
      ? [ `DTSTART;TZID=${tzid}:${formatIcalInZone(event.start, tzid)}`, `DTEND;TZID=${tzid}:${formatIcalInZone(end, tzid)}` ]
      : [ `DTSTART:${formatIcalUtc(event.start)}`, `DTEND:${formatIcalUtc(end)}` ]
  } catch {
    // unknown time zone, fall back to UTC
    timeLines = [ `DTSTART:${formatIcalUtc(event.start)}`, `DTEND:${formatIcalUtc(end)}` ]
  }

  return [ ...timeLines, ...ruleLines ]
}

export function buildIcalendar(opts: { name: string, events: IcalEvent[], now?: number }): string {
  const now = opts.now ?? Date.now()
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Remindo//reminders//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeIcalText(opts.name)}`,
    'REFRESH-INTERVAL;VALUE=DURATION:PT15M',
    'X-PUBLISHED-TTL:PT15M',
  ]

  for (const event of opts.events) {
    lines.push(...buildVeventLines(event, now))
  }

  lines.push('END:VCALENDAR')
  return lines.map(foldIcalLine).join('\r\n') + '\r\n'
}

function buildVeventLines(event: IcalEvent, now: number): string[] {
  return [
    'BEGIN:VEVENT',
    `UID:${event.uid}`,
    `DTSTAMP:${formatIcalUtc(now)}`,
    ...(event.createdAt ? [ `CREATED:${formatIcalUtc(event.createdAt)}` ] : []),
    ...buildTimeLines(event),
    `SUMMARY:${escapeIcalText(event.summary)}`,
    ...(event.description ? [ `DESCRIPTION:${escapeIcalText(event.description)}` ] : []),
    ...(event.url ? [ `URL:${event.url}` ] : []),
    'END:VEVENT',
  ]
}

function buildVtodoLines(todo: IcalTodo, now: number): string[] {
  return [
    'BEGIN:VTODO',
    `UID:${todo.uid}`,
    `DTSTAMP:${formatIcalUtc(now)}`,
    `CREATED:${formatIcalUtc(todo.createdAt)}`,
    `LAST-MODIFIED:${formatIcalUtc(todo.updatedAt)}`,
    `SUMMARY:${escapeIcalText(todo.summary)}`,
    ...(todo.description ? [ `DESCRIPTION:${escapeIcalText(todo.description)}` ] : []),
    `STATUS:${todo.completed ? 'COMPLETED' : 'NEEDS-ACTION'}`,
    ...(todo.completed ? [ `COMPLETED:${formatIcalUtc(todo.updatedAt)}`, 'PERCENT-COMPLETE:100' ] : [ 'PERCENT-COMPLETE:0' ]),
    'END:VTODO',
  ]
}

export function buildSingleEventIcalendar(event: IcalEvent, now = Date.now()): string {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Remindo//reminders//EN',
    'CALSCALE:GREGORIAN',
    ...buildVeventLines(event, now),
    'END:VCALENDAR',
  ]
  return lines.map(foldIcalLine).join('\r\n') + '\r\n'
}

export function buildSingleTodoIcalendar(todo: IcalTodo, now = Date.now()): string {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Remindo//tasks//EN',
    'CALSCALE:GREGORIAN',
    ...buildVtodoLines(todo, now),
    'END:VCALENDAR',
  ]
  return lines.map(foldIcalLine).join('\r\n') + '\r\n'
}

/** Parses the first VTODO component from an iCalendar payload */
export function parseVtodo(raw: string): ParsedVtodo | null {
  const lines = unfoldIcalLines(raw)
  let inVtodo = false
  let foundVtodo = false
  let uid: string | undefined
  let summary: string | undefined
  let description: string | null | undefined = undefined
  let completed = false

  for (const line of lines) {
    const upper = line.toUpperCase()
    if (upper === 'BEGIN:VTODO') {
      inVtodo = true
      foundVtodo = true
      continue
    }
    if (upper === 'END:VTODO') {
      break
    }
    if (!inVtodo)
      continue

    const colonIdx = line.indexOf(':')
    if (colonIdx === -1)
      continue

    const propHead = line.slice(0, colonIdx).toUpperCase()
    const propName = propHead.split(';')[0]!
    const value = line.slice(colonIdx + 1)

    if (propName === 'UID') {
      uid = value.trim()
    } else if (propName === 'SUMMARY') {
      summary = unescapeIcalText(value)
    } else if (propName === 'DESCRIPTION') {
      description = unescapeIcalText(value)
    } else if (propName === 'STATUS') {
      const status = value.trim().toUpperCase()
      if (status === 'COMPLETED') completed = true
      else if (status === 'NEEDS-ACTION' || status === 'IN-PROCESS') completed = false
    } else if (propName === 'COMPLETED') {
      if (value.trim().length > 0) completed = true
    } else if (propName === 'PERCENT-COMPLETE') {
      if (Number.parseInt(value.trim(), 10) >= 100) completed = true
    }
  }

  if (!foundVtodo)
    return null

  return { uid, summary, description, completed }
}

// --- Signed feed tokens ---

export type IcalScope = {
  userId?: string
  guildId?: string
  channelId?: string
}

type IcalTokenPayload = {
  uid?: string
  gid?: string
  cid?: string
  v?: number
}

const SECRET_METADATA_KEY = 'ical_jwt_secret'
const USER_TOKEN_VERSION_PREFIX = 'user_token_ver:'
let cachedSecret: string | null = null

export function getUserTokenVersion(userId: string): number {
  const raw = getMetadata(`${USER_TOKEN_VERSION_PREFIX}${userId}`)
  if (!raw) return 0
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

/** Increments the user's token version, immediately invalidating all previously issued tokens for that user */
export function rotateUserToken(userId: string): number {
  const next = getUserTokenVersion(userId) + 1
  setMetadata(`${USER_TOKEN_VERSION_PREFIX}${userId}`, String(next))
  return next
}

/** Uses ICAL_JWT_SECRET if set, otherwise a random secret that is generated once and persisted in the db */
function getSecret(): string {
  if (process.env.ICAL_JWT_SECRET)
    return process.env.ICAL_JWT_SECRET
  if (cachedSecret)
    return cachedSecret

  let secret = getMetadata(SECRET_METADATA_KEY)
  if (!secret) {
    secret = randomBytes(32).toString('hex')
    setMetadata(SECRET_METADATA_KEY, secret)
  }
  cachedSecret = secret
  return secret
}

export async function signIcalToken(scope: IcalScope): Promise<string> {
  const payload: IcalTokenPayload = {}
  if (scope.userId) {
    payload.uid = scope.userId
    const ver = getUserTokenVersion(scope.userId)
    if (ver > 0)
      payload.v = ver
  }
  if (scope.guildId) payload.gid = scope.guildId
  if (scope.channelId) payload.cid = scope.channelId

  if (!payload.uid && !payload.gid && !payload.cid)
    throw new Error('An ical token needs at least one of userId, guildId or channelId')

  return sign(payload, getSecret(), 'HS256')
}

/** Returns the scope encoded in the token, or null if the token is invalid or revoked */
export async function verifyIcalToken(token: string): Promise<IcalScope | null> {
  try {
    const payload = await verify(token, getSecret(), 'HS256') as IcalTokenPayload
    const scope: IcalScope = {}
    if (typeof payload.uid === 'string') scope.userId = payload.uid
    if (typeof payload.gid === 'string') scope.guildId = payload.gid
    if (typeof payload.cid === 'string') scope.channelId = payload.cid

    if (!scope.userId && !scope.guildId && !scope.channelId)
      return null

    if (scope.userId) {
      const currentVer = getUserTokenVersion(scope.userId)
      const tokenVer = typeof payload.v === 'number' ? payload.v : 0
      if (tokenVer !== currentVer)
        return null
    }

    return scope
  } catch {
    return null
  }
}

export function getPublicBaseUrl(): string {
  const base = process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 3337}`
  return base.replace(/\/+$/, '')
}

export async function buildIcalUrl(scope: IcalScope): Promise<string> {
  return `${getPublicBaseUrl()}/ical/${await signIcalToken(scope)}`
}

export async function buildCaldavUrl(scope: IcalScope): Promise<string> {
  return `${getPublicBaseUrl()}/caldav/${await signIcalToken(scope)}/`
}
