import { describe, expect, it } from 'bun:test'
import { parseChatCommand } from '../../src/listeners/chat-commands'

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
