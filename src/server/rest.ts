import type { Context, Hono } from 'hono'
import { cors } from 'hono/cors'
import {
  API_MAX_TASKS,
  API_RATE_LIMIT_READ,
  API_RATE_LIMIT_WINDOW_MS,
  API_RATE_LIMIT_WRITE,
} from '../constants'
import type { Reminder, Task } from '../db'
import { verifyIcalToken, type IcalScope } from '../services/reminders/ical'
import { rateLimit } from './rate-limit'
import {
  getReminderJumpUrl,
  getRemindersByScope,
  unsubscribeUser,
} from '../services/reminders'
import {
  createTask,
  deleteTask,
  getTaskForUser,
  getTasksForUser,
  updateTask,
} from '../services/tasks'

function serializeReminder(r: Reminder) {
  return {
    id: r.id,
    time: new Date(r.time).toISOString(),
    title: r.title ?? null,
    channel_id: r.channel_id,
    guild_id: r.guild_id ?? null,
    source_id: r.source_id ?? null,
    rrule: r.rrule ?? null,
    snooze_count: r.snooze_count ?? 0,
    created_at: new Date(r.created_at).toISOString(),
    url: getReminderJumpUrl(r),
  }
}

function serializeTask(t: Task) {
  return {
    id: t.id,
    title: t.title,
    description: t.description ?? null,
    completed: Boolean(t.completed),
    created_at: new Date(t.created_at).toISOString(),
    updated_at: new Date(t.updated_at).toISOString(),
  }
}

async function authenticate(c: Context): Promise<IcalScope | null> {
  const auth = c.req.header('authorization')
  if (!auth) return null
  const bearer = /^Bearer\s+(.+)$/i.exec(auth.trim())
  return bearer?.[1] ? verifyIcalToken(bearer[1].trim()) : null
}

async function readJsonBody(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const data = await c.req.json()
    if (!data || typeof data !== 'object' || Array.isArray(data))
      return null
    return data as Record<string, unknown>
  } catch {
    return null
  }
}

