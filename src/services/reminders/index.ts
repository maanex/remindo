import { MessageFlags, type Client, type TextChannel } from 'discord.js'
import { nanoid } from 'nanoid'
import { rrulestr } from 'rrule'
import { db, type Reminder } from '../../db'
import { renderReminderComponents } from './ui'

export type ReminderData = Reminder & {
  subscribers: string[]
}

/**
 * All reminders live in the db, which is the single source of truth. Timers only handle precise timing:
 * every CHECK_INTERVAL, checkDueReminders arms a timer for each reminder due before the next check, and
 * reminders created already that close to their due time get one right away. Timers re-read the reminder
 * from the db when they fire.
 * Triggered one-off reminders are kept (triggered_at set) for PRUNE_AFTER so they can still be snoozed.
 */
const CHECK_INTERVAL = 1000 * 30 // 30 seconds
const PRUNE_AFTER = 1000 * 60 * 60 * 24 // 24 hours

type Timer = ReturnType<typeof setTimeout>

let discordClient: Client | null = null
let checkInterval: Timer | null = null
let initialCheck: Timer | null = null

export function getDiscordClient(): Client | null {
  return discordClient
}

const timers = new Map<string, Timer>()
const inFlight = new Set<string>()

// --- Database Helpers ---

/** Subscribers of all given reminders in one query, keyed by reminder id */
function getSubscribersByReminder(reminderIds: string[]): Map<string, string[]> {
  const subs = new Map<string, string[]>(reminderIds.map(id => [ id, [] ]))
  if (!reminderIds.length)
    return subs

  const rows = db.query(`
    SELECT reminder_id, user_id FROM reminder_sub
    WHERE reminder_id IN (SELECT value FROM json_each($ids))
  `).all({ $ids: JSON.stringify(reminderIds) }) as Array<{ reminder_id: string, user_id: string }>

  for (const row of rows)
    subs.get(row.reminder_id)?.push(row.user_id)
  return subs
}

function toReminderData(rows: Reminder[]): ReminderData[] {
  const subs = getSubscribersByReminder(rows.map(r => r.id))
  return rows.map(row => ({
    ...row,
    guild_id: row.guild_id ?? null,
    snooze_count: row.snooze_count ?? 0,
    trigger_count: row.trigger_count ?? 0,
    triggered_at: row.triggered_at ?? null,
    ended_by: row.ended_by ?? null,
    restarted_by: row.restarted_by ?? null,
    subscribers: subs.get(row.id) ?? [],
  }))
}

function saveReminderToDb(reminder: ReminderData) {
  db.query(`
    INSERT INTO reminder (id, time, title, channel_id, guild_id, source_id, rrule, snooze_count, trigger_count, created_at, triggered_at, ended_by, restarted_by)
    VALUES ($id, $time, $title, $channel_id, $guild_id, $source_id, $rrule, $snooze_count, $trigger_count, $created_at, $triggered_at, $ended_by, $restarted_by)
  `).run({
    $id: reminder.id,
    $time: reminder.time,
    $title: reminder.title ?? null,
    $channel_id: reminder.channel_id,
    $guild_id: reminder.guild_id ?? null,
    $source_id: reminder.source_id ?? null,
    $rrule: reminder.rrule ?? null,
    $snooze_count: reminder.snooze_count,
    $trigger_count: reminder.trigger_count,
    $created_at: reminder.created_at,
    $triggered_at: reminder.triggered_at ?? null,
    $ended_by: reminder.ended_by ?? null,
    $restarted_by: reminder.restarted_by ?? null,
  })

  for (const userId of reminder.subscribers) {
    db.query(`
      INSERT OR IGNORE INTO reminder_sub (reminder_id, user_id)
      VALUES ($reminder_id, $user_id)
    `).run({
      $reminder_id: reminder.id,
      $user_id: userId,
    })
  }
}

// --- Timers ---

function clearTimer(id: string) {
  const existing = timers.get(id)
  if (existing) {
    clearTimeout(existing)
    timers.delete(id)
  }
}

