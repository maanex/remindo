import { describe, expect, it } from 'bun:test'
import { splitTimeAndTitle, type ParsedChatReminder } from './chat-commands'

type Case = { input: string, expected: ParsedChatReminder }

function runCases(cases: Case[]): void {
  for (const { input, expected } of cases) {
    it(JSON.stringify(input), async () => {
      expect(await splitTimeAndTitle(input)).toEqual(expected)
    })
  }
}

describe('splitTimeAndTitle', () => {
  describe('semicolon separator', () => {
    runCases([
      { input: 'in 2 hours; call mom', expected: { when: 'in 2 hours', title: 'call mom' } },
      { input: '  5m ;  x  ', expected: { when: '5m', title: 'x' } },
      { input: 'tomorrow; a;b', expected: { when: 'tomorrow', title: 'a;b' } },
      { input: '5m;', expected: { when: '5m' } },
      { input: '5m;   ', expected: { when: '5m' } },
    ])
  })

  describe('single token', () => {
    runCases([
      { input: '5m', expected: { when: '5m' } },
      { input: 'tomorrow', expected: { when: 'tomorrow' } },
      { input: '  5m  ', expected: { when: '5m' } },
    ])
  })

  describe('duration prefix', () => {
    runCases([
      { input: '5m buy milk', expected: { when: '5m', title: 'buy milk' } },
      { input: '2h take out trash', expected: { when: '2h', title: 'take out trash' } },
      { input: '5M Buy', expected: { when: '5M', title: 'Buy' } },
      { input: '1h 30m thing', expected: { when: '1h 30m', title: 'thing' } },
      { input: '1h30m thing', expected: { when: '1h30m', title: 'thing' } },
      { input: '5m 10s', expected: { when: '5m 10s' } },
      { input: '1h and 30m thing', expected: { when: '1h and 30m', title: 'thing' } },
      { input: '1h und 30m thing', expected: { when: '1h und 30m', title: 'thing' } },
      { input: 'in 1,5 hours pizza', expected: { when: 'in 1,5 hours', title: 'pizza' } },
      { input: 'in 2 hours call mom', expected: { when: 'in 2 hours', title: 'call mom' } },
      { input: '2 days check logs', expected: { when: '2 days', title: 'check logs' } },
      { input: 'in 3 weeks renew cert', expected: { when: 'in 3 weeks', title: 'renew cert' } },
      { input: '5 minuten tee', expected: { when: '5 minuten', title: 'tee' } },
      { input: 'in 2 stunden essen', expected: { when: 'in 2 stunden', title: 'essen' } },
      { input: '5m, call mom', expected: { when: '5m', title: 'call mom' } },
      { input: 'in 1 day check the deploy at 5', expected: { when: 'in 1 day', title: 'check the deploy at 5' } },
    ])
  })

  describe('clock times', () => {
    runCases([
      { input: '9am test', expected: { when: '9am', title: 'test' } },
      { input: '9am', expected: { when: '9am' } },
      { input: '9pm call mom', expected: { when: '9pm', title: 'call mom' } },
      { input: 'at 9am standup', expected: { when: 'at 9am', title: 'standup' } },
      { input: '10:30 meeting', expected: { when: '10:30', title: 'meeting' } },
      { input: 'at 15 coffee', expected: { when: 'at 15', title: 'coffee' } },
      { input: 'at 15:30 coffee', expected: { when: 'at 15:30', title: 'coffee' } },
      { input: 'noon lunch', expected: { when: 'noon', title: 'lunch' } },
      { input: 'midnight backup', expected: { when: 'midnight', title: 'backup' } },
    ])
  })

  describe('relative days and dayparts', () => {
    runCases([
      { input: 'tomorrow at 08:00 dentist', expected: { when: 'tomorrow at 08:00', title: 'dentist' } },
      { input: 'tomorrow 9am dentist', expected: { when: 'tomorrow 9am', title: 'dentist' } },
      { input: 'tomorrow at 9am dentist', expected: { when: 'tomorrow at 9am', title: 'dentist' } },
      { input: 'tomorrow morning gym', expected: { when: 'tomorrow morning', title: 'gym' } },
      { input: 'tomorrow evening movie', expected: { when: 'tomorrow evening', title: 'movie' } },
      { input: 'today at 18:30 dinner', expected: { when: 'today at 18:30', title: 'dinner' } },
      { input: 'this evening laundry', expected: { when: 'this evening', title: 'laundry' } },
      { input: 'tonight laundry', expected: { when: 'tonight', title: 'laundry' } },
    ])
  })

  describe('weekdays, weeks and dates', () => {
    runCases([
      { input: 'monday gym', expected: { when: 'monday', title: 'gym' } },
      { input: 'next monday gym', expected: { when: 'next monday', title: 'gym' } },
      { input: 'next friday party', expected: { when: 'next friday', title: 'party' } },
      { input: 'on monday at 10 team sync', expected: { when: 'on monday at 10', title: 'team sync' } },
      { input: 'friday at 5pm beer', expected: { when: 'friday at 5pm', title: 'beer' } },
      { input: 'next week review pr', expected: { when: 'next week', title: 'review pr' } },
      { input: 'next month rent', expected: { when: 'next month', title: 'rent' } },
      { input: '4.11. birthday', expected: { when: '4.11.', title: 'birthday' } },
      { input: '24.12. christmas', expected: { when: '24.12.', title: 'christmas' } },
      { input: '16.12 signal note to self von heute checken', expected: { when: '16.12', title: 'signal note to self von heute checken' } },
      { input: 'december 24 christmas', expected: { when: 'december 24', title: 'christmas' } },
      { input: 'dec 24th presents', expected: { when: 'dec 24th', title: 'presents' } },
    ])
  })

  describe('recurring', () => {
    runCases([
      { input: 'every monday at 9 standup', expected: { when: 'every monday at 9', title: 'standup' } },
      { input: 'every day at 8 meds', expected: { when: 'every day at 8', title: 'meds' } },
      { input: 'every weekday at 9 standup', expected: { when: 'every weekday at 9', title: 'standup' } },
      { input: 'every friday beer', expected: { when: 'every friday', title: 'beer' } },
      { input: 'every 2 weeks payday', expected: { when: 'every 2 weeks', title: 'payday' } },
    ])
  })

  describe('multiple times joined by and/und', () => {
    runCases([
      { input: 'at 15 and at 20 about bingus', expected: { when: 'at 15 and at 20', title: 'about bingus' } },
      { input: 'tomorrow at 9 and friday at 10 meeting', expected: { when: 'tomorrow at 9 and friday at 10', title: 'meeting' } },
      { input: '5m and at 20 bingus', expected: { when: '5m and at 20', title: 'bingus' } },
    ])
  })

  describe('german', () => {
    runCases([
      { input: 'morgen um 8 arzt', expected: { when: 'morgen um 8', title: 'arzt' } },
      { input: 'übermorgen um 10 zahnarzt', expected: { when: 'übermorgen um 10', title: 'zahnarzt' } },
      { input: 'heute abend wäsche', expected: { when: 'heute abend', title: 'wäsche' } },
      { input: 'am freitag um 18 uhr kino', expected: { when: 'am freitag um 18 uhr', title: 'kino' } },
      { input: 'nächste woche steuer', expected: { when: 'nächste woche', title: 'steuer' } },
      { input: 'um 20uhr anrufen', expected: { when: 'um 20uhr', title: 'anrufen' } },
      { input: 'montag 9 uhr meeting', expected: { when: 'montag 9 uhr', title: 'meeting' } },
    ])
  })

  // Known bugs: these document the intended split and currently fail.
  // Remove `.failing` once fixed.
  describe('known issues', () => {
    const cases: Case[] = [
      // translate-de leaves "früh" untouched, so gpu-time only sees "tomorrow"
      { input: 'morgen früh einkaufen', expected: { when: 'morgen früh', title: 'einkaufen' } },
      // translated "on 24 December christmas" yields nothing; raw parse returns a junk span "12. christmas"
      { input: 'on 24.12. christmas', expected: { when: 'on 24.12.', title: 'christmas' } },
      // gpu-time returns a single span covering the whole input
      { input: 'tomorrow call bob about friday', expected: { when: 'tomorrow', title: 'call bob about friday' } },
    ]
    for (const { input, expected } of cases) {
      it.failing(JSON.stringify(input), async () => {
        expect(await splitTimeAndTitle(input)).toEqual(expected)
      })
    }
  })
})