export function registerRestRoutes(app: Hono) {
  app.use('/api/v1/*', cors({
    origin: '*',
    allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Authorization', 'Content-Type'],
  }))

  const readLimiter = rateLimit({ bucket: 'rest-read', limit: API_RATE_LIMIT_READ, windowMs: API_RATE_LIMIT_WINDOW_MS, json: true })
  const writeLimiter = rateLimit({ bucket: 'rest-write', limit: API_RATE_LIMIT_WRITE, windowMs: API_RATE_LIMIT_WINDOW_MS, json: true })
  app.use('/api/v1/*', (c, next) => {
    const method = c.req.method.toUpperCase()
    const limiter = method === 'GET' || method === 'HEAD' ? readLimiter : writeLimiter
    return limiter(c, next)
  })

  app.get('/api/v1/health', c => c.json({ ok: true }))

  app.get('/api/v1/me', async c => {
    const scope = await authenticate(c)
    if (!scope)
      return c.json({ error: 'Unauthorized' }, 401)
    return c.json({ scope })
  })

  // --- Reminders ---

  app.get('/api/v1/reminders', async c => {
    const scope = await authenticate(c)
    if (!scope)
      return c.json({ error: 'Unauthorized' }, 401)

    const reminders = getRemindersByScope(scope)
    return c.json({ reminders: reminders.map(serializeReminder) })
  })

  app.get('/api/v1/reminders/:id', async c => {
    const scope = await authenticate(c)
    if (!scope)
      return c.json({ error: 'Unauthorized' }, 401)

    const id = c.req.param('id')
    const reminder = getRemindersByScope(scope).find(r => r.id === id)
    if (!reminder)
      return c.json({ error: 'Reminder not found' }, 404)

    return c.json({ reminder: serializeReminder(reminder) })
  })

  app.delete('/api/v1/reminders/:id', async c => {
    const scope = await authenticate(c)
    if (!scope)
      return c.json({ error: 'Unauthorized' }, 401)
    if (!scope.userId)
      return c.json({ error: 'User-scoped token required to delete reminders' }, 403)

    const id = c.req.param('id')
    const reminder = getRemindersByScope(scope).find(r => r.id === id)
    if (!reminder)
      return c.json({ error: 'Reminder not found' }, 404)

    const res = unsubscribeUser(scope.userId, reminder.id)
    return c.json({ deleted: true, reminder_deleted: res.deleted })
  })

  // --- Tasks ---

  app.get('/api/v1/tasks', async c => {
    const scope = await authenticate(c)
    if (!scope)
      return c.json({ error: 'Unauthorized' }, 401)
    if (!scope.userId)
      return c.json({ error: 'User-scoped token required for tasks' }, 403)

    const includeCompletedParam = c.req.query('include_completed')
    const includeCompleted = includeCompletedParam === undefined
      ? true
      : includeCompletedParam !== 'false' && includeCompletedParam !== '0'

    const tasks = getTasksForUser(scope.userId, { includeCompleted })
    return c.json({ tasks: tasks.map(serializeTask) })
  })

  app.get('/api/v1/tasks/:id', async c => {
    const scope = await authenticate(c)
    if (!scope)
      return c.json({ error: 'Unauthorized' }, 401)
    if (!scope.userId)
      return c.json({ error: 'User-scoped token required for tasks' }, 403)

    const task = getTaskForUser(c.req.param('id'), scope.userId)
    if (!task)
      return c.json({ error: 'Task not found' }, 404)

    return c.json({ task: serializeTask(task) })
  })

  app.post('/api/v1/tasks', async c => {
    const scope = await authenticate(c)
    if (!scope)
      return c.json({ error: 'Unauthorized' }, 401)
    if (!scope.userId)
      return c.json({ error: 'User-scoped token required for tasks' }, 403)

    const body = await readJsonBody(c)
    if (!body)
      return c.json({ error: 'Invalid JSON body' }, 400)

    const title = typeof body.title === 'string' ? body.title.trim() : ''
    if (!title)
      return c.json({ error: 'Field "title" must be a non-empty string' }, 400)

    if (getTasksForUser(scope.userId).length >= API_MAX_TASKS)
      return c.json({ error: `Task limit reached (maximum ${API_MAX_TASKS} tasks)` }, 403)

    const description = body.description === undefined || body.description === null
      ? null
      : typeof body.description === 'string'
        ? body.description
        : null

    const completed = typeof body.completed === 'boolean' ? body.completed : false

    const task = createTask({
      user_id: scope.userId,
      title,
      description,
      completed,
    })

    return c.json({ task: serializeTask(task) }, 201)
  })

  app.patch('/api/v1/tasks/:id', async c => {
    const scope = await authenticate(c)
    if (!scope)
      return c.json({ error: 'Unauthorized' }, 401)
    if (!scope.userId)
      return c.json({ error: 'User-scoped token required for tasks' }, 403)

    const body = await readJsonBody(c)
    if (!body)
      return c.json({ error: 'Invalid JSON body' }, 400)

    const patch: { title?: string, description?: string | null, completed?: boolean } = {}
    if (body.title !== undefined) {
      if (typeof body.title !== 'string' || !body.title.trim())
        return c.json({ error: 'Field "title" must be a non-empty string' }, 400)
      patch.title = body.title.trim()
    }
    if (body.description !== undefined) {
      if (body.description !== null && typeof body.description !== 'string')
        return c.json({ error: 'Field "description" must be a string or null' }, 400)
      patch.description = body.description
    }
    if (body.completed !== undefined) {
      if (typeof body.completed !== 'boolean')
        return c.json({ error: 'Field "completed" must be a boolean' }, 400)
      patch.completed = body.completed
    }

    const updated = updateTask(c.req.param('id'), scope.userId, patch)
    if (!updated)
      return c.json({ error: 'Task not found' }, 404)

    return c.json({ task: serializeTask(updated) })
  })

  app.delete('/api/v1/tasks/:id', async c => {
    const scope = await authenticate(c)
    if (!scope)
      return c.json({ error: 'Unauthorized' }, 401)
    if (!scope.userId)
      return c.json({ error: 'User-scoped token required for tasks' }, 403)

    const deleted = deleteTask(c.req.param('id'), scope.userId)
    if (!deleted)
      return c.json({ error: 'Task not found' }, 404)

    return c.json({ deleted: true })
  })
}