/** Arms a timer if the reminder is due before the next check would pick it up */
function scheduleIfDueSoon(id: string, time: number) {
  const delay = time - Date.now()
  if (delay >= CHECK_INTERVAL)
    return

  clearTimer(id)
  timers.set(id, setTimeout(() => {
    timers.delete(id)
    const reminder = getReminder(id)
    if (reminder && !reminder.triggered_at)
      triggerReminder(reminder).catch(err => console.error(`Failed to trigger reminder ${id}:`, err))
  }, Math.max(0, delay)))
}

// --- Core Reminder Actions ---

export function getReminder(id: string): ReminderData | null {
  const row = db.query(`SELECT * FROM reminder WHERE id = $id`).get({ $id: id }) as Reminder | null
  return row ? toReminderData([ row ])[0]! : null
}

export function deleteReminder(id: string) {
  clearTimer(id)
  db.query(`DELETE FROM reminder WHERE id = $id`).run({ $id: id })
}

export async function registerReminder(params: {
  time: number
  title?: string | null
  channel_id: string
  guild_id?: string | null
  source_id?: string | null
  rrule?: string | null
  snooze_count?: number
  user_id: string
}): Promise<string> {
  const reminder: ReminderData = {
    id: nanoid(),
    time: params.time,
    title: params.title ?? null,
    channel_id: params.channel_id,
    guild_id: params.guild_id ?? null,
    source_id: params.source_id ?? null,
    rrule: params.rrule ?? null,
    snooze_count: params.snooze_count ?? 0,
    trigger_count: 0,
    created_at: Date.now(),
    triggered_at: null,
    ended_by: null,
    restarted_by: null,
    subscribers: [ params.user_id ],
  }

  saveReminderToDb(reminder)
  if (reminder.time <= Date.now())
    await triggerReminder(reminder)
  else
    scheduleIfDueSoon(reminder.id, reminder.time)
  return reminder.id
}

/** Saves an already-triggered one-off copy (e.g. forwarded to DMs) so it can be snoozed without firing again */
export function createTriggeredCopy(params: {
  title?: string | null
  channel_id: string
  guild_id?: string | null
  snooze_count?: number
  user_id: string
}): ReminderData {
  const now = Date.now()
  const reminder: ReminderData = {
    id: nanoid(),
    time: now,
    title: params.title ?? null,
    channel_id: params.channel_id,
    guild_id: params.guild_id ?? null,
    source_id: null,
    rrule: null,
    snooze_count: params.snooze_count ?? 0,
    trigger_count: 1,
    created_at: now,
    triggered_at: now,
    ended_by: null,
    restarted_by: null,
    subscribers: [ params.user_id ],
  }

  saveReminderToDb(reminder)
  return reminder
}

/** Returns false if the user was already subscribed */
export function subscribeUser(userId: string, reminderId: string): boolean {
  const res = db.query(`
    INSERT OR IGNORE INTO reminder_sub (reminder_id, user_id)
    VALUES ($reminder_id, $user_id)
  `).run({ $reminder_id: reminderId, $user_id: userId })

  return res.changes > 0
}

/** Removes the user; deletes the reminder if nobody is left */
export function unsubscribeUser(userId: string, reminderId: string): { unsubscribed: boolean, deleted: boolean } {
  db.query(`
    DELETE FROM reminder_sub
    WHERE reminder_id = $reminder_id AND user_id = $user_id
  `).run({ $reminder_id: reminderId, $user_id: userId })

  const remaining = db.query(`
    SELECT COUNT(*) as count FROM reminder_sub WHERE reminder_id = $reminder_id
  `).get({ $reminder_id: reminderId }) as { count: number } | null

  if (!remaining || remaining.count === 0) {
    deleteReminder(reminderId)
    return { unsubscribed: true, deleted: true }
  }

  return { unsubscribed: true, deleted: false }
}

export function getRemindersForUser(userId: string): ReminderData[] {
  const rows = db.query(`
    SELECT r.* FROM reminder r
    JOIN reminder_sub rs ON r.id = rs.reminder_id
    WHERE rs.user_id = $userId AND (r.triggered_at IS NULL OR r.triggered_at = 0)
    ORDER BY r.time ASC
  `).all({ $userId: userId }) as Reminder[]

  return toReminderData(rows)
}

