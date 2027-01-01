import { afterEach, beforeAll, describe, expect, it, mock } from 'bun:test'
import type { Client } from 'discord.js'

// rendering needs a mounted cordo instance; the service only passes the result through
mock.module('../../../src/services/reminders/ui', () => ({
  renderReminderComponents: () => [],
}))

const { db } = await import('../../../src/db')
const {
  checkDueReminders,
  endReminder,
  getReminder,
  getRemindersForUser,
  initReminders,
  registerReminder,
  restartReminder,
  stopReminders,
  subscribeUser,
  unsubscribeUser,
} = await import('../../../src/services/reminders/index')

type Sent = { channelId?: string, userId?: string, allowedUsers?: string[] }

const sent: Sent[] = []
let channelReachable = true

const fakeClient = {
  channels: {
    fetch: async (channelId: string) => channelReachable
      ? {
          isTextBased: () => true,
          send: async (msg: any) => { sent.push({ channelId, allowedUsers: msg.allowedMentions?.users }) },
        }
      : null,
    resolve: () => null,
  },
  users: {
    fetch: async (userId: string) => ({
      dmChannel: null,
      createDM: async () => ({
        send: async () => { sent.push({ userId }) },
      }),
    }),
  },
} as unknown as Client

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

function dbRow(id: string) {
  return db.query('SELECT * FROM reminder WHERE id = $id').get({ $id: id }) as any
}

function base(overrides: Partial<Parameters<typeof registerReminder>[0]> = {}) {
  return { time: Date.now() + HOUR, channel_id: 'chan', user_id: 'alice', ...overrides }
}

beforeAll(() => {
  initReminders(fakeClient)
  stopReminders() // keep the client, drop the background interval
})

afterEach(() => {
  stopReminders()
  sent.length = 0
  channelReachable = true
})

describe('registerReminder', () => {
  it('persists reminders that are far away without firing them', async () => {
    const id = await registerReminder(base({ title: 'later' }))

    expect(dbRow(id).title).toBe('later')
    expect((getReminder(id))?.subscribers).toEqual([ 'alice' ])
    expect(sent).toHaveLength(0)
  })

  it('persists reminders due within seconds and fires them on time', async () => {
    const id = await registerReminder(base({ time: Date.now() + 20 }))

    expect(dbRow(id)).not.toBeNull()
    expect(sent).toHaveLength(0)

    await sleep(60)
    expect(sent).toEqual([ { channelId: 'chan', allowedUsers: [ 'alice' ] } ])
    // still retrievable after firing so it can be snoozed
    expect((getReminder(id))?.triggered_at).toBeGreaterThan(0)
  })

  it('fires reminders in the past immediately', async () => {
    const id = await registerReminder(base({ time: Date.now() - MINUTE, user_id: 'past-user' }))

    expect(sent).toHaveLength(1)
    expect((getReminder(id))?.triggered_at).toBeGreaterThan(0)
    expect(getRemindersForUser('past-user')).toHaveLength(0)
  })

  it('keeps the snooze count', async () => {
    const id = await registerReminder(base({ snooze_count: 2 }))
    expect(dbRow(id).snooze_count).toBe(2)
  })
})

describe('recurring reminders', () => {
  it('rolls forward to the next occurrence instead of being marked triggered', async () => {
    const id = await registerReminder(base({
      time: Date.now() - MINUTE,
      rrule: 'FREQ=DAILY',
    }))

    expect(sent).toHaveLength(1)
    const row = dbRow(id)
    expect(row.triggered_at).toBeNull()
    expect(row.time).toBeGreaterThan(Date.now())
  })
})

describe('checkDueReminders', () => {
  it('fires persisted reminders once they are due', async () => {
    const id = await registerReminder(base())
    db.query('UPDATE reminder SET time = $time WHERE id = $id').run({ $time: Date.now() - 1000, $id: id })

    await checkDueReminders()
    expect(sent).toHaveLength(1)
    expect(dbRow(id).triggered_at).toBeGreaterThan(0)

    // already triggered: not fired again
    await checkDueReminders()
    expect(sent).toHaveLength(1)
  })

  it('prunes reminders triggered more than a day ago', async () => {
    const id = await registerReminder(base())
    db.query('UPDATE reminder SET triggered_at = $t WHERE id = $id').run({ $t: Date.now() - 25 * HOUR, $id: id })

    await checkDueReminders()
    expect(dbRow(id)).toBeNull()
  })
})

