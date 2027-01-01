import { MessageFlags, type Message } from 'discord.js'
import { splitTimeAndTitle, type TimeAndTitle } from '../lib/resolve-time'
import { createReminder } from '../services/reminders/create'
import { createTask } from '../services/tasks'
import { renderCordoComponents } from '../lib/cordo'
import { truncateString } from '../lib/text'

const KEV = '229645063406223360'

/** "!rm", "!remindme" or "!remindkev", followed by whitespace or nothing. Group 2 is the rest of the message. */
const CHAT_COMMAND = /^!(rm|remindme|remindkev)(?:\s+([\s\S]*))?$/i

/** "!task" or "!todo", followed by whitespace or nothing. Group 2 is the rest of the message. */
const TASK_COMMAND = /^!(task|todo)(?:\s+([\s\S]*))?$/i

export function parseChatCommand(message: string): { kevMode: boolean, content: string } | null {
  const match = CHAT_COMMAND.exec(message.trim())
  if (!match)
    return null
  return {
    kevMode: match[1]!.toLowerCase() === 'remindkev',
    content: (match[2] ?? '').trim(),
  }
}

export function parseTaskCommand(message: string): { content: string } | null {
  const match = TASK_COMMAND.exec(message.trim())
  if (!match)
    return null
  return {
    content: (match[2] ?? '').trim(),
  }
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

  const taskCommand = parseTaskCommand(message.content)
  if (taskCommand) {
    let title = taskCommand.content
    if (!title) {
      const refMessage = await fetchReferencedMessage(message)
      title = refMessage?.content?.trim() ?? ''
    }
    if (!title)
      return react(message, '❌')

    try {
      createTask({
        user_id: message.author.id,
        title,
      })
      return react(message, '✅')
    } catch {
      return react(message, '❌')
    }
  }

  const command = parseChatCommand(message.content)
  if (!command)
    return

  const { kevMode, content } = command
  const refMessage = await fetchReferencedMessage(message)

  let parsed: TimeAndTitle | undefined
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
