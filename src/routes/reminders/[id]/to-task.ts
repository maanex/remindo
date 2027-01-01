import { enforcePrivateResponse, text } from "cordo/components"
import { defineCordoRoute } from "cordo/core"
import { getReminder } from "../../../services/reminders"
import { createTask } from "../../../services/tasks"

export default defineCordoRoute(async i => {
  const reminderId = i.params.id
  if (!reminderId)
    return

  const reminder = getReminder(reminderId)
  if (!reminder) {
    i.render(
      enforcePrivateResponse(),
      text('Looks like this reminder is a relic of the past...'),
    )
    return
  }

  const title = reminder.title?.trim() || 'Reminder'
  const task = createTask({
    user_id: i.user.id,
    title,
  })

  i.render(
    enforcePrivateResponse(),
    text(`✅ Added to your tasks: **${task.title}**`),
  )
})
