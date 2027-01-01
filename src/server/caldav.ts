import { createHash } from 'node:crypto'
import type { Context, Hono } from 'hono'
import type { Reminder, Task } from '../db'
import {
  buildSingleEventIcalendar,
  buildSingleTodoIcalendar,
  parseVtodo,
  verifyIcalToken,
  type IcalScope,
} from '../services/reminders/ical'
import {
  getReminderJumpUrl,
  getRemindersByScope,
  unsubscribeUser,
} from '../services/reminders'
import {
  createTask,
  deleteTask,
  getTask,
  getTaskForUser,
  getTasksForUser,
  updateTask,
} from '../services/tasks'
import {
  API_MAX_TASKS,
  API_RATE_LIMIT_READ,
  API_RATE_LIMIT_WINDOW_MS,
  API_RATE_LIMIT_WRITE,
} from '../constants'
import { rateLimit } from './rate-limit'

const DAV_HEADER = '1, 2, 3, calendar-access'
const XML_CONTENT_TYPE = 'application/xml; charset=utf-8'
const ICS_CONTENT_TYPE = 'text/calendar; charset=utf-8'

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function hashTag(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 16)
}

function reminderEtag(r: Reminder): string {
  return `"r-${hashTag(`${r.id}:${r.time}:${r.title ?? ''}:${r.rrule ?? ''}:${r.snooze_count}`)}"`
}

function taskEtag(t: Task): string {
  return `"t-${hashTag(`${t.id}:${t.title}:${t.description ?? ''}:${t.completed}:${t.updated_at}`)}"`
}

function remindersCtag(reminders: Reminder[]): string {
  return hashTag(reminders.map(r => `${r.id}:${r.time}:${r.title ?? ''}:${r.rrule ?? ''}`).join('|') || 'empty')
}

function tasksCtag(tasks: Task[]): string {
  return hashTag(tasks.map(t => `${t.id}:${t.completed}:${t.updated_at}:${t.title}`).join('|') || 'empty')
}

function reminderToIcs(r: Reminder): string {
  const url = getReminderJumpUrl(r)
  return buildSingleEventIcalendar({
    uid: `${r.id}@remindo`,
    start: r.time,
    summary: r.title || 'Reminder',
    description: url,
    url,
    rrule: r.rrule,
    createdAt: r.created_at,
  })
}

function taskToIcs(t: Task): string {
  return buildSingleTodoIcalendar({
    uid: t.id,
    summary: t.title,
    description: t.description,
    completed: Boolean(t.completed),
    createdAt: t.created_at,
    updatedAt: t.updated_at,
  })
}

export function getCalendarDisplayName(scope: IcalScope): string {
  if (scope.channelId && !scope.userId) return 'Channel Reminders'
  if (scope.guildId && scope.userId) return 'My Server Reminders'
  if (scope.guildId) return 'Server Reminders'
  return 'My Reminders'
}

function multistatus(responses: string[], extraXml = ''): string {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:CS="http://calendarserver.org/ns/">',
    ...responses,
    ...(extraXml ? [ extraXml ] : []),
    '</D:multistatus>',
  ].join('\n')
}

function xmlResponse(href: string, propXml: string, status = 'HTTP/1.1 200 OK'): string {
  return [
    '  <D:response>',
    `    <D:href>${escapeXml(href)}</D:href>`,
    '    <D:propstat>',
    '      <D:prop>',
    propXml,
    '      </D:prop>',
    `      <D:status>${status}</D:status>`,
    '    </D:propstat>',
    '  </D:response>',
  ].join('\n')
}

function xmlNotFoundResponse(href: string): string {
  return [
    '  <D:response>',
    `    <D:href>${escapeXml(href)}</D:href>`,
    '    <D:status>HTTP/1.1 404 Not Found</D:status>',
    '  </D:response>',
  ].join('\n')
}

function wantsCalendarData(body: string): boolean {
  return /<([a-zA-Z0-9_-]+:)?calendar-data[\s/>]/i.test(body)
}

function extractHrefs(body: string): string[] {
  const hrefs: string[] = []
  const re = /<(?:[a-zA-Z0-9_-]+:)?href[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?href>/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(body)) !== null) {
    const val = match[1]?.trim()
    if (val) hrefs.push(val)
  }
  return hrefs
}

function detectReportType(body: string): 'multiget' | 'query' | 'sync' {
  if (/<(?:[a-zA-Z0-9_-]+:)?calendar-multiget[\s>]/i.test(body)) return 'multiget'
  if (/<(?:[a-zA-Z0-9_-]+:)?sync-collection[\s>]/i.test(body)) return 'sync'
  return 'query'
}

