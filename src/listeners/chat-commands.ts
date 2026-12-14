import { MessageFlags, type Message } from 'discord.js'
import { resolveTimeRules, type TimeSpan } from '../lib/resolve-time'
import { userMs } from '../lib/user-ms'
import { createReminder } from '../lib/create-reminder'
import { renderCordoComponents } from '../lib/cordo'
import { truncateString } from '../lib/text'
import { subscribeUser } from '../services/reminders'

const KEV = '229645063406223360'

export type ParsedChatReminder = {
  when: string
  title?: string
}

export async function splitTimeAndTitle(input: string): Promise<ParsedChatReminder> {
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

  const durationPrefix = DURATION_PREFIX.exec(input)?.[0]
  if (durationPrefix) {
    const rest = input.slice(durationPrefix.length)
    if (!/^\s*(?:and|und)\b/i.test(rest) && (userMs(durationPrefix) ?? 0) > 0)
      return withTitle(durationPrefix, rest)
  }

  const outer = await resolveTimeRules(input, { maxItems: 10 })
  let cut = Math.max(leadingSpansEnd(input, outer.flatMap(e => e.spans)), parts[0]!.length)
  // never cut inside a word: "9am test" must not become "9" + "am test"
  const wordEnd = input.slice(cut).search(/\s/)
  cut = wordEnd === -1 ? input.length : cut + wordEnd

  return withTitle(input.slice(0, cut), input.slice(cut))
}

const DURATION_UNIT = '(?:years?|yrs?|yr|jahre?|j|y|months?|monate?|mo|weeks?|wochen?|w|days?|tage?|t|d|hours?|hrs?|hr|h|stunden?|minutes?|minuten|mins?|m|seconds?|secs?|sec|s|sekunden?)'
const DURATION = `\\d+(?:[.,]\\d+)?\\s*${DURATION_UNIT}(?!\\p{L})`
/** Leading relative durations, e.g. "5m", "1h 30m", "1h and 30m", "in 1,5 hours", "5 minuten" */
const DURATION_PREFIX = new RegExp(`^(?:in\\s+)?${DURATION}(?:\\s*(?:(?:,|and|und)\\s*)?${DURATION})*`, 'iu')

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

function withTitle(when: string, title: string): ParsedChatReminder {
  title = title.replace(/^[\s,;:\-–]+/, '').trim()
  return title
    ? { when: when.trim(), title }
    : { when: when.trim() }
}

async function react(message: Message, emoji = '❌'): Promise<void> {
  try {
    await message.react(emoji)
  } catch {}
}

async function fetchReferencedMessage(message: Message): Promise<Message | undefined> {
  if (!message.reference?.messageId)
    return undefined
  try {
    return await message.channel.messages.fetch(message.reference.messageId)
  } catch {
    return undefined
  }
}

export async function handleChatMessage(message: Message): Promise<void> {
  if (message.author.bot)
    return
  const lowerStart = message.content.trim().toLowerCase()
  if (!lowerStart.startsWith('!remindme') && !lowerStart.startsWith('!rm') && !lowerStart.startsWith('!remindkev'))
    return

  // content without !remindme or !rm prefix
  const content = message.content.slice(message.content.split(' ')[0]!.length).trim()
  const refMessage = await fetchReferencedMessage(message)

  let parsed: ParsedChatReminder | undefined
  if (content) {
    parsed = await splitTimeAndTitle(content)
  } else if (refMessage?.content) {
    // no explicit time: infer it from the replied-to message
    parsed = { when: refMessage.content.trim() }
  } else {
    return react(message, '❔')
  }

  if (!parsed?.when)
    return react(message)

  if (!parsed.title && refMessage?.content)
    parsed.title = `*"${truncateString(refMessage.content, 200).trim()}"* ${refMessage.url}`

  try {
    const kevMode = lowerStart.startsWith('!remindkev')
    const result = await createReminder({
      whenInput: parsed.when,
      title: parsed.title,
      channelId: message.channelId,
      guildId: message.guildId ?? null,
      userId: kevMode
        ? KEV
        : message.author.id,
      sourceId: message.id,
      kevMode
    })

    await message.reply({
      components: renderCordoComponents(result.components) as any,
      flags: MessageFlags.IsComponentsV2,
      failIfNotExists: false,
      allowedMentions: { repliedUser: false },
    })
  } catch {
    return react(message)
  }
}