/**
 * Returns all active reminders matching every provided filter.
 * At least one filter must be set.
 */
export function getRemindersByScope(scope: { userId?: string, guildId?: string, channelId?: string }): Reminder[] {
  const conditions = [ '(r.triggered_at IS NULL OR r.triggered_at = 0)' ]
  const params: Record<string, string> = {}

  if (scope.userId) {
    conditions.push('EXISTS (SELECT 1 FROM reminder_sub rs WHERE rs.reminder_id = r.id AND rs.user_id = $userId)')
    params.$userId = scope.userId
  }
  if (scope.guildId) {
    conditions.push('r.guild_id = $guildId')
    params.$guildId = scope.guildId
  }
  if (scope.channelId) {
    conditions.push('r.channel_id = $channelId')
    params.$channelId = scope.channelId
  }

  if (Object.keys(params).length === 0)
    return []

  return db.query(`
    SELECT r.* FROM reminder r
    WHERE ${conditions.join(' AND ')}
    ORDER BY r.time ASC
  `).all(params as any) as Reminder[]
}

/** Builds a discord link to the reminder's source message (or channel if there is none) */
export function getReminderJumpUrl(r: Pick<Reminder, 'channel_id' | 'guild_id' | 'source_id'>, fallbackGuildId?: string | null): string {
  const channel = discordClient?.channels?.resolve?.(r.channel_id) as TextChannel | null | undefined
  const scope = r.guild_id ?? channel?.guildId ?? fallbackGuildId ?? '@me'
  return r.source_id
    ? `https://discord.com/channels/${scope}/${r.channel_id}/${r.source_id}`
    : `https://discord.com/channels/${scope}/${r.channel_id}`
}

export function getNextOccurrenceTime(reminder: Pick<Reminder, 'rrule' | 'time'>, now = Date.now()): number | null {
  if (!reminder.rrule)
    return reminder.time > now ? reminder.time : null
  try {
    const rule = rrulestr(reminder.rrule)
    const nextDate = rule.after(new Date(now))
    return nextDate ? nextDate.getTime() : null
  } catch (err) {
    console.error('Failed to calculate next occurrence for recurring reminder:', err)
    return null
  }
}

/** Stops a recurring reminder for everyone; keeps it in DB for PRUNE_AFTER so it can be restarted or moved to DMs */
export function endReminder(id: string, userId: string): ReminderData | null {
  const reminder = getReminder(id)
  if (!reminder)
    return null

  clearTimer(id)
  const now = Date.now()
  db.query(`
    UPDATE reminder
    SET triggered_at = $now, ended_by = $endedBy
    WHERE id = $id
  `).run({
    $now: now,
    $endedBy: userId,
    $id: id,
  })

  return {
    ...reminder,
    triggered_at: now,
    ended_by: userId,
  }
}

/** Re-enables a previously ended recurring reminder in its original channel */
export function restartReminder(id: string, userId: string): ReminderData | null {
  const reminder = getReminder(id)
  if (!reminder)
    return null

  const now = Date.now()
  const nextTime = reminder.time > now
    ? reminder.time
    : getNextOccurrenceTime(reminder, now)
  if (!nextTime)
    return null

  db.query(`
    UPDATE reminder
    SET triggered_at = NULL, time = $time, restarted_by = $restartedBy
    WHERE id = $id
  `).run({
    $time: nextTime,
    $restartedBy: userId,
    $id: id,
  })

  scheduleIfDueSoon(id, nextTime)

  return {
    ...reminder,
    time: nextTime,
    triggered_at: null,
    restarted_by: userId,
  }
}

// --- Recurrence & Dispatch ---

/** Moves a recurring reminder to its next occurrence. Returns false if it is not recurring or has no next occurrence. */
function rollForwardRecurring(data: ReminderData): boolean {
  if (!data.rrule) return false
  try {
    const rule = rrulestr(data.rrule)
    const nextDate = rule.after(new Date(Math.max(Date.now(), data.time)))
    if (!nextDate) return false

    data.time = nextDate.getTime()
    db.query(`UPDATE reminder SET time = $time WHERE id = $id`).run({
      $time: data.time,
      $id: data.id,
    })
    scheduleIfDueSoon(data.id, data.time)
    return true
  } catch (err) {
    console.error('Failed to calculate next occurrence for recurring reminder:', err)
    return false
  }
}