function itemIdFromHref(href: string): string | null {
  try {
    const pathname = href.startsWith('http://') || href.startsWith('https://')
      ? new URL(href).pathname
      : href
    const seg = pathname.split('/').filter(Boolean).pop()
    if (!seg) return null
    return decodeURIComponent(seg).replace(/\.ics$/i, '')
  } catch {
    return null
  }
}

function xmlResp(c: Context, xml: string, status: 200 | 207 = 207) {
  return c.body(xml, status, {
    'Content-Type': XML_CONTENT_TYPE,
    'DAV': DAV_HEADER,
  })
}

function unauthorized(c: Context) {
  return c.text('Unauthorized', 401, {
    'WWW-Authenticate': 'Basic realm="Remindo CalDAV"',
    'DAV': DAV_HEADER,
  })
}

/** Extracts a signed token from Authorization header (Basic password/username or Bearer) */
async function extractHeaderAuth(c: Context): Promise<IcalScope | null> {
  const auth = c.req.header('authorization')
  if (!auth) return null

  const bearerMatch = /^Bearer\s+(.+)$/i.exec(auth.trim())
  if (bearerMatch?.[1]) {
    return verifyIcalToken(bearerMatch[1].trim())
  }

  const basicMatch = /^Basic\s+(.+)$/i.exec(auth.trim())
  if (basicMatch?.[1]) {
    try {
      const decoded = Buffer.from(basicMatch[1].trim(), 'base64').toString('utf8')
      const colonIdx = decoded.indexOf(':')
      if (colonIdx !== -1) {
        const user = decoded.slice(0, colonIdx)
        const pass = decoded.slice(colonIdx + 1)
        if (pass) {
          const scope = await verifyIcalToken(pass)
          if (scope) return scope
        }
        if (user) {
          const scope = await verifyIcalToken(user)
          if (scope) return scope
        }
      }
    } catch {
      return null
    }
  }

  return null
}

const RESERVED_ROOT_SEGMENTS = new Set(['principal', 'calendars'])

async function resolveCaldavRequest(c: Context): Promise<{ scope: IcalScope, basePath: string, subSegments: string[] } | null> {
  const pathname = new URL(c.req.url).pathname
  const afterCaldav = pathname.replace(/^\/caldav\/?/, '')
  const segments = afterCaldav.split('/').filter(Boolean)

  const first = segments[0]
  if (first && !RESERVED_ROOT_SEGMENTS.has(first)) {
    const scope = await verifyIcalToken(first)
    if (scope) {
      return {
        scope,
        basePath: `/caldav/${first}`,
        subSegments: segments.slice(1),
      }
    }
    return null
  }

  const scope = await extractHeaderAuth(c)
  if (!scope)
    return null

  return {
    scope,
    basePath: '/caldav',
    subSegments: segments,
  }
}

function remindersCollectionProps(scope: IcalScope, ctag: string): string {
  const canDelete = Boolean(scope.userId)
  return [
    '        <D:resourcetype><D:collection/><C:calendar/></D:resourcetype>',
    `        <D:displayname>${escapeXml(getCalendarDisplayName(scope))}</D:displayname>`,
    '        <C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>',
    `        <CS:getctag>${escapeXml(ctag)}</CS:getctag>`,
    `        <D:sync-token>https://remindo.local/sync/reminders/${escapeXml(ctag)}</D:sync-token>`,
    '        <D:current-user-privilege-set>',
    '          <D:privilege><D:read/></D:privilege>',
    ...(canDelete ? [ '          <D:privilege><D:unbind/></D:privilege>' ] : []),
    '        </D:current-user-privilege-set>',
  ].join('\n')
}

function tasksCollectionProps(ctag: string): string {
  return [
    '        <D:resourcetype><D:collection/><C:calendar/></D:resourcetype>',
    '        <D:displayname>My Tasks</D:displayname>',
    '        <C:supported-calendar-component-set><C:comp name="VTODO"/></C:supported-calendar-component-set>',
    `        <CS:getctag>${escapeXml(ctag)}</CS:getctag>`,
    `        <D:sync-token>https://remindo.local/sync/tasks/${escapeXml(ctag)}</D:sync-token>`,
    '        <D:current-user-privilege-set>',
    '          <D:privilege><D:read/></D:privilege>',
    '          <D:privilege><D:write/></D:privilege>',
    '          <D:privilege><D:write-content/></D:privilege>',
    '          <D:privilege><D:bind/></D:privilege>',
    '          <D:privilege><D:unbind/></D:privilege>',
    '        </D:current-user-privilege-set>',
  ].join('\n')
}

