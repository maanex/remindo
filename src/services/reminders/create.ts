import { button, section, text, type CordoComponent } from "cordo/components"
import { goto } from "cordo/functions"
import { resolveTimeRules } from "../../lib/resolve-time"
import { Emojis } from "../emojis"
import { registerReminder } from "./index"

/**
 * The +1 button carries all reminder ids in its custom_id, which Discord caps at 100 chars.
 * nanoid ids are 21 chars, so more than 4 would not fit.
 */
const MAX_REMINDERS_PER_REQUEST = 4

export type CreateReminderParams = {
  whenInput: string
  title?: string | null
  channelId: string | null
  guildId: string | null
  userId: string
  sourceId?: string | null
  referenceDate?: Date
  kevMode?: boolean
  /** Show the +1 button. Only useful if the bot can actually reach other users (i.e. it's installed in the server). Default true. */
  showSubscribe?: boolean
}

export type CreateReminderResult = {
  registeredIds: string[]
  registeredTimes: number[]
  detectedRrule: string | null
  messageText: string
  components: CordoComponent[]
}

export async function createReminder(params: CreateReminderParams): Promise<CreateReminderResult> {
  if (!params.channelId)
    throw new Error('❌ Unable to determine channel to set reminder in.')

  const resolvedEntries = await resolveTimeRules(params.whenInput, {
    referenceDate: params.referenceDate ?? new Date(),
    maxItems: MAX_REMINDERS_PER_REQUEST,
  })

  if (resolvedEntries.length === 0)
    throw new Error(`❌ Unable to parse time \`${params.whenInput}\`.`)

  const registeredIds: string[] = []
  const registeredTimes: number[] = []
  let detectedRrule: string | null = null

  for (const entry of resolvedEntries) {
    if (entry.rrule)
      detectedRrule = entry.rrule

    const id = await registerReminder({
      time: entry.time,
      title: params.title ?? undefined,
      channel_id: params.channelId,
      guild_id: params.guildId ?? null,
      source_id: params.sourceId ?? null,
      rrule: entry.rrule,
      user_id: params.userId,
    })

    registeredIds.push(id)
    registeredTimes.push(entry.time)
  }

  const subParam = registeredIds.join(',')
  const subscribeButton = button()
    // .label('Remind me too')
    .emoji(Emojis.plus1)
    .onClick(goto(`reminders/${subParam}/subscribe`, { private: true, asReply: true }))

  const recurrenceNote = detectedRrule ? ' 🔄' : ''
  const topic = params.title ? `about **${params.title}** ` : ''
  const user = params.kevMode ? 'Kev' : 'you'

  const messageText = registeredTimes.length === 1
    ? `I'll remind ${user} ${topic}<t:${Math.floor(registeredTimes[0]! / 1000)}:R>${recurrenceNote}`
    : [
        `I'll remind ${user} ${topic}${recurrenceNote}`,
        ...registeredTimes.map(t => `- <t:${Math.floor(t / 1000)}:R>`),
      ].join('\n')

  // const components = container(
  //   text(messageText),
  //   subscribeButton,
  // )
  const components = params.showSubscribe === false
    ? [text(messageText)]
    : [
        section(
          text(messageText)
        ).decorate(subscribeButton)
      ]

  return {
    registeredIds,
    registeredTimes,
    detectedRrule,
    messageText,
    components,
  }
}
