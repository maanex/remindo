import { MessageFlags, type Client, type TextChannel } from 'discord.js'
import { nanoid } from 'nanoid'
import { rrulestr } from 'rrule'
import { db, type Reminder } from '../db'
import { renderReminderComponents } from '../lib/reminder-ui'

export type ReminderData = Reminder & {
  subscribers: string[]
}

/**
 * Reminders live in one of three tiers:
 * - local:   one-off, due in < MAX_TIME_LOCAL. Memory only (id prefixed with LOCAL_PREFIX), lost on restart.
 * - hybrid:  persisted, due in < MAX_TIME_HYBRID. In the db and additionally held in memory with a timer.
 * - persisted: everything else. Only in the db, picked up by checkDueReminders shortly before it is due.
 * Triggered one-off reminders are kept (triggered_at set) for PRUNE_AFTER so they can still be snoozed.
 */
const MAX_TIME_LOCAL = 1000 * 30 // 30 seconds
const MAX_TIME_HYBRID = 1000 * 60 * 5 // 5 minutes
const CHECK_INTERVAL = 1000 * 30 // 30 seconds
const PRUNE_AFTER = 1000 * 60 * 60 * 24 // 24 hours
const LOCAL_PREFIX = 'local_'

type Timer = ReturnType<typeof setTimeout>

let discordClient: Client | null = null
let checkInterval: Timer | null = null
let initialCheck: Timer | null = null

export function getDiscordClient(): Client | null {
  return discordClient
}

const localOnly = new Map<string, ReminderData>()
const hybrid = new Map<string, ReminderData>()
const timers = new Map<string, Timer>()
const inFlight = new Set<string>()

function isLocal(id: string): boolean {
  return id.startsWith(LOCAL_PREFIX)
}

// --- Database Helpers ---

function getSubscribersFromDb(reminderId: string): string[] {
  return getSubscribersByReminder([ reminderId ]).get(reminderId) ?? []
}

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
    triggered_at: row.triggered_at ?? null,
    subscribers: subs.get(row.id) ?? [],
  }))
}