function reminderItemXml(basePath: string, r: Reminder, includeData: boolean): string {
  const href = `${basePath}/calendars/reminders/${encodeURIComponent(r.id)}.ics`
  const props = [
    `        <D:getetag>${escapeXml(reminderEtag(r))}</D:getetag>`,
    '        <D:getcontenttype>text/calendar; charset=utf-8; component=VEVENT</D:getcontenttype>',
    ...(includeData ? [ `        <C:calendar-data>${escapeXml(reminderToIcs(r))}</C:calendar-data>` ] : []),
  ].join('\n')
  return xmlResponse(href, props)
}

function taskItemXml(basePath: string, t: Task, includeData: boolean): string {
  const href = `${basePath}/calendars/tasks/${encodeURIComponent(t.id)}.ics`
  const props = [
    `        <D:getetag>${escapeXml(taskEtag(t))}</D:getetag>`,
    '        <D:getcontenttype>text/calendar; charset=utf-8; component=VTODO</D:getcontenttype>',
    ...(includeData ? [ `        <C:calendar-data>${escapeXml(taskToIcs(t))}</C:calendar-data>` ] : []),
  ].join('\n')
  return xmlResponse(href, props)
}

async function handleCaldav(c: Context) {
  const method = c.req.method.toUpperCase()

  const resolved = await resolveCaldavRequest(c)
  if (!resolved) {
    if (method === 'OPTIONS') {
      return c.body(null, 200, {
        'DAV': DAV_HEADER,
        'Allow': 'OPTIONS, PROPFIND, REPORT, GET, HEAD, PUT, DELETE',
      })
    }
    return unauthorized(c)
  }

  const { scope, basePath, subSegments } = resolved
  const depth = (c.req.header('depth') ?? '1').toLowerCase()

  // 1. Root: /caldav[/token]/
  if (subSegments.length === 0) {
    if (method === 'OPTIONS') {
      return c.body(null, 200, {
        'DAV': DAV_HEADER,
        'Allow': 'OPTIONS, PROPFIND, REPORT, GET, HEAD, PUT, DELETE',
      })
    }
    if (method === 'PROPFIND') {
      const props = [
        '        <D:resourcetype><D:collection/></D:resourcetype>',
        `        <D:current-user-principal><D:href>${escapeXml(`${basePath}/principal/`)}</D:href></D:current-user-principal>`,
        `        <C:calendar-home-set><D:href>${escapeXml(`${basePath}/calendars/`)}</D:href></C:calendar-home-set>`,
      ].join('\n')
      return xmlResp(c, multistatus([ xmlResponse(`${basePath}/`, props) ]))
    }
    return c.text('Method Not Allowed', 405)
  }

  // 2. Principal: /caldav[/token]/principal/
  if (subSegments.length === 1 && subSegments[0] === 'principal') {
    if (method === 'OPTIONS') {
      return c.body(null, 200, {
        'DAV': DAV_HEADER,
        'Allow': 'OPTIONS, PROPFIND',
      })
    }
    if (method === 'PROPFIND') {
      const props = [
        '        <D:resourcetype><D:principal/></D:resourcetype>',
        '        <D:displayname>Remindo</D:displayname>',
        `        <D:principal-URL><D:href>${escapeXml(`${basePath}/principal/`)}</D:href></D:principal-URL>`,
        `        <D:current-user-principal><D:href>${escapeXml(`${basePath}/principal/`)}</D:href></D:current-user-principal>`,
        `        <C:calendar-home-set><D:href>${escapeXml(`${basePath}/calendars/`)}</D:href></C:calendar-home-set>`,
      ].join('\n')
      return xmlResp(c, multistatus([ xmlResponse(`${basePath}/principal/`, props) ]))
    }
    return c.text('Method Not Allowed', 405)
  }

  // 3. Calendar home set: /caldav[/token]/calendars/
  if (subSegments.length === 1 && subSegments[0] === 'calendars') {
    if (method === 'OPTIONS') {
      return c.body(null, 200, {
        'DAV': DAV_HEADER,
        'Allow': 'OPTIONS, PROPFIND',
      })
    }
    if (method === 'PROPFIND') {
      const responses: string[] = [
        xmlResponse(`${basePath}/calendars/`, [
          '        <D:resourcetype><D:collection/></D:resourcetype>',
          '        <D:displayname>Calendars</D:displayname>',
        ].join('\n')),
      ]

      if (depth !== '0') {
        const reminders = getRemindersByScope(scope)
        responses.push(
          xmlResponse(`${basePath}/calendars/reminders/`, remindersCollectionProps(scope, remindersCtag(reminders))),
        )
        if (scope.userId) {
          const tasks = getTasksForUser(scope.userId)
          responses.push(
            xmlResponse(`${basePath}/calendars/tasks/`, tasksCollectionProps(tasksCtag(tasks))),
          )
        }
      }

      return xmlResp(c, multistatus(responses))
    }
    return c.text('Method Not Allowed', 405)
  }

  // 4. Reminders collection: /caldav[/token]/calendars/reminders/
  if (subSegments.length === 2 && subSegments[0] === 'calendars' && subSegments[1] === 'reminders') {
    if (method === 'OPTIONS') {
      return c.body(null, 200, {
        'DAV': DAV_HEADER,
        'Allow': 'OPTIONS, PROPFIND, REPORT, GET, HEAD, DELETE',
      })
    }

    const reminders = getRemindersByScope(scope)
    const ctag = remindersCtag(reminders)

    if (method === 'PROPFIND') {
      const body = await c.req.text()
      const includeData = wantsCalendarData(body)
      const responses = [
        xmlResponse(`${basePath}/calendars/reminders/`, remindersCollectionProps(scope, ctag)),
      ]
      if (depth !== '0') {
        for (const r of reminders)
          responses.push(reminderItemXml(basePath, r, includeData))
      }
      return xmlResp(c, multistatus(responses))
    }

    if (method === 'REPORT') {
      const body = await c.req.text()
      const reportType = detectReportType(body)
      if (reportType === 'multiget') {
        const byId = new Map(reminders.map(r => [ r.id, r ]))
        const hrefs = extractHrefs(body)
        const responses = hrefs.map(href => {
          const id = itemIdFromHref(href)
          const r = id ? byId.get(id) : undefined
          return r ? reminderItemXml(basePath, r, true) : xmlNotFoundResponse(href)
        })
        return xmlResp(c, multistatus(responses))
      }
      const responses = reminders.map(r => reminderItemXml(basePath, r, true))
      const extra = reportType === 'sync'
        ? `  <D:sync-token>https://remindo.local/sync/reminders/${escapeXml(ctag)}</D:sync-token>`
        : ''
      return xmlResp(c, multistatus(responses, extra))
    }

    return c.text('Method Not Allowed', 405)
  }

  // 5. Reminder item: /caldav[/token]/calendars/reminders/:id.ics
  if (subSegments.length === 3 && subSegments[0] === 'calendars' && subSegments[1] === 'reminders') {
    const rawId = decodeURIComponent(subSegments[2]!).replace(/\.ics$/i, '')

    if (method === 'OPTIONS') {
      return c.body(null, 200, {
        'DAV': DAV_HEADER,
        'Allow': 'OPTIONS, GET, HEAD, DELETE',
      })
    }

    if (method === 'PUT') {
      return c.text('Reminders are read/delete only via CalDAV', 405, {
        'Allow': 'OPTIONS, GET, HEAD, DELETE',
      })
    }

    const reminders = getRemindersByScope(scope)
    const reminder = reminders.find(r => r.id === rawId)
    if (!reminder)
      return c.text('Not Found', 404)

    if (method === 'GET' || method === 'HEAD') {
      const headers = {
        'Content-Type': ICS_CONTENT_TYPE,
        'ETag': reminderEtag(reminder),
        'DAV': DAV_HEADER,
      }
      return method === 'HEAD'
        ? c.body(null, 200, headers)
        : c.body(reminderToIcs(reminder), 200, headers)
    }

    if (method === 'DELETE') {
      if (!scope.userId)
        return c.text('Forbidden: user-scoped token required to delete reminders', 403)
      unsubscribeUser(scope.userId, reminder.id)
      return c.body(null, 204, { 'DAV': DAV_HEADER })
    }

    return c.text('Method Not Allowed', 405)
  }

  // 6. Tasks collection: /caldav[/token]/calendars/tasks/
  if (subSegments.length === 2 && subSegments[0] === 'calendars' && subSegments[1] === 'tasks') {
    if (!scope.userId)
      return c.text('Forbidden: user-scoped token required for tasks', 403)

    if (method === 'OPTIONS') {
      return c.body(null, 200, {
        'DAV': DAV_HEADER,
        'Allow': 'OPTIONS, PROPFIND, REPORT, GET, HEAD, PUT, DELETE',
      })
    }

    const tasks = getTasksForUser(scope.userId)
    const ctag = tasksCtag(tasks)

    if (method === 'PROPFIND') {
      const body = await c.req.text()
      const includeData = wantsCalendarData(body)
      const responses = [
        xmlResponse(`${basePath}/calendars/tasks/`, tasksCollectionProps(ctag)),
      ]
      if (depth !== '0') {
        for (const t of tasks)
          responses.push(taskItemXml(basePath, t, includeData))
      }
      return xmlResp(c, multistatus(responses))
    }

    if (method === 'REPORT') {
      const body = await c.req.text()
      const reportType = detectReportType(body)
      if (reportType === 'multiget') {
        const byId = new Map(tasks.map(t => [ t.id, t ]))
        const hrefs = extractHrefs(body)
        const responses = hrefs.map(href => {
          const id = itemIdFromHref(href)
          const t = id ? byId.get(id) : undefined
          return t ? taskItemXml(basePath, t, true) : xmlNotFoundResponse(href)
        })
        return xmlResp(c, multistatus(responses))
      }
      const responses = tasks.map(t => taskItemXml(basePath, t, true))
      const extra = reportType === 'sync'
        ? `  <D:sync-token>https://remindo.local/sync/tasks/${escapeXml(ctag)}</D:sync-token>`
        : ''
      return xmlResp(c, multistatus(responses, extra))
    }

    return c.text('Method Not Allowed', 405)
  }

  // 7. Task item: /caldav[/token]/calendars/tasks/:id.ics
  if (subSegments.length === 3 && subSegments[0] === 'calendars' && subSegments[1] === 'tasks') {
    if (!scope.userId)
      return c.text('Forbidden: user-scoped token required for tasks', 403)

    const taskId = decodeURIComponent(subSegments[2]!).replace(/\.ics$/i, '')
    if (!taskId || taskId.includes('/'))
      return c.text('Bad Request', 400)

    if (method === 'OPTIONS') {
      return c.body(null, 200, {
        'DAV': DAV_HEADER,
        'Allow': 'OPTIONS, GET, HEAD, PUT, DELETE',
      })
    }

    if (method === 'GET' || method === 'HEAD') {
      const task = getTaskForUser(taskId, scope.userId)
      if (!task)
        return c.text('Not Found', 404)
      const headers = {
        'Content-Type': ICS_CONTENT_TYPE,
        'ETag': taskEtag(task),
        'DAV': DAV_HEADER,
      }
      return method === 'HEAD'
        ? c.body(null, 200, headers)
        : c.body(taskToIcs(task), 200, headers)
    }

    if (method === 'PUT') {
      const body = await c.req.text()
      const parsed = parseVtodo(body)
      if (!parsed || !parsed.summary?.trim())
        return c.text('Bad Request: valid VTODO with SUMMARY required', 400)

      const existing = getTask(taskId)
      if (existing) {
        if (existing.user_id !== scope.userId)
          return c.text('Forbidden', 403)

        const updated = updateTask(taskId, scope.userId, {
          title: parsed.summary,
          description: parsed.description ?? null,
          completed: parsed.completed,
        })
        if (!updated)
          return c.text('Not Found', 404)

        return c.body(null, 204, {
          'ETag': taskEtag(updated),
          'DAV': DAV_HEADER,
        })
      }

      if (getTasksForUser(scope.userId).length >= API_MAX_TASKS)
        return c.text(`Forbidden: task limit reached (maximum ${API_MAX_TASKS} tasks)`, 403)

      const created = createTask({
        id: taskId,
        user_id: scope.userId,
        title: parsed.summary,
        description: parsed.description ?? null,
        completed: parsed.completed,
      })
      return c.body(null, 201, {
        'ETag': taskEtag(created),
        'DAV': DAV_HEADER,
      })
    }

    if (method === 'DELETE') {
      const deleted = deleteTask(taskId, scope.userId)
      if (!deleted)
        return c.text('Not Found', 404)
      return c.body(null, 204, { 'DAV': DAV_HEADER })
    }

    return c.text('Method Not Allowed', 405)
  }

  return c.text('Not Found', 404)
}

export function registerCaldavRoutes(app: Hono) {
  const readLimiter = rateLimit({ bucket: 'caldav-read', limit: API_RATE_LIMIT_READ, windowMs: API_RATE_LIMIT_WINDOW_MS })
  const writeLimiter = rateLimit({ bucket: 'caldav-write', limit: API_RATE_LIMIT_WRITE, windowMs: API_RATE_LIMIT_WINDOW_MS })
  app.use('/caldav/*', (c, next) => {
    const method = c.req.method.toUpperCase()
    const limiter = method === 'PUT' || method === 'DELETE' ? writeLimiter : readLimiter
    return limiter(c, next)
  })

  app.all('/.well-known/caldav', c => c.redirect('/caldav/', 301))
  app.all('/caldav', handleCaldav)
  app.all('/caldav/*', handleCaldav)
}
