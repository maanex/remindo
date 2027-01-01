import { enforcePrivateResponse, modal, text, textInput } from "cordo/components"
import { defineCordoRoute } from "cordo/core"
import { goto } from "cordo/functions"
import { getReminder, registerReminder } from "../../../../services/reminders"
import { buildReminderComponents } from "../../../../services/reminders/ui"
import { resolveTimeRules } from "../../../../lib/resolve-time"
import { ms } from "../../../../lib/ms"

export default defineCordoRoute(async i => {
  const reminderId = i.params.id
  const action = i.params.action
  if (!reminderId || !action)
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
    i.ack()
    i.locals.set('text', 'Looks like this reminder is a relic of the past...')
    i.goto('.', { private: true, asReply: true })
    return
  }

  if (!reminder.subscribers.includes(i.user.id)) {
    i.ack()
    i.locals.set('text', 'Vro, this is not your reminder!')
    i.goto('.', { private: true, asReply: true })
    return
  }

  if (action === 'custom') {
    i.prompt(
      modal(
        textInput()
          .as('duration')
          .withLabel('Snooze for')
          .placeholder('e.g. 45m, 1h30m, tomorrow at 9am')
          .max(100)
          .required()
      )
        .title('Custom snooze duration')
        .onSubmit(goto(`reminders/${reminder.id}/snooze`))
    )
    return
  }

  let targetTime: number
  let snoozeText: string

  if (action === '2h') {
    targetTime = Date.now() + ms('2h')
    snoozeText = 'Snoozed for 2 hours'
  } else if (action === 'tomorrow') {
    const [ entry ] = await resolveTimeRules('tomorrow', { maxItems: 1 })
    targetTime = entry && entry.time > Date.now() ? entry.time : Date.now() + ms('1d')
    snoozeText = 'Snoozed until tomorrow'
  } else {
    return
  }

  const newId = await registerReminder({
    time: targetTime,
    title: reminder.title,
    channel_id: reminder.channel_id,
    guild_id: reminder.guild_id,
    source_id: reminder.source_id,
    snooze_count: (reminder.snooze_count ?? 0) + 1,
    user_id: i.user.id,
  })

  i.render(...buildReminderComponents({ ...reminder, id: newId }, { snoozeText }))
})
