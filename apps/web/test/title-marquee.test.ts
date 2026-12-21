import assert from 'node:assert/strict'
import test from 'node:test'

import {
  formatStaticUnreadTitle,
  formatUnreadMarqueeText,
  shiftMarqueeFrame,
  startDocumentTitleMarquee,
} from '../src/services/titleMarquee.js'

test('formatUnreadMarqueeText and shiftMarqueeFrame rotate Unicode characters cleanly', () => {
  assert.equal(formatUnreadMarqueeText('Damiao', 0), 'Damiao')
  assert.equal(formatUnreadMarqueeText('Damiao', 3), '【3 条未读】Damiao · ')
  assert.equal(formatStaticUnreadTitle('Damiao', 3), '(3) Damiao')

  const base = '【2 条未读】Damiao · '
  assert.equal(shiftMarqueeFrame(base, 0), base)
  assert.equal(shiftMarqueeFrame(base, 1), '2 条未读】Damiao · 【')
  assert.equal(shiftMarqueeFrame(base, Array.from(base).length), base)
})

test('startDocumentTitleMarquee scrolls while unread > 0 and restores base title when cleared', () => {
  const titles: string[] = []
  let tick: (() => void) | null = null
  let cleared = 0
  const fakeTimer = { id: 1 } as unknown as ReturnType<typeof setInterval>

  const stopIdle = startDocumentTitleMarquee({
    baseTitle: 'Damiao',
    unreadCount: 0,
    setTitle: (title) => titles.push(title),
    setIntervalFn: () => {
      throw new Error('should not start timer when unreadCount is 0')
    },
  })
  stopIdle()
  assert.deepEqual(titles, ['Damiao'])

  titles.length = 0
  const stopMarquee = startDocumentTitleMarquee({
    baseTitle: 'Damiao',
    unreadCount: 2,
    intervalMs: 420,
    setTitle: (title) => titles.push(title),
    setIntervalFn: (cb, ms) => {
      assert.equal(ms, 420)
      tick = cb
      return fakeTimer
    },
    clearIntervalFn: (id) => {
      assert.equal(id, fakeTimer)
      cleared += 1
    },
  })

  assert.equal(titles[0], '【2 条未读】Damiao · ')
  assert.ok(tick)
  tick()
  tick()
  assert.equal(titles[1], '2 条未读】Damiao · 【')
  assert.equal(titles[2], ' 条未读】Damiao · 【2')

  stopMarquee()
  assert.equal(cleared, 1)
})

test('startDocumentTitleMarquee falls back to static unread prefix under reduced motion', () => {
  const titles: string[] = []
  const stop = startDocumentTitleMarquee({
    baseTitle: 'Damiao',
    unreadCount: 5,
    reducedMotion: true,
    setTitle: (title) => titles.push(title),
    setIntervalFn: () => {
      throw new Error('should not start timer under reduced motion')
    },
  })
  stop()
  assert.deepEqual(titles, ['(5) Damiao'])
})
