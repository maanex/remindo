import { enforcePrivateResponse, text } from "cordo/components"
import { defineCordoRoute } from "cordo/core"
import { endReminder, getReminder } from "../../../services/reminders"
import { buildReminderComponents } from "../../../services/reminders/ui"

export default defineCordoRoute(async i => {
  const reminderId = i.params.id
  if (!reminderId)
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

  const updated = endReminder(reminder.id, i.user.id)
  if (!updated)
    return

  i.render(...buildReminderComponents(updated, { ended: true }))
})
