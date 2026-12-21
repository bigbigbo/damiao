import assert from 'node:assert/strict'
import { test } from 'node:test'
import { interpretProactiveReply } from '../src/contexts/proactive/decision.js'
import { parseProactivePreferences } from '../src/contexts/proactive/preference-file.js'

test('only live global pauses and limits in the preference section are enforced on the local date', () => {
  const today = new Date(2026, 11, 21, 0, 5)
  const parse = (lines: string) => parseProactivePreferences(`## Pause and volume\r\n${lines}`, today)
  assert.equal(parse('- Pause: all').paused, true)
  assert.equal(parse('- Pause: all until 2026-12-21 (said 2026-12-14: "until then")').paused, true)
  assert.equal(parse('- Pause: all until 2026-12-20').paused, false)
  assert.equal(parse('- Pause: all until 2027-02-30').paused, false)
  assert.deepEqual(parse([
    '- Pause: some topic',
    '- Max: 4 per day (said 2026-12-01: "four")',
    '- Max: 0 per day',
    '- Max: 7 per week',
    '- Max: 99999999999999999999999 per week',
    '```md', '- Pause: all', '```',
    '<!--', '- Pause: all', '- Max: 0 per week', '-->',
    '## Other', '- Pause: all', '- Max: 0 per week',
  ].join('\n')), { paused: false, daily: 0, weekly: 7 })
})

test('preference rules tolerate localized punctuation, heading whitespace and varied attribution quotes', () => {
  const today = new Date(2026, 11, 21)
  const parse = (rule: string) => parseProactivePreferences(`## PAUSE   and\t Volume ##\n${rule}`, today)
  for (const tail of [
    '(said 2026-12-21: “最近别发了”)', '（ Said   2026-12-21 ： ‘暂停’ ）。',
    `(SAID 2026-12-21:'pause').`, '（said 2026-12-21: "pause"）',
  ]) {
    assert.equal(parse(`- Pause:all ${tail}`).paused, true, tail)
    assert.equal(parse(`- Max ：5 per DAY${tail}`).daily, 5, tail)
  }
  assert.equal(parse('- Pause：all until 2026-12-20。').paused, false)
  assert.equal(parse('- Pause：all until 2026-12-21。').paused, true)
  assert.equal(parse('- Max:2 per week.').weekly, 2)
})

test('unclosed comment markers inside fences do not swallow live preferences or reopen commented rules', () => {
  const today = new Date(2026, 11, 21)
  for (const fence of ['```', '~~~']) {
    const text = [
      `${fence}md`, '<!-- unclosed literal example', '## Pause and volume', '- Max: 0 per day', fence,
      '## Pause and volume <!-- inline comment -->', '- Max: 5 per day',
      '<!-- actual comment', fence, '- Pause: all', '-->', '- Max: 3 per week',
    ].join('\n')
    assert.deepEqual(parseProactivePreferences(text, today), { paused: false, daily: 5, weekly: 3 })
  }
})

test('proactive reply convergence separates silence, quiet text and an explicit ring', () => {
  assert.equal(interpretProactiveReply('\n[NO_USER_REPLY]\n'), null)
  assert.deepEqual(interpretProactiveReply('Verified result.\n\n[Draft](artifacts/draft.md)'),
    { mode: 'quiet', content: 'Verified result.\n\n[Draft](artifacts/draft.md)' })
  assert.deepEqual(interpretProactiveReply('[RING]\nDeadline moved to today.'), { mode: 'ring', content: 'Deadline moved to today.' })
  for (const invalid of ['', '[RING]', '[RING]\n[NO_USER_REPLY]', '[NO_USER_REPLY]\nBut here is a message.']) {
    assert.throws(() => interpretProactiveReply(invalid), /invalid_proactive_reply/)
  }
})
