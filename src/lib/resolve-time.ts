import { parse } from 'gpu-time'
import { translateGermanTimeWithMap, type TranslatedGermanTimeResult } from './translate-de'
import { DURATION_UNIT_PATTERN, userMs } from './user-ms'
import { DEFAULT_TIMEZONE } from '../constants'

export type ResolvedTimeEntry = {
  time: number
  rrule: string | null
  sourceText: string
  /** Time expressions found in the input, as [start, end) offsets into the trimmed full input */
  spans: TimeSpan[]
}

export type TimeSpan = { start: number, end: number }

export type ResolveTimeOptions = {
  referenceDate?: Date
  timeZone?: string
  maxItems?: number
}


const DURATION = `\\d+(?:[.,]\\d+)?\\s*${DURATION_UNIT_PATTERN}(?!\\p{L})`
/** Leading relative durations, e.g. "5m", "1h 30m", "1h and 30m", "in 1,5 hours", "5 minuten" */
const DURATION_PREFIX = new RegExp(`^(?:in\\s+)?${DURATION}(?:\\s*(?:(?:,|and|und)\\s*)?${DURATION})*`, 'iu')

/**
 * Relative duration at the start of `text`, e.g. "5h" in "5h example text". The whole text may also be
 * a userMs keyword such as "surprise me".
 */
function leadingDuration(text: string, reference: Date): { text: string, ms: number } | null {
  const whole = userMs(text, reference)
  if (whole !== undefined && whole > 0)
    return { text, ms: whole }
  const prefix = DURATION_PREFIX.exec(text)?.[0]
  const ms = prefix ? userMs(prefix, reference) : undefined
  return prefix && ms !== undefined && ms > 0 ? { text: prefix, ms } : null
}

function setTimeInZone(
  isoDateOrYMD: string,
  hour: number,
  minute = 0,
  second = 0,
  timeZone = DEFAULT_TIMEZONE,
): Date {
  const dateOnly = isoDateOrYMD.slice(0, 10)
  const splitted = dateOnly.split('-')
  const y = Number(splitted[0])
  const m = Number(splitted[1])
  const d = Number(splitted[2])
  const guess = new Date(Date.UTC(y, m - 1, d, hour, minute, second))
  const local = getLocalParts(guess, timeZone)
  const diffHours = (local.day - d) * 24 + (local.hour - hour)
  return new Date(guess.getTime() - diffHours * 60 * 60 * 1000)
}

const formatters = new Map<string, Intl.DateTimeFormat>()

function getLocalParts(date: Date, timeZone = DEFAULT_TIMEZONE) {
  let fmt = formatters.get(timeZone)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    formatters.set(timeZone, fmt)
  }
  const p: Record<string, string> = {}
  for (const part of fmt.formatToParts(date)) {
    p[part.type] = part.value
  }
  return {
    year: parseInt(p['year'] ?? '0', 10),
    month: parseInt(p['month'] ?? '1', 10),
    day: parseInt(p['day'] ?? '1', 10),
    hour: parseInt(p['hour'] ?? '0', 10),
    minute: parseInt(p['minute'] ?? '0', 10),
    second: parseInt(p['second'] ?? '0', 10),
  }
}

