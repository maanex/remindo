import { beforeEach, describe, expect, it } from 'bun:test'
import { db } from '../../src/db'
import { handleChatMessage, parseChatCommand, parseTaskCommand } from '../../src/listeners/chat-commands'
import { getTasksForUser } from '../../src/services/tasks'

describe('parseChatCommand', () => {
  const cases: Array<{ input: string, expected: ReturnType<typeof parseChatCommand> }> = [
    { input: '!rm 5m tea', expected: { kevMode: false, content: '5m tea' } },
    { input: '!RM 5m tea', expected: { kevMode: false, content: '5m tea' } },
    { input: '!remindme tomorrow; dentist', expected: { kevMode: false, content: 'tomorrow; dentist' } },
    { input: '!remindkev 1h', expected: { kevMode: true, content: '1h' } },
    { input: '!rm\n5m tea', expected: { kevMode: false, content: '5m tea' } },
    { input: '  !rm   5m  ', expected: { kevMode: false, content: '5m' } },
    { input: '!rm', expected: { kevMode: false, content: '' } },
    { input: '!rmfoo 5m', expected: null },
    { input: '!remindmeplease 5m', expected: null },
    { input: 'rm 5m', expected: null },
    { input: 'hey !rm 5m', expected: null },
  ]

  for (const { input, expected } of cases) {
    it(JSON.stringify(input), () => {
      expect(parseChatCommand(input)).toEqual(expected)
    })
  }
})

describe('parseTaskCommand', () => {
  const cases: Array<{ input: string, expected: ReturnType<typeof parseTaskCommand> }> = [
    { input: '!task buy milk', expected: { content: 'buy milk' } },
    { input: '!todo buy milk', expected: { content: 'buy milk' } },
    { input: '!TASK tomorrow at 5pm', expected: { content: 'tomorrow at 5pm' } },
    { input: '!TODO\nmultiline task', expected: { content: 'multiline task' } },
    { input: '!task', expected: { content: '' } },
    { input: '!todo   ', expected: { content: '' } },
    { input: '!tasks foo', expected: null },
    { input: '!todolist foo', expected: null },
    { input: 'hello !task foo', expected: null },
  ]

  for (const { input, expected } of cases) {
    it(JSON.stringify(input), () => {
      expect(parseTaskCommand(input)).toEqual(expected)
    })
  }
})

describe('handleChatMessage for !task and !todo', () => {
  beforeEach(() => {
    db.exec('DELETE FROM task')
  })

  function makeMockMessage(opts: { content: string, authorId?: string, refContent?: string | null }) {
    const reactions: string[] = []
    let replied = false
    const message: any = {
      content: opts.content,
      author: { id: opts.authorId ?? 'u1', bot: false },
      reference: opts.refContent !== undefined ? { messageId: 'ref-1' } : null,
      channel: {
        messages: {
          fetch: async () => opts.refContent !== null && opts.refContent !== undefined
            ? { content: opts.refContent }
            : null,
        },
      },
      react: async (emoji: string) => { reactions.push(emoji) },
      reply: async () => { replied = true },
    }
    return { message, reactions, wasReplied: () => replied }
  }

  it('creates a task from inline text and reacts with checkmark without replying', async () => {
    const { message, reactions, wasReplied } = makeMockMessage({ content: '!task fix the roof tomorrow' })
    await handleChatMessage(message)

    expect(reactions).toEqual([ '✅' ])
    expect(wasReplied()).toBe(false)
    const tasks = getTasksForUser('u1')
    expect(tasks).toHaveLength(1)
    expect(tasks[0]!.title).toBe('fix the roof tomorrow')
  })

  it('takes the replied-to message when !todo has no inline content', async () => {
    const { message, reactions, wasReplied } = makeMockMessage({
      content: '!todo',
      refContent: 'Check out that PR',
    })
    await handleChatMessage(message)

    expect(reactions).toEqual([ '✅' ])
    expect(wasReplied()).toBe(false)
    const tasks = getTasksForUser('u1')
    expect(tasks).toHaveLength(1)
    expect(tasks[0]!.title).toBe('Check out that PR')
  })

  it('rejects empty !task without text or reply by reacting with X', async () => {
    const { message, reactions, wasReplied } = makeMockMessage({ content: '!task' })
    await handleChatMessage(message)

    expect(reactions).toEqual([ '❌' ])
    expect(wasReplied()).toBe(false)
    expect(getTasksForUser('u1')).toHaveLength(0)
  })
})
