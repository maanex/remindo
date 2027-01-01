import { checkboxGroup, enforcePrivateResponse, modal, text } from "cordo/components"
import { defineCordoRoute } from "cordo/core"
import { goto } from "cordo/functions"
import {
  buildCaldavUrl,
  buildIcalUrl,
  getPublicBaseUrl,
  rotateUserToken,
  signIcalToken,
} from "../../services/reminders/ical"
import { getDiscordClient } from "../../services/reminders"

export default defineCordoRoute(async i => {
  const userId = i.user.id

  if (i.source === 'modal') {
    const resetVal = i.selected.get('reset')
    const shouldReset = Array.isArray(resetVal) ? resetVal.length > 0 : Boolean(resetVal)

    if (!shouldReset) {
      i.render(
        enforcePrivateResponse(),
        text('No changes made.'),
      )
      return
    }

    rotateUserToken(userId)
    const newToken = await signIcalToken({ userId })
    const newIcalUrl = await buildIcalUrl({ userId })
    const newCaldavUrl = await buildCaldavUrl({ userId })

    i.render(
      enforcePrivateResponse(),
      text(
        '🔑 **API key reset.** Your previous iCal, CalDAV, and REST API tokens have been invalidated.\n\n'
        + `**New iCal feed**\n\`\`\`\n${newIcalUrl}\n\`\`\`\n`
        + `**New CalDAV URL**\n\`\`\`\n${newCaldavUrl}\n\`\`\`\n`
        + `**New REST API token**\n\`\`\`\n${newToken}\n\`\`\``,
      ),
    )
    return
  }

  const guildId = i.location === 'guild' ? i.guild.id : null
  const channelId = i.rawInteraction.channel?.id ?? i.rawInteraction.channel_id ?? null

  // Discord's partial interaction guild has no name, so fall back to the bot's guild cache
  const guildName = guildId
    ? ((i.rawInteraction.guild as { name?: string } | undefined)?.name
      ?? getDiscordClient()?.guilds.cache.get(guildId)?.name
      ?? null)
    : null
  const channelName = i.rawInteraction.channel?.name ?? null

  const baseUrl = getPublicBaseUrl()
  const userToken = await signIcalToken({ userId })
  const caldavUrl = await buildCaldavUrl({ userId })

  const icalLines: string[] = [
    `**All your reminders**\n\`\`\`\n${await buildIcalUrl({ userId })}\n\`\`\``,
  ]

  if (guildId) {
    icalLines.push(`**Your reminders in ${guildName ?? 'this server'}**\n\`\`\`\n${await buildIcalUrl({ userId, guildId })}\n\`\`\``)
  }

  if (channelId) {
    icalLines.push(`**All reminders in ${channelName ? `#${channelName}` : 'this channel'}** (everyone's)\n\`\`\`\n${await buildIcalUrl({ channelId })}\n\`\`\``)
  }

  i.prompt(
    modal(
      text(`### iCal Subscription Feeds (read-only)\n${icalLines.join('\n')}`),
      text(`### CalDAV (Reminders & Tasks)\nUse this URL directly, or \`${baseUrl}/caldav/\` with your token as the password.\n\`\`\`\n${caldavUrl}\n\`\`\``),
      text(`### REST API\nDocs: ${baseUrl}/DOCS.md — send \`Authorization: Bearer <token>\` to \`${baseUrl}/api/v1\`:\n\`\`\`\n${userToken}\n\`\`\``),
      checkboxGroup()
        .as('reset')
        .withLabel('Reset API Key')
        .min(0)
        .max(1)
        .required(false)
        .addOption({
          label: 'Generate a new API key',
          value: 'reset',
        }),
    )
      .title('Calendar & API Links')
      .onSubmit(goto('reminders/ical-links')),
  )
})
