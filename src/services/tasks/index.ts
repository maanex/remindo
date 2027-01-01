import { nanoid } from 'nanoid'
import { db, type Task } from '../../db'

/** Completed tasks remain visible (struck through in UI) for 10 minutes before being pruned */
export const TASK_PRUNE_AFTER = 1000 * 60 * 10 // 10 minutes
const PRUNE_INTERVAL = 1000 * 60 * 2 // 2 minutes

type Timer = ReturnType<typeof setInterval>
let pruneInterval: Timer | null = null

export function createTask(params: {
  id?: string
  user_id: string
  title: string
  description?: string | null
  completed?: boolean
  now?: number
}): Task {
  const title = params.title.trim()
  if (!title)
    throw new Error('Task title cannot be empty')

  const now = params.now ?? Date.now()
  const task: Task = {
    id: params.id ?? nanoid(),
    user_id: params.user_id,
    title,
    description: params.description ?? null,
    completed: params.completed ? 1 : 0,
    created_at: now,
    updated_at: now,
  }

  db.query(`
    INSERT INTO task (id, user_id, title, description, completed, created_at, updated_at)
    VALUES ($id, $user_id, $title, $description, $completed, $created_at, $updated_at)
  `).run({
    $id: task.id,
    $user_id: task.user_id,
    $title: task.title,
    $description: task.description ?? null,
    $completed: task.completed,
    $created_at: task.created_at,
    $updated_at: task.updated_at,
  })

  return task
}

export function getTask(id: string): Task | null {
  const row = db.query(`SELECT * FROM task WHERE id = $id`).get({ $id: id }) as Task | null
  return row ? { ...row, description: row.description ?? null } : null
}

export function getTaskForUser(id: string, userId: string): Task | null {
  const row = db.query(`SELECT * FROM task WHERE id = $id AND user_id = $userId`).get({
    $id: id,
    $userId: userId,
  }) as Task | null
  return row ? { ...row, description: row.description ?? null } : null
}

/**
 * Returns tasks for a user in stable creation order (created_at ASC).
 * By default includes recently completed tasks (within TASK_PRUNE_AFTER) so they stay struck through in the UI.
 */
export function getTasksForUser(userId: string, opts?: { includeCompleted?: boolean, now?: number }): Task[] {
  const includeCompleted = opts?.includeCompleted ?? true
  const now = opts?.now ?? Date.now()

  if (!includeCompleted) {
    const rows = db.query(`
      SELECT * FROM task
      WHERE user_id = $userId AND completed = 0
      ORDER BY created_at ASC, id ASC
    `).all({ $userId: userId }) as Task[]
    return rows.map(r => ({ ...r, description: r.description ?? null }))
  }

  const cutoff = now - TASK_PRUNE_AFTER
  const rows = db.query(`
    SELECT * FROM task
    WHERE user_id = $userId AND (completed = 0 OR updated_at >= $cutoff)
    ORDER BY created_at ASC, id ASC
  `).all({ $userId: userId, $cutoff: cutoff }) as Task[]
  return rows.map(r => ({ ...r, description: r.description ?? null }))
}

export function updateTask(
  id: string,
  userId: string,
  patch: { title?: string, description?: string | null, completed?: boolean, now?: number },
): Task | null {
  const existing = getTaskForUser(id, userId)
  if (!existing)
    return null

  const title = patch.title !== undefined ? patch.title.trim() : existing.title
  if (!title)
    throw new Error('Task title cannot be empty')

  const description = patch.description !== undefined ? patch.description : (existing.description ?? null)
  const completed = patch.completed !== undefined ? (patch.completed ? 1 : 0) : existing.completed
  const updated_at = patch.now ?? Date.now()

  db.query(`
    UPDATE task
    SET title = $title, description = $description, completed = $completed, updated_at = $updated_at
    WHERE id = $id AND user_id = $userId
  `).run({
    $id: id,
    $userId: userId,
    $title: title,
    $description: description,
    $completed: completed,
    $updated_at: updated_at,
  })

  return {
    ...existing,
    title,
    description,
    completed,
    updated_at,
  }
}

export function completeTask(id: string, userId: string, now?: number): Task | null {
  return updateTask(id, userId, { completed: true, now })
}

export function uncompleteTask(id: string, userId: string, now?: number): Task | null {
  return updateTask(id, userId, { completed: false, now })
}

export function toggleTask(id: string, userId: string, now?: number): Task | null {
  const existing = getTaskForUser(id, userId)
  if (!existing)
    return null
  return updateTask(id, userId, { completed: !existing.completed, now })
}

export function deleteTask(id: string, userId?: string): boolean {
  const res = userId
    ? db.query(`DELETE FROM task WHERE id = $id AND user_id = $userId`).run({ $id: id, $userId: userId })
    : db.query(`DELETE FROM task WHERE id = $id`).run({ $id: id })
  return res.changes > 0
}

export function pruneCompletedTasks(now = Date.now()): number {
  try {
    const res = db.query(`
      DELETE FROM task
      WHERE completed = 1 AND updated_at < $cutoff
    `).run({ $cutoff: now - TASK_PRUNE_AFTER })
    return res.changes
  } catch (err) {
    console.error('Failed to prune completed tasks:', err)
    return 0
  }
}

export function initTasks() {
  pruneCompletedTasks()
  if (pruneInterval)
    clearInterval(pruneInterval)
  pruneInterval = setInterval(() => pruneCompletedTasks(), PRUNE_INTERVAL)
}

export function stopTasks() {
  if (pruneInterval) {
    clearInterval(pruneInterval)
    pruneInterval = null
  }
}
