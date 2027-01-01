import { beforeEach, describe, expect, it } from 'bun:test'
import { db } from '../../../src/db'
import {
  TASK_PRUNE_AFTER,
  completeTask,
  createTask,
  deleteTask,
  getTask,
  getTasksForUser,
  pruneCompletedTasks,
  toggleTask,
  uncompleteTask,
  updateTask,
} from '../../../src/services/tasks'

describe('tasks service', () => {
  beforeEach(() => {
    db.exec('DELETE FROM task')
  })

  it('creates tasks with created_at and updated_at and lists them in creation order', () => {
    const t1 = createTask({ user_id: 'u1', title: 'First task', now: 1000 })
    const t2 = createTask({ user_id: 'u1', title: 'Second task', now: 2000 })
    createTask({ user_id: 'u2', title: 'Other user task', now: 1500 })

    expect(t1.created_at).toBe(1000)
    expect(t1.updated_at).toBe(1000)
    expect(t1.completed).toBe(0)

    const list = getTasksForUser('u1', { now: 3000 })
    expect(list.map(t => t.id)).toEqual([ t1.id, t2.id ])
  })

  it('keeps completed tasks visible in the same sort order for 10 minutes before pruning', () => {
    const t1 = createTask({ user_id: 'u1', title: 'First', now: 1000 })
    const t2 = createTask({ user_id: 'u1', title: 'Second', now: 2000 })
    const t3 = createTask({ user_id: 'u1', title: 'Third', now: 3000 })

    const completedAt = 5000
    const completed = completeTask(t1.id, 'u1', completedAt)
    expect(completed?.completed).toBe(1)
    expect(completed?.updated_at).toBe(completedAt)

    // Still visible 5 minutes later in the exact same order
    const midList = getTasksForUser('u1', { now: completedAt + 5 * 60 * 1000 })
    expect(midList.map(t => [ t.id, t.completed ])).toEqual([
      [ t1.id, 1 ],
      [ t2.id, 0 ],
      [ t3.id, 0 ],
    ])

    // Hidden when includeCompleted is false
    const activeOnly = getTasksForUser('u1', { includeCompleted: false, now: completedAt + 5 * 60 * 1000 })
    expect(activeOnly.map(t => t.id)).toEqual([ t2.id, t3.id ])

    // Hidden & pruned after TASK_PRUNE_AFTER (10 minutes)
    const afterExpiry = completedAt + TASK_PRUNE_AFTER + 1
    expect(getTasksForUser('u1', { now: afterExpiry }).map(t => t.id)).toEqual([ t2.id, t3.id ])

    const pruned = pruneCompletedTasks(afterExpiry)
    expect(pruned).toBe(1)
    expect(getTask(t1.id)).toBeNull()
    expect(getTask(t2.id)).not.toBeNull()
  })

  it('toggles, uncompletes, updates, and deletes tasks scoped to user', () => {
    const t = createTask({ user_id: 'u1', title: 'Initial', now: 1000 })

    const toggled1 = toggleTask(t.id, 'u1', 2000)
    expect(toggled1?.completed).toBe(1)
    expect(toggled1?.updated_at).toBe(2000)

    const toggled2 = uncompleteTask(t.id, 'u1', 3000)
    expect(toggled2?.completed).toBe(0)
    expect(toggled2?.updated_at).toBe(3000)

    const updated = updateTask(t.id, 'u1', { title: 'Updated', description: 'Details', now: 4000 })
    expect(updated?.title).toBe('Updated')
    expect(updated?.description).toBe('Details')
    expect(updated?.updated_at).toBe(4000)

    // Another user cannot update or delete it
    expect(updateTask(t.id, 'u2', { title: 'Hacked' })).toBeNull()
    expect(deleteTask(t.id, 'u2')).toBe(false)
    expect(deleteTask(t.id, 'u1')).toBe(true)
    expect(getTask(t.id)).toBeNull()
  })
})
