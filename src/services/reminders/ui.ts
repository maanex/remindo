import { button, container, menuItem, overflowMenu, section, selectString, text } from 'cordo/components'
import { goto } from 'cordo/functions'
import { ms } from '../../lib/ms'
import { renderCordoComponents } from '../../lib/cordo'
import { Emojis } from '../emojis'
import type { ReminderData } from './index'

const SNOOZE_OPTIONS = [
  { label: '10 minutes', value: ms('10m').toString() },
  { label: '30 minutes', value: ms('30m').toString() },
  { label: '1 hour', value: ms('1h').toString() },
  { label: '2 hours', value: ms('2h').toString() },
  { label: '3 hours', value: ms('3h').toString() },
  { label: '12 hours', value: ms('12h').toString() },
  { label: '1 day', value: ms('1d').toString() },
  { label: '2 days', value: ms('2d').toString() },
  { label: '5 days', value: ms('5d').toString() },
  { label: 'Surprise me', value: 'surprise' },
  { label: 'Custom duration', value: 'custom' },
]

export function formatReminderTitle(title?: string | null, snoozeCount = 0): string {
  const baseTitle = title ? title : '*No description*'
  if (snoozeCount === 1)
    return `[Snoozed] ${baseTitle}`
  if (snoozeCount > 1)
    return `[Snoozed ${snoozeCount}x] ${baseTitle}`
  return baseTitle
}

export type ReminderComponentOpts = {
  snoozeOpen?: boolean
  snoozeText?: string
  snoozePlaceholder?: string
  ended?: boolean
  restarted?: boolean
}

function buildNormalOverflowMenu(data: ReminderData) {
  const menu = overflowMenu()
    .group(
      menuItem()
        .label('Snooze for 2 hours')
        .emoji(Emojis.zzz)
        .onClick(goto(`reminders/${data.id}/snooze/2h`)),
      menuItem()
        .label('Snooze until tomorrow')
        .emoji(Emojis.empty)
        .onClick(goto(`reminders/${data.id}/snooze/tomorrow`)),
      menuItem()
        .label('Snooze custom duration')
        .emoji(Emojis.empty)
        .onClick(goto(`reminders/${data.id}/snooze/custom`)),
    )
    .group(
      menuItem()
        .label('Convert to task')
        .emoji(Emojis.task)
        .onClick(goto(`reminders/${data.id}/to-task`, { private: true, asReply: true })),
      ...(data.guild_id
        ? [
            menuItem()
              .label('Send to DMs')
              .emoji(Emojis.empty)
              .onClick(goto(`reminders/${data.id}/send-to-dm`, { private: true, asReply: true })),
          ]
        : []),
    )

  if (data.rrule && data.trigger_count > 4) {
    menu.group(
      menuItem()
        .label('End for everyone')
        .description('"Shut the fuck up"')
        .emoji(Emojis.stop)
        .style('danger')
        .onClick(goto(`reminders/${data.id}/end`)),
    )
  }

  return menu
}

/** The message a reminder fires with, plus its snooze / ended states */
export function buildReminderComponents(data: ReminderData, opts?: ReminderComponentOpts) {
  const content = formatReminderTitle(data.title, data.snooze_count)
  const pings = (data.rrule ? '🔄 ' : '')
    + data.subscribers.map(s => `<@${s}>`).join(' ')
    + ((data.subscribers.length > 1) ? '\n' : '')

  if (opts?.ended) {
    return [
      text(pings, content),
      container(
        section(
          text(`Ended for everyone by <@${data.ended_by}>`),
        ).decorate(
          overflowMenu().group(
            menuItem()
              .label('Restart')
              .emoji('🔄')
              .onClick(goto(`reminders/${data.id}/restart/channel`)),
            menuItem()
              .label('Continue in my DMs')
              .emoji('📩')
              .onClick(goto(`reminders/${data.id}/restart/dm`, { private: true, asReply: true })),
          ),
        ),
      ),
    ]
  }

  if (opts?.restarted) {
    const statusText = data.ended_by
      ? `Ended for everyone by <@${data.ended_by}>\nUndone by <@${data.restarted_by}>`
      : `Undone by <@${data.restarted_by}>`

    return [
      section(
        text(pings, content),
      ).decorate(buildNormalOverflowMenu(data)),
      container(
        text(statusText),
      ),
    ]
  }

  if (opts?.snoozeOpen) {
    return [
      text(pings, content),
      selectString()
        .placeholder(opts.snoozePlaceholder ?? 'Select Snooze Delay')
        .setOptions(SNOOZE_OPTIONS)
        .onSubmit(goto(`reminders/${data.id}/snooze`))
    ]
  }
  if (opts?.snoozeText) {
    return [
      text(pings, content),
      button()
        .emoji(Emojis.zzz)
        .label(opts.snoozeText)
        .style('secondary')
        .onClick(goto(`reminders/${data.id}/subscribe`, { private: true, asReply: true })),
    ]
  }

  return [
    section(
      text(pings, content),
    ).decorate(buildNormalOverflowMenu(data)),
  ]
}

export function renderReminderComponents(data: ReminderData, opts?: ReminderComponentOpts): any[] {
  return renderCordoComponents(buildReminderComponents(data, opts))
}