function saveReminderToDb(reminder: ReminderData) {
  db.query(`
    INSERT INTO reminder (id, time, title, channel_id, guild_id, source_id, rrule, snooze_count, created_at, triggered_at)
    VALUES ($id, $time, $title, $channel_id, $guild_id, $source_id, $rrule, $snooze_count, $created_at, $triggered_at)
  `).run({
    $id: reminder.id,
    $time: reminder.time,
    $title: reminder.title ?? null,
    $channel_id: reminder.channel_id,
    $guild_id: reminder.guild_id ?? null,
    $source_id: reminder.source_id ?? null,
    $rrule: reminder.rrule ?? null,
    $snooze_count: reminder.snooze_count,
    $created_at: reminder.created_at,
    $triggered_at: reminder.triggered_at ?? null,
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

function deleteReminderFromDb(id: string) {
  db.query(`DELETE FROM reminder WHERE id = $id`).run({ $id: id })
}

// --- Timer Helpers ---

function scheduleTimer(id: string, fn: () => void, delayMs: number) {
  clearTimer(id)
  const timer = setTimeout(fn, Math.max(0, delayMs))
  timers.set(id, timer)
}

function clearTimer(id: string) {
  const existing = timers.get(id)
  if (existing) {
    clearTimeout(existing)
    timers.delete(id)
  }
}

/** Puts a persisted reminder into the hybrid tier if it is due soon */
function scheduleIfDueSoon(data: ReminderData) {
  const delta = data.time - Date.now()
  if (delta >= MAX_TIME_HYBRID)
    return
  hybrid.set(data.id, data)
  scheduleTimer(data.id, () => triggerReminder(data), delta)
}

// --- Core Reminder Actions ---

export function getReminder(id: string): ReminderData | null {
  const inMemory = localOnly.get(id) ?? hybrid.get(id)
  if (inMemory)
    return inMemory

  const row = db.query(`SELECT * FROM reminder WHERE id = $id`).get({ $id: id }) as Reminder | null
  return row ? toReminderData([ row ])[0]! : null
}

export function deleteReminder(id: string) {
  clearTimer(id)
  localOnly.delete(id)
  hybrid.delete(id)
  deleteReminderFromDb(id)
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
  const delta = params.time - Date.now()
  const local = !params.rrule && delta < MAX_TIME_LOCAL

  const reminder: ReminderData = {
    id: (local ? LOCAL_PREFIX : '') + nanoid(),
    time: params.time,
    title: params.title ?? null,
    channel_id: params.channel_id,
    guild_id: params.guild_id ?? null,
    source_id: params.source_id ?? null,
    rrule: params.rrule ?? null,
    snooze_count: params.snooze_count ?? 0,
    created_at: Date.now(),
    triggered_at: null,
    subscribers: [ params.user_id ],
  }

  if (local) {
    localOnly.set(reminder.id, reminder)
    if (delta <= 0)
      await triggerReminder(reminder)
    else
      scheduleTimer(reminder.id, () => triggerReminder(reminder), delta)
    return reminder.id
  }

  saveReminderToDb(reminder)
  if (delta <= 0)
    await triggerReminder(reminder)
  else
    scheduleIfDueSoon(reminder)
  return reminder.id
}

export function subscribeUser(userId: string, reminderId: string): boolean {
  const local = localOnly.get(reminderId)
  if (local) {
    if (!local.subscribers.includes(userId)) local.subscribers.push(userId)
    return true
  }

  const hyb = hybrid.get(reminderId)
  if (hyb && !hyb.subscribers.includes(userId)) {
    hyb.subscribers.push(userId)
  }

  const res = db.query(`
    INSERT OR IGNORE INTO reminder_sub (reminder_id, user_id)
    VALUES ($reminder_id, $user_id)
  `).run({ $reminder_id: reminderId, $user_id: userId })

  return res.changes > 0
}

export function unsubscribeUser(userId: string, reminderId: string): { unsubscribed: boolean, deleted: boolean } {
  const local = localOnly.get(reminderId)
  if (local) {
    local.subscribers = local.subscribers.filter(id => id !== userId)
    if (local.subscribers.length === 0) {
      deleteReminder(reminderId)
      return { unsubscribed: true, deleted: true }
    }
    return { unsubscribed: true, deleted: false }
  }

  const hyb = hybrid.get(reminderId)
  if (hyb) {
    hyb.subscribers = hyb.subscribers.filter(id => id !== userId)
  }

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

  const reminders = toReminderData(rows)

  for (const local of localOnly.values()) {
    if (!local.triggered_at && local.subscribers.includes(userId)) {
      reminders.push(local)
    }
  }

  return reminders.sort((a, b) => a.time - b.time)
}

/**
 * Returns all active persisted reminders matching every provided filter.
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
    scheduleIfDueSoon(data)
    return true
  } catch (err) {
    console.error('Failed to calculate next occurrence for recurring reminder:', err)
    return false
  }
}

function pruneTriggeredReminders(now: number) {
  const pruneCutoff = now - PRUNE_AFTER
  try {
    db.query(`
      DELETE FROM reminder
      WHERE triggered_at IS NOT NULL AND triggered_at > 0 AND triggered_at < $pruneCutoff
    `).run({ $pruneCutoff: pruneCutoff })
  } catch (err) {
    console.error('Failed to prune old triggered reminders:', err)
  }

  for (const [ id, local ] of localOnly.entries()) {
    if (local.triggered_at && local.triggered_at < pruneCutoff)
      localOnly.delete(id)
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

  const pending = dueRows.filter(row => !hybrid.has(row.id) && !timers.has(row.id) && !inFlight.has(row.id))
  for (const data of toReminderData(pending)) {
    const delay = data.time - now
    if (delay <= 0)
      await triggerReminder(data)
    else
      scheduleTimer(data.id, () => triggerReminder(data), delay)
  }
}

export async function triggerReminder(data: ReminderData) {
  if (inFlight.has(data.id))
    return
  inFlight.add(data.id)

  try {
    clearTimer(data.id)
    hybrid.delete(data.id)

    // Authoritative check on subscribers
    if (!isLocal(data.id))
      data.subscribers = getSubscribersFromDb(data.id)

    if (!data.subscribers.length) {
      deleteReminder(data.id)
      return
    }

    const components = renderReminderComponents(data)
    if (!await sendToChannel(data, components))
      await sendAsDirectMessages(data, components)

    if (rollForwardRecurring(data))
      return

    // Mark as triggered; kept around for PRUNE_AFTER so it can still be snoozed
    data.triggered_at = Date.now()
    if (isLocal(data.id)) {
      localOnly.set(data.id, data)
    } else {
      db.query(`UPDATE reminder SET triggered_at = $now WHERE id = $id`).run({
        $now: data.triggered_at,
        $id: data.id,
      })
    }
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
