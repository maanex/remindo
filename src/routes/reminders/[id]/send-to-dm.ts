import { MessageFlags } from "discord.js"
import { enforcePrivateResponse, text } from "cordo/components"
import { defineCordoRoute } from "cordo/core"
import { createTriggeredCopy, getDiscordClient, getReminder } from "../../../services/reminders"
import { renderReminderComponents } from "../../../services/reminders/ui"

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

  try {
    const client = getDiscordClient()
    if (!client)
      throw new Error('Discord client unavailable')

    const user = await client.users.fetch(i.user.id)
    const dm = user.dmChannel ?? await user.createDM()

    const dmCopy = createTriggeredCopy({
      title: reminder.title,
      channel_id: dm.id,
      guild_id: null,
      snooze_count: reminder.snooze_count,
      user_id: i.user.id,
    })

    await dm.send({
      components: renderReminderComponents(dmCopy),
      flags: MessageFlags.IsComponentsV2,
    })
  } catch {
    i.render(
      enforcePrivateResponse(),
      text('❌ Could not send you a DM. Make sure your DMs are open.'),
    )
  }
})