function resolveAllDayOccurrence(
  occurrences: Array<{ start: string; allDay?: boolean }>,
  isRecurring: boolean,
  reference: Date,
  timeZone: string,
): { targetDate: Date; localYear: number; localMonth: number; localDay: number } {
  const refParts = getLocalParts(reference, timeZone)

  if (isRecurring) {
    // For recurring reminders, start on the first future cycle at 09:00 AM
    for (const occ of occurrences) {
      const target = setTimeInZone(occ.start, 9, 0, 0, timeZone)
      if (target.getTime() > reference.getTime()) {
        const parts = getLocalParts(target, timeZone)
        return {
          targetDate: target,
          localYear: parts.year,
          localMonth: parts.month,
          localDay: parts.day,
        }
      }
    }
    const fallbackStart = occurrences[0]?.start ?? reference.toISOString()
    const fallbackTarget = setTimeInZone(fallbackStart, 9, 0, 0, timeZone)
    const parts = getLocalParts(fallbackTarget, timeZone)
    return {
      targetDate: fallbackTarget,
      localYear: parts.year,
      localMonth: parts.month,
      localDay: parts.day,
    }
  }

  // Non-recurring
  const firstOcc = occurrences[0]
  const dateOnly = firstOcc?.start ? firstOcc.start.slice(0, 10) : reference.toISOString().slice(0, 10)
  const splitted = dateOnly.split('-')
  const y = Number(splitted[0])
  const m = Number(splitted[1])
  const d = Number(splitted[2])
  const isToday = y === refParts.year && m === refParts.month && d === refParts.day

  if (!isToday) {
    const target = setTimeInZone(dateOnly, 9, 0, 0, timeZone)
    return {
      targetDate: target,
      localYear: y,
      localMonth: m,
      localDay: d,
    }
  }

  // Non-recurring date falling on today:
  // Before 09:00 -> 09:00 today
  // Before 18:00 -> 18:00 today
  // Before 22:00 -> 22:00 today
  // Otherwise -> 06:00 tomorrow
  let targetHour: number
  let targetDateOnly = dateOnly

  if (refParts.hour < 9) {
    targetHour = 9
  } else if (refParts.hour < 18) {
    targetHour = 18
  } else if (refParts.hour < 22) {
    targetHour = 22
  } else {
    targetHour = 6
    const tomorrowRef = new Date(reference.getTime() + 24 * 60 * 60 * 1000)
    const tomParts = getLocalParts(tomorrowRef, timeZone)
    targetDateOnly = `${tomParts.year}-${String(tomParts.month).padStart(2, '0')}-${String(tomParts.day).padStart(2, '0')}`
  }

  const target = setTimeInZone(targetDateOnly, targetHour, 0, 0, timeZone)
  const targetParts = getLocalParts(target, timeZone)
  return {
    targetDate: target,
    localYear: targetParts.year,
    localMonth: targetParts.month,
    localDay: targetParts.day,
  }
}

function mapSpans(
  spans: Array<{ start: number, end: number }>,
  translation: TranslatedGermanTimeResult | null,
  offset: number,
): TimeSpan[] {
  return spans.map(s => ({
    start: offset + (translation ? translation.reverseIndex(s.start) : s.start),
    end: offset + (translation ? translation.reverseIndex(s.end) : s.end),
  }))
}

type GpuParseResult = Awaited<ReturnType<typeof parse>>
type ParsedPart = { parsed: GpuParseResult, translation: TranslatedGermanTimeResult | null }

function hasOccurrences(parsed: GpuParseResult | null | undefined): parsed is GpuParseResult {
  return Boolean(parsed?.occurrences?.length)
}

/**
 * Runs gpu-time on one input part: the raw text, then the German->English translation (preferred
 * when it yields anything), then shrinking word prefixes in case trailing title text confused the parser.
 */
async function parseWithGpuTime(part: string, reference: Date, timeZone: string): Promise<ParsedPart | null> {
  const run = (text: string) => parse(text, { reference: reference.toISOString(), timeZone })

  const translated = translateGermanTimeWithMap(part)
  if (translated.changes.length > 0) {
    const parsed = await run(translated.text)
    if (hasOccurrences(parsed))
      return { parsed, translation: translated }
  }

  const raw = await run(part)
  if (hasOccurrences(raw))
    return { parsed: raw, translation: null }

  const words = part.split(/\s+/)
  for (let len = words.length - 1; len >= 1; len--) {
    const prefix = words.slice(0, len).join(' ')
    const prefixTrans = translateGermanTimeWithMap(prefix)
    const translation = prefixTrans.changes.length > 0 ? prefixTrans : null
    const parsed = await run(translation ? prefixTrans.text : prefix)
    if (hasOccurrences(parsed))
      return { parsed, translation }
  }

  return null
}

/**
 * Resolves a natural language time string into one or more scheduled timestamps and recurrence rules.
 * The input is split on "and"/"und" and each part is resolved on its own:
 * 1. Plain relative durations via `userMs` (e.g. "10m", "in 5 minutes").
 * 2. Otherwise the gpu-time parser in the given timezone (DST aware), see `parseWithGpuTime`.
 * 3. All-day results are moved to a sensible clock time, see `resolveAllDayOccurrence`.
 */
