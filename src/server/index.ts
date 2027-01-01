import { Hono } from 'hono'
import { API_RATE_LIMIT_READ, API_RATE_LIMIT_WINDOW_MS } from '../constants'
import { buildIcalendar, verifyIcalToken } from '../services/reminders/ical'
import { getReminderJumpUrl, getRemindersByScope } from '../services/reminders'
import { getCalendarDisplayName, registerCaldavRoutes } from './caldav'
import { registerRestRoutes } from './rest'
import { rateLimit } from './rate-limit'
import { API_DOCS } from './docs'

export const app = new Hono()

app.get('/', c => c.text('ok'))

for (const docRoute of ['/DOCS.md', '/docs.md', '/api/v1/DOCS.md']) {
  app.get(docRoute, c => c.body(API_DOCS, 200, {
    'Content-Type': 'text/markdown; charset=utf-8',
    'Cache-Control': 'public, max-age=300',
  }))
}

app.get('/ical/:token', rateLimit({ bucket: 'ical-read', limit: API_RATE_LIMIT_READ, windowMs: API_RATE_LIMIT_WINDOW_MS }), async c => {
  // calendar apps sometimes like a file extension, accept it optionally
  const token = c.req.param('token').replace(/\.ics$/i, '')
  const scope = await verifyIcalToken(token)
  if (!scope)
    return c.text('Invalid calendar link', 404)

  const reminders = getRemindersByScope(scope)
  const ics = buildIcalendar({
    name: getCalendarDisplayName(scope),
    events: reminders.map(r => {
      const url = getReminderJumpUrl(r)
      return {
        uid: `${r.id}@remindo`,
        start: r.time,
        summary: r.title || 'Reminder',
        description: url,
        url,
        rrule: r.rrule,
        createdAt: r.created_at,
      }
    }),
  })

  return c.body(ics, 200, {
    'Content-Type': 'text/calendar; charset=utf-8',
    'Content-Disposition': 'inline; filename="reminders.ics"',
    'Cache-Control': 'no-cache',
  })
})

registerCaldavRoutes(app)
registerRestRoutes(app)

export function initServer() {
  const port = Number(process.env.PORT || 3337)
  const server = Bun.serve({ port, fetch: app.fetch })
  console.log(`HTTP server listening on :${server.port}`)
  return server
}
