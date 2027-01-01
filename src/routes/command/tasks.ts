import { button, container, row, section, text } from "cordo/components"
import { defineCordoCommand, defineCordoRoute } from "cordo/core"
import { goto, run } from "cordo/functions"
import { truncateString } from "../../lib/text"
import { getTasksForUser } from "../../services/tasks"

const PAGE_SIZE = 8

const route = defineCordoRoute(async i => {
  const tasks = getTasksForUser(i.user.id)
  const totalPages = Math.max(1, Math.ceil(tasks.length / PAGE_SIZE))
  const requestedPage = Number(i.locals.get('page') ?? 0)
  const page = Math.min(Math.max(0, Number.isFinite(requestedPage) ? requestedPage : 0), totalPages - 1)

  const pageItems = tasks.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)

  const taskComponents = pageItems.map(task => {
    const label = truncateString(task.title.replace(/\r?\n+/g, ' '), 120)
    const formatted = task.completed ? `~~${label}~~` : label

    return section(
      text(formatted),
    ).decorate(
      button()
        .emoji(task.completed ? '↩️' : '✅')
        .style('secondary')
        .onClick(
          run(`tasks/${task.id}/toggle`, { wait: true }),
          run(`tasks/page/${page}`, { wait: true }),
          goto('.', { private: true }),
        ),
    )
  })

  const footerRow = totalPages > 1
    ? [
        row(
          button()
            .emoji('◀️')
            .style('secondary')
            .disabled(page <= 0)
            .onClick(
              run(`tasks/page/${Math.max(0, page - 1)}`, { wait: true }),
              goto('.', { private: true }),
            ),
          button()
            .label(`${page + 1} / ${totalPages}`)
            .style('secondary')
            .disabled(true),
          button()
            .emoji('▶️')
            .style('secondary')
            .disabled(page >= totalPages - 1)
            .onClick(
              run(`tasks/page/${Math.min(totalPages - 1, page + 1)}`, { wait: true }),
              goto('.', { private: true }),
            ),
        ),
      ]
    : []

  i.render(
    container(
      text('Your Tasks').size('h3'),
      ...(taskComponents.length > 0
        ? taskComponents
        : [ text('*You currently have no tasks. Use `!task` or `!todo` to add one.*') ]),
    ),
    ...footerRow,
  )
})

export default defineCordoCommand({
  type: 'chat',
  name: 'tasks',
  description: 'View and complete your tasks',
  limitInstallTypes: ['guild', 'user'],
  limitContexts: ['guild', 'dm', 'group'],
  private: true,
  route,
})