describe('delivery', () => {
  it('pings every subscriber', async () => {
    const id = await registerReminder(base())
    subscribeUser('bob', id)
    db.query('UPDATE reminder SET time = $time WHERE id = $id').run({ $time: Date.now() - 1000, $id: id })

    await checkDueReminders()
    expect(sent).toEqual([ { channelId: 'chan', allowedUsers: [ 'alice', 'bob' ] } ])
  })

  it('falls back to DMs when the channel is unreachable', async () => {
    channelReachable = false
    const id = await registerReminder(base({ time: Date.now() - MINUTE }))
    subscribeUser('bob', id)

    // already fired for alice alone before bob subscribed
    expect(sent).toEqual([ { userId: 'alice' } ])
  })
})

describe('subscriptions', () => {
  it('subscribes and unsubscribes users', async () => {
    const id = await registerReminder(base())

    expect(subscribeUser('bob', id)).toBe(true)
    expect(subscribeUser('bob', id)).toBe(false) // already subscribed
    expect((getReminder(id))?.subscribers.sort()).toEqual([ 'alice', 'bob' ])

    expect(unsubscribeUser('bob', id)).toEqual({ unsubscribed: true, deleted: false })
    expect((getReminder(id))?.subscribers).toEqual([ 'alice' ])
  })

  it('deletes the reminder when the last subscriber leaves', async () => {
    const id = await registerReminder(base())

    expect(unsubscribeUser('alice', id)).toEqual({ unsubscribed: true, deleted: true })
    expect(getReminder(id)).toBeNull()
  })

  it('cancels the pending timer when the last subscriber leaves', async () => {
    const id = await registerReminder(base({ time: Date.now() + 20 }))

    expect(unsubscribeUser('alice', id)).toEqual({ unsubscribed: true, deleted: true })
    expect(getReminder(id)).toBeNull()
    await sleep(60)
    expect(sent).toHaveLength(0)
  })

  it('pings users who subscribe after the timer was armed', async () => {
    const id = await registerReminder(base({ time: Date.now() + 20 }))
    subscribeUser('bob', id)

    await sleep(60)
    expect(sent).toEqual([ { channelId: 'chan', allowedUsers: [ 'alice', 'bob' ] } ])
  })

  it('does not fire twice when the due check runs while a timer is armed', async () => {
    await registerReminder(base({ time: Date.now() + 20 }))
    await checkDueReminders()

    await sleep(60)
    expect(sent).toHaveLength(1)
  })

  it('lists active reminders for a user sorted by time', async () => {
    const later = await registerReminder(base({ user_id: 'lister', time: Date.now() + 2 * HOUR }))
    const sooner = await registerReminder(base({ user_id: 'lister', time: Date.now() + 10_000 }))

    expect((getRemindersForUser('lister')).map(r => r.id)).toEqual([ sooner, later ])
  })
})

describe('endReminder and restartReminder', () => {
  it('ends and restarts a recurring reminder while tracking ended_by and restarted_by', async () => {
    const past = Date.now() - 1000
    const id = await registerReminder(base({
      time: past,
      rrule: 'RRULE:FREQ=DAILY;INTERVAL=1',
    }))

    // First firing increments trigger_count to 1 and rolls forward
    expect(getReminder(id)?.trigger_count).toBe(1)
    expect(getRemindersForUser('alice').map(r => r.id)).toContain(id)

    // Ending marks triggered_at + ended_by and hides it from active reminders
    const ended = endReminder(id, 'bob')
    expect(ended?.ended_by).toBe('bob')
    expect(ended?.triggered_at).toBeGreaterThan(0)
    expect(getRemindersForUser('alice').map(r => r.id)).not.toContain(id)

    // Restarting clears triggered_at, records restarted_by, and keeps ended_by
    const restarted = restartReminder(id, 'alice')
    expect(restarted?.triggered_at).toBeNull()
    expect(restarted?.ended_by).toBe('bob')
    expect(restarted?.restarted_by).toBe('alice')
    expect(restarted?.time).toBeGreaterThan(Date.now())
    expect(getRemindersForUser('alice').map(r => r.id)).toContain(id)

    // Ending a second time updates ended_by while preserving restarted_by
    const endedAgain = endReminder(id, 'charlie')
    expect(endedAgain?.ended_by).toBe('charlie')
    expect(endedAgain?.restarted_by).toBe('alice')
  })
})
