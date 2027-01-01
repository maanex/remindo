import { beforeEach, describe, expect, it } from 'bun:test'
import { API_MAX_TASKS, API_RATE_LIMIT_WRITE } from '../../src/constants'
import { db } from '../../src/db'
import { app } from '../../src/server'
import { resetRateLimits } from '../../src/server/rate-limit'
import { registerReminder } from '../../src/services/reminders'
import { rotateUserToken, signIcalToken } from '../../src/services/reminders/ical'
import { createTask, getTask } from '../../src/services/tasks'

describe('HTTP Server: iCal, CalDAV, REST API, and DOCS.md', () => {
  beforeEach(() => {
    db.exec('DELETE FROM reminder_sub')
    db.exec('DELETE FROM reminder')
    db.exec('DELETE FROM task')
    resetRateLimits()
  })

  it('serves published DOCS.md at /DOCS.md and /api/v1/DOCS.md', async () => {
    const res1 = await app.request('/DOCS.md')
    expect(res1.status).toBe(200)
    expect(res1.headers.get('content-type')).toContain('text/markdown')
    const text1 = await res1.text()
    expect(text1).toContain('Remindo')
    expect(text1).toContain('/api/v1/tasks')
    expect(text1).toContain('/caldav')

    const res2 = await app.request('/api/v1/DOCS.md')
    expect(res2.status).toBe(200)
    expect(await res2.text()).toBe(text1)
  })

  it('keeps the existing /ical/:token endpoint working', async () => {
    await registerReminder({
      time: Date.now() + 60_000,
      title: 'Check feed',
      channel_id: 'ch1',
      guild_id: 'g1',
      user_id: 'u1',
    })
    const token = await signIcalToken({ userId: 'u1' })
    const res = await app.request(`/ical/${token}.ics`)
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('BEGIN:VCALENDAR')
    expect(body).toContain('SUMMARY:Check feed')
  })

  it('invalidates old user tokens when rotated and accepts the new token', async () => {
    const oldToken = await signIcalToken({ userId: 'rot-user' })
    expect((await app.request('/api/v1/me', { headers: { Authorization: `Bearer ${oldToken}` } })).status).toBe(200)

    rotateUserToken('rot-user')
    const newToken = await signIcalToken({ userId: 'rot-user' })
    expect(newToken).not.toBe(oldToken)

    // Old token is rejected across REST, iCal, and CalDAV
    expect((await app.request('/api/v1/me', { headers: { Authorization: `Bearer ${oldToken}` } })).status).toBe(401)
    expect((await app.request(`/ical/${oldToken}`)).status).toBe(404)
    expect((await app.request(`/caldav/${oldToken}/`, { method: 'PROPFIND' })).status).toBe(401)

    // New token works
    expect((await app.request('/api/v1/me', { headers: { Authorization: `Bearer ${newToken}` } })).status).toBe(200)
    expect((await app.request(`/ical/${newToken}`)).status).toBe(200)
    expect((await app.request(`/caldav/${newToken}/`, { method: 'PROPFIND' })).status).toBe(207)
  })

  describe('REST API (/api/v1)', () => {
    it('supports health, auth verification, reminders read/delete, and tasks CRUD', async () => {
      const health = await app.request('/api/v1/health')
      expect(health.status).toBe(200)
      expect(await health.json()).toEqual({ ok: true })

      // Unauthenticated -> 401
      expect((await app.request('/api/v1/me')).status).toBe(401)
      expect((await app.request('/api/v1/tasks')).status).toBe(401)

      const userToken = await signIcalToken({ userId: 'u1' })
      const channelToken = await signIcalToken({ channelId: 'ch1' })
      const authHeaders = { Authorization: `Bearer ${userToken}` }

      const meRes = await app.request('/api/v1/me', { headers: authHeaders })
      expect(meRes.status).toBe(200)
      expect(await meRes.json()).toEqual({ scope: { userId: 'u1' } })

      // Reminders read & delete
      const remId = await registerReminder({
        time: Date.now() + 3_600_000,
        title: 'Water plants',
        channel_id: 'ch1',
        guild_id: 'g1',
        user_id: 'u1',
      })

      const remList = await app.request('/api/v1/reminders', { headers: authHeaders })
      expect(remList.status).toBe(200)
      const remListJson = await remList.json() as any
      expect(remListJson.reminders).toHaveLength(1)
      expect(remListJson.reminders[0].id).toBe(remId)
      expect(remListJson.reminders[0].title).toBe('Water plants')
      expect(typeof remListJson.reminders[0].time).toBe('string')
      expect(typeof remListJson.reminders[0].created_at).toBe('string')
      expect(remListJson.reminders[0].url).toContain('discord.com/channels/g1/ch1')
      expect(remListJson.reminders[0].time_iso).toBeUndefined()
      expect(remListJson.reminders[0].created_at_iso).toBeUndefined()
      expect(remListJson.reminders[0].jump_url).toBeUndefined()

      // Channel-only token can read channel reminders but cannot delete them or access tasks
      const chRead = await app.request('/api/v1/reminders', { headers: { Authorization: `Bearer ${channelToken}` } })
      expect(chRead.status).toBe(200)
      expect(((await chRead.json()) as any).reminders).toHaveLength(1)

      const chDel = await app.request(`/api/v1/reminders/${remId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${channelToken}` },
      })
      expect(chDel.status).toBe(403)

      const chTasks = await app.request('/api/v1/tasks', {
        headers: { Authorization: `Bearer ${channelToken}` },
      })
      expect(chTasks.status).toBe(403)

      // User token can delete reminder
      const delRem = await app.request(`/api/v1/reminders/${remId}`, {
        method: 'DELETE',
        headers: authHeaders,
      })
      expect(delRem.status).toBe(200)
      expect(await delRem.json()).toEqual({ deleted: true, reminder_deleted: true })

      // Tasks CRUD
      const createRes = await app.request('/api/v1/tasks', {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Ship CalDAV', description: 'With tests' }),
      })
      expect(createRes.status).toBe(201)
      const created = ((await createRes.json()) as any).task
      expect(created.title).toBe('Ship CalDAV')
      expect(created.description).toBe('With tests')
      expect(created.completed).toBe(false)
      expect(typeof created.created_at).toBe('string')
      expect(typeof created.updated_at).toBe('string')
      expect(created.created_at_iso).toBeUndefined()
      expect(created.updated_at_iso).toBeUndefined()

      // Complete via PATCH
      const compRes = await app.request(`/api/v1/tasks/${created.id}`, {
        method: 'PATCH',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ completed: true }),
      })
      expect(compRes.status).toBe(200)
      expect(((await compRes.json()) as any).task.completed).toBe(true)

      // List with include_completed=false excludes it; default includes it
      const listAll = await app.request('/api/v1/tasks', { headers: authHeaders })
      expect(((await listAll.json()) as any).tasks).toHaveLength(1)

      const listActive = await app.request('/api/v1/tasks?include_completed=false', { headers: authHeaders })
      expect(((await listActive.json()) as any).tasks).toHaveLength(0)

      // Patch
      const patchRes = await app.request(`/api/v1/tasks/${created.id}`, {
        method: 'PATCH',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Ship CalDAV & REST', completed: false }),
      })
      expect(patchRes.status).toBe(200)
      const patched = ((await patchRes.json()) as any).task
      expect(patched.title).toBe('Ship CalDAV & REST')
      expect(patched.completed).toBe(false)

      // Delete
      const delTask = await app.request(`/api/v1/tasks/${created.id}`, {
        method: 'DELETE',
        headers: authHeaders,
      })
      expect(delTask.status).toBe(200)
      expect(await delTask.json()).toEqual({ deleted: true })
      expect(getTask(created.id)).toBeNull()
    })
  })

  describe('CalDAV API (/caldav)', () => {
    it('redirects /.well-known/caldav and challenges unauthenticated requests', async () => {
      const wellKnown = await app.request('/.well-known/caldav')
      expect(wellKnown.status).toBe(301)
      expect(wellKnown.headers.get('location')).toBe('/caldav/')

      const unauth = await app.request('/caldav/', { method: 'PROPFIND' })
      expect(unauth.status).toBe(401)
      expect(unauth.headers.get('www-authenticate')).toContain('Basic')
    })

    it('supports discovery, reading & deleting reminders, and reading & writing tasks via URL token and Basic Auth', async () => {
      const remId = await registerReminder({
        time: Date.now() + 3_600_000,
        title: 'Dentist appointment',
        channel_id: 'ch1',
        guild_id: 'g1',
        user_id: 'u1',
      })
      const existingTask = createTask({ user_id: 'u1', title: 'Buy coffee' })

      const token = await signIcalToken({ userId: 'u1' })
      const basicAuth = `Basic ${Buffer.from(`user:${token}`).toString('base64')}`

      // Discovery via Basic Auth on /caldav/
      const rootProp = await app.request('/caldav/', {
        method: 'PROPFIND',
        headers: { Authorization: basicAuth, Depth: '0' },
      })
      expect(rootProp.status).toBe(207)
      expect(await rootProp.text()).toContain('/caldav/principal/')

      // Calendar home set via URL token lists both reminders and tasks collections
      const homeProp = await app.request(`/caldav/${token}/calendars/`, {
        method: 'PROPFIND',
        headers: { Depth: '1' },
      })
      expect(homeProp.status).toBe(207)
      const homeXml = await homeProp.text()
      expect(homeXml).toContain(`/caldav/${token}/calendars/reminders/`)
      expect(homeXml).toContain(`/caldav/${token}/calendars/tasks/`)
      expect(homeXml).toContain('<C:comp name="VEVENT"/>')
      expect(homeXml).toContain('<C:comp name="VTODO"/>')

      // REPORT calendar-query on reminders returns VEVENT
      const remReport = await app.request(`/caldav/${token}/calendars/reminders/`, {
        method: 'REPORT',
        body: '<C:calendar-query xmlns:C="urn:ietf:params:xml:ns:caldav"/>',
      })
      expect(remReport.status).toBe(207)
      const remReportXml = await remReport.text()
      expect(remReportXml).toContain('Dentist appointment')
      expect(remReportXml).toContain(`${remId}.ics`)

      // PUT on reminder is 405 Method Not Allowed
      const remPut = await app.request(`/caldav/${token}/calendars/reminders/${remId}.ics`, {
        method: 'PUT',
        body: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n',
      })
      expect(remPut.status).toBe(405)

      // DELETE on reminder unsubscribes/deletes it
      const remDel = await app.request(`/caldav/${token}/calendars/reminders/${remId}.ics`, {
        method: 'DELETE',
      })
      expect(remDel.status).toBe(204)
      expect((await app.request(`/caldav/${token}/calendars/reminders/${remId}.ics`)).status).toBe(404)

      // GET existing task as VTODO
      const taskGet = await app.request(`/caldav/${token}/calendars/tasks/${existingTask.id}.ics`)
      expect(taskGet.status).toBe(200)
      expect(await taskGet.text()).toContain('SUMMARY:Buy coffee')

      // PUT new VTODO creates a task
      const newVtodo = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'BEGIN:VTODO',
        'UID:caldav-todo-1',
        'SUMMARY:Write docs',
        'DESCRIPTION:Include examples',
        'STATUS:NEEDS-ACTION',
        'END:VTODO',
        'END:VCALENDAR',
      ].join('\r\n')

      const createPut = await app.request(`/caldav/${token}/calendars/tasks/caldav-todo-1.ics`, {
        method: 'PUT',
        body: newVtodo,
      })
      expect(createPut.status).toBe(201)
      expect(getTask('caldav-todo-1')?.title).toBe('Write docs')
      expect(getTask('caldav-todo-1')?.completed).toBe(0)

      // PUT updated VTODO marks task completed
      const updatePut = await app.request(`/caldav/${token}/calendars/tasks/caldav-todo-1.ics`, {
        method: 'PUT',
        body: newVtodo.replace('STATUS:NEEDS-ACTION', 'STATUS:COMPLETED'),
      })
      expect(updatePut.status).toBe(204)
      expect(getTask('caldav-todo-1')?.completed).toBe(1)

      // REPORT calendar-multiget on tasks
      const multiget = await app.request(`/caldav/${token}/calendars/tasks/`, {
        method: 'REPORT',
        body: `<C:calendar-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:href>/caldav/${token}/calendars/tasks/caldav-todo-1.ics</D:href><D:href>/caldav/${token}/calendars/tasks/missing.ics</D:href></C:calendar-multiget>`,
      })
      expect(multiget.status).toBe(207)
      const multigetXml = await multiget.text()
      expect(multigetXml).toContain('SUMMARY:Write docs')
      expect(multigetXml).toContain('404 Not Found')

      // DELETE task
      const delTask = await app.request(`/caldav/${token}/calendars/tasks/caldav-todo-1.ics`, {
        method: 'DELETE',
      })
      expect(delTask.status).toBe(204)
      expect(getTask('caldav-todo-1')).toBeNull()
    })
  })

  describe('API limits and rate limiting', () => {
    it('caps API task creation at 100 total tasks (including Discord-created) while allowing updates', async () => {
      const token = await signIcalToken({ userId: 'capped-user' })
      const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }

      // Seed API_MAX_TASKS - 1 tasks (as if created via Discord)
      for (let i = 0; i < API_MAX_TASKS - 1; i++)
        createTask({ user_id: 'capped-user', title: `Task ${i}` })

      // 100th task succeeds via REST
      const res100 = await app.request('/api/v1/tasks', {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: 'Task 99' }),
      })
      expect(res100.status).toBe(201)
      const created = ((await res100.json()) as any).task

      // 101st task rejected via REST
      const res101 = await app.request('/api/v1/tasks', {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: 'Task 100' }),
      })
      expect(res101.status).toBe(403)

      // 101st task also rejected via CalDAV PUT
      const caldav101 = await app.request(`/caldav/${token}/calendars/tasks/overflow.ics`, {
        method: 'PUT',
        body: 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VTODO\r\nUID:overflow\r\nSUMMARY:Overflow\r\nEND:VTODO\r\nEND:VCALENDAR\r\n',
      })
      expect(caldav101.status).toBe(403)

      // Updating an existing task still works at 100
      const patchRes = await app.request(`/api/v1/tasks/${created.id}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ title: 'Updated 100th' }),
      })
      expect(patchRes.status).toBe(200)

      // Discord (direct createTask) has no cap
      expect(createTask({ user_id: 'capped-user', title: 'Discord 101st' }).title).toBe('Discord 101st')
    })

    it('enforces rate limits and sets rate-limit headers', async () => {
      const token = await signIcalToken({ userId: 'rl-user' })
      const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }

      let lastStatus = 200
      let retryAfter: string | null = null
      for (let i = 0; i < API_RATE_LIMIT_WRITE + 1; i++) {
        const res = await app.request('/api/v1/tasks', {
          method: 'POST',
          headers,
          body: JSON.stringify({ title: `Spam ${i}` }),
        })
        lastStatus = res.status
        retryAfter = res.headers.get('retry-after')
        if (i === 0) {
          expect(res.headers.get('x-ratelimit-limit')).toBe(String(API_RATE_LIMIT_WRITE))
          expect(res.headers.get('x-ratelimit-remaining')).toBe(String(API_RATE_LIMIT_WRITE - 1))
        }
      }
      expect(lastStatus).toBe(429)
      expect(retryAfter).not.toBeNull()
    })
  })
})