function pruneTriggeredReminders(now: number) {
  try {
    db.query(`
      DELETE FROM reminder
      WHERE triggered_at IS NOT NULL AND triggered_at > 0 AND triggered_at < $pruneCutoff
    `).run({ $pruneCutoff: now - PRUNE_AFTER })
  } catch (err) {
    console.error('Failed to prune old triggered reminders:', err)
  }
}

export async function checkDueReminders() {
  const now = Date.now()
  pruneTriggeredReminders(now)

  const dueRows = db.query(`
    SELECT * FROM reminder
    WHERE (triggered_at IS NULL OR triggered_at = 0) AND time <= $cutoff
    ORDER BY time ASC
  `).all({ $cutoff: now + CHECK_INTERVAL }) as Reminder[]

  const pending = dueRows.filter(row => !timers.has(row.id) && !inFlight.has(row.id))
  for (const data of toReminderData(pending)) {
    if (data.time <= now)
      await triggerReminder(data)
    else
      scheduleIfDueSoon(data.id, data.time)
  }
}

export async function triggerReminder(data: ReminderData) {
  if (inFlight.has(data.id))
    return
  inFlight.add(data.id)

  try {
    clearTimer(data.id)

    // the caller's copy may be stale (e.g. someone subscribed since it was loaded)
    data.subscribers = getSubscribersByReminder([ data.id ]).get(data.id) ?? []
    if (!data.subscribers.length) {
      deleteReminder(data.id)
      return
    }

    data.trigger_count = (data.trigger_count ?? 0) + 1
    db.query(`UPDATE reminder SET trigger_count = $count WHERE id = $id`).run({
      $count: data.trigger_count,
      $id: data.id,
    })

    const components = renderReminderComponents(data)
    if (!await sendToChannel(data, components))
      await sendAsDirectMessages(data, components)

    if (rollForwardRecurring(data))
      return

    // Mark as triggered; kept around for PRUNE_AFTER so it can still be snoozed
    data.triggered_at = Date.now()
    db.query(`UPDATE reminder SET triggered_at = $now WHERE id = $id`).run({
      $now: data.triggered_at,
      $id: data.id,
    })
  } finally {
    inFlight.delete(data.id)
  }
}

async function sendToChannel(data: ReminderData, components: any[]): Promise<boolean> {
  try {
    const channel = await discordClient?.channels.fetch(data.channel_id)
    if (!channel?.isTextBased())
      return false

    await (channel as TextChannel).send({
      components,
      flags: MessageFlags.IsComponentsV2,
      reply: data.source_id
        ? { messageReference: data.source_id, failIfNotExists: false }
        : undefined,
      allowedMentions: {
        users: data.subscribers,
        repliedUser: false,
      },
    })
    return true
  } catch (err) {
    console.error(`Failed to send reminder in channel ${data.channel_id}:`, err)
    return false
  }
}

/** Fallback when the channel is unreachable: DM every subscriber */
async function sendAsDirectMessages(data: ReminderData, components: any[]) {
  if (!discordClient) return

  for (const sub of data.subscribers) {
    try {
      const user = await discordClient.users.fetch(sub)
      const dm = user.dmChannel ?? await user.createDM()
      await dm.send({
        components,
        flags: MessageFlags.IsComponentsV2,
      })
    } catch (err) {
      console.error(`Failed to send backup DM reminder to user ${sub}:`, err)
    }
  }
}

// --- Service Lifecycle ---

export function initReminders(client: Client) {
  discordClient = client
  const check = () => checkDueReminders()
    .catch(err => console.error('Failed to check due reminders:', err))
  checkInterval = setInterval(check, CHECK_INTERVAL)
  initialCheck = setTimeout(check, 1_000)
}

export function stopReminders() {
  if (checkInterval) {
    clearInterval(checkInterval)
    checkInterval = null
  }
  if (initialCheck) {
    clearTimeout(initialCheck)
    initialCheck = null
  }
  for (const timer of timers.values()) {
    clearTimeout(timer)
  }
  timers.clear()
}
