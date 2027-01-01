import { enforcePrivateResponse, text } from "cordo/components"
import { defineCordoRoute } from "cordo/core"
import {
  getDiscordClient,
  getNextOccurrenceTime,
  getReminder,
  registerReminder,
  restartReminder,
} from "../../../../services/reminders"
import { buildReminderComponents } from "../../../../services/reminders/ui"

export default defineCordoRoute(async i => {
  const reminderId = i.params.id
  const mode = i.params.mode
  if (!reminderId || !mode)
    return

  if (i.locals.has('text')) {
    i.render(
      enforcePrivateResponse(),
      text(i.locals.get('text')!),
    )
    return
  }

  const reminder = getReminder(reminderId)
  if (!reminder) {
    if (mode === 'dm') {
      i.render(enforcePrivateResponse(), text('Looks like this reminder is a relic of the past...'))
    } else {
      i.ack()
      i.locals.set('text', 'Looks like this reminder is a relic of the past...')
      i.goto('.', { private: true, asReply: true })
    }
    return
  }

  if (mode === 'dm') {
    const nextTime = getNextOccurrenceTime(reminder)
    if (!nextTime) {
      i.render(enforcePrivateResponse(), text('This reminder has no upcoming occurrences left.'))
      return
    }

    try {
      const client = getDiscordClient()
      if (!client)
        throw new Error('Discord client unavailable')
      const user = await client.users.fetch(i.user.id)
      const dm = user.dmChannel ?? await user.createDM()

      await registerReminder({
        time: nextTime,
        title: reminder.title,
        channel_id: dm.id,
        guild_id: null,
        source_id: null,
        rrule: reminder.rrule,
        user_id: i.user.id,
      })

      i.render(
        enforcePrivateResponse(),
        text(`📩 Started a DM reminder with the same schedule! Next run <t:${Math.floor(nextTime / 1000)}:R>.`),
      )
    } catch {
      i.render(
        enforcePrivateResponse(),
        text('❌ Could not open a DM channel with you. Make sure your DMs are open.'),
      )
    }
    return
  }

  if (mode === 'channel') {
    const allowed = reminder.subscribers.includes(i.user.id) || reminder.ended_by === i.user.id
    if (!allowed) {
      i.ack()
      i.locals.set('text', 'Only the original subscribers or the person who ended this reminder can restart it!')
      i.goto('.', { private: true, asReply: true })
      return
    }

    const updated = restartReminder(reminder.id, i.user.id)
    if (!updated) {
      i.ack()
      i.locals.set('text', 'This reminder has no upcoming occurrences left to restart.')
      i.goto('.', { private: true, asReply: true })
      return
    }

    i.render(...buildReminderComponents(updated, { restarted: true }))
  }
})