export async function resolveTimeRules(
  input: string,
  options: ResolveTimeOptions = {},
): Promise<ResolvedTimeEntry[]> {
  const reference = options.referenceDate ?? new Date()
  const timeZone = options.timeZone ?? DEFAULT_TIMEZONE
  const maxItems = options.maxItems ?? 10

  const trimmed = input.trim()
  if (!trimmed) return []

  // split on "and"/"und", remembering where each part starts so spans can be reported relative to the full input
  const parts: Array<{ part: string, offset: number }> = []
  let partStart = 0
  for (const sep of [ ...trimmed.matchAll(/\s+(?:and|und)\s+/gi), null ]) {
    const end = sep ? sep.index : trimmed.length
    const part = trimmed.slice(partStart, end).trim()
    if (part) parts.push({ part, offset: partStart })
    if (sep) partStart = sep.index + sep[0].length
  }

  const results: ResolvedTimeEntry[] = []

  for (const { part, offset } of parts) {
    if (results.length >= maxItems) break

    const duration = leadingDuration(part, reference)
    if (duration) {
      results.push({
        time: reference.getTime() + duration.ms,
        rrule: null,
        sourceText: part,
        spans: [ { start: offset, end: offset + duration.text.length } ],
      })
      continue
    }

    try {
      const result = await parseWithGpuTime(part, reference, timeZone)
      if (!result) continue
      const { parsed, translation } = result

      const firstOcc = parsed.occurrences[0]!
      let rrule = parsed.rrules?.[0] || null
      // gpu-time's occurrence start respects the timezone and DST transitions
      let time = new Date(firstOcc.start).getTime()

      if (firstOcc.allDay) {
        const resolved = resolveAllDayOccurrence(parsed.occurrences, Boolean(rrule), reference, timeZone)
        time = resolved.targetDate.getTime()
        if (rrule) {
          const m = String(resolved.localMonth).padStart(2, '0')
          const d = String(resolved.localDay).padStart(2, '0')
          rrule = rrule.replace(
            /DTSTART(?:;[^\n\r:]+)?:[^\n\r]+/,
            `DTSTART;TZID=${timeZone}:${resolved.localYear}${m}${d}T090000`,
          )
        }
      }

      results.push({
        time,
        rrule,
        sourceText: part,
        spans: mapSpans(parsed.spans, translation, offset),
      })
    } catch (err) {
      console.error(`Failed parsing time input: "${part}":`, err)
    }
  }

  return results
}

// ---- splitting "<time> <title>" input ----

export type TimeAndTitle = {
  when: string
  title?: string
}

/**
 * Splits "<time> <title>" input (as typed after !rm) into the time expression and the title.
 * An explicit ";" always wins: "in 2 hours; call mom".
 */
export async function splitTimeAndTitle(input: string): Promise<TimeAndTitle> {
  if (input.includes(';')) {
    const [ when, ...titleParts ] = input.split(';')
    return {
      when: when!.trim(),
      title: titleParts.join(';').trim() || undefined
    }
  }

  input = input.trim()
  const parts = input.split(/\s+/)

  if (parts.length === 1) {
    return {
      when: parts[0]!
    }
  }

  const duration = leadingDuration(input, new Date())
  if (duration) {
    const rest = input.slice(duration.text.length)
    if (!/^\s*(?:and|und)\b/i.test(rest))
      return withTitle(duration.text, rest)
  }

  const outer = await resolveTimeRules(input, { maxItems: 10 })
  let cut = Math.max(leadingSpansEnd(input, outer.flatMap(e => e.spans)), parts[0]!.length)
  // never cut inside a word: "9am test" must not become "9" + "am test"
  const wordEnd = input.slice(cut).search(/\s/)
  cut = wordEnd === -1 ? input.length : cut + wordEnd

  return withTitle(input.slice(0, cut), input.slice(cut))
}


/** Words allowed between two time spans without ending the time part, e.g. "at 15 and at 20" */
const SPAN_GAP = /^[\s,]*(?:(?:and|und|at|um|on|am|the|in|by|bis|ab)\b[\s,]*)*$/i

/**
 * The time comes first in a chat reminder, so only spans chained from the start of the
 * input count; anything after the first gap of regular words is title, even if it
 * contains time words ("16.12 check notes von heute" must not cut after "heute").
 * Falls back to the end of the last span when no span is reachable from the start.
 */
function leadingSpansEnd(input: string, spans: TimeSpan[]): number {
  if (!spans.length)
    return -1
  let end = 0
  for (const span of spans.toSorted((a, b) => a.start - b.start)) {
    if (span.start > end && !SPAN_GAP.test(input.slice(end, span.start)))
      break
    end = Math.max(end, span.end)
  }
  return end > 0
    ? end
    : Math.max(...spans.map(s => s.end))
}

function withTitle(when: string, title: string): TimeAndTitle {
  title = title.replace(/^[\s,;:\-–]+/, '').trim()
  return title
    ? { when: when.trim(), title }
    : { when: when.trim() }
}
