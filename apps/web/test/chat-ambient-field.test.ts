import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { resolveChatAmbientMode } from '../src/tea/chatAmbient.js'

test('a running reply takes priority over focus; focus alone listens and neither idles', () => {
  assert.equal(resolveChatAmbientMode({ isRunning: false, isFocused: false }), 'idle')
  assert.equal(resolveChatAmbientMode({ isRunning: false, isFocused: true }), 'listening')
  assert.equal(resolveChatAmbientMode({ isRunning: true, isFocused: false }), 'ambient')
  assert.equal(resolveChatAmbientMode({ isRunning: true, isFocused: true }), 'ambient')
})

test('edge wash and micro-grid share an all-four-sides mask with a reduced-motion alternative', async () => {
  const css = await readFile(new URL('../src/styles/chat-ambient.css', import.meta.url), 'utf8')
  const mask = /\.damiao-aura-edge-marquee,\s*\.damiao-aura-edge-grid-mask\s*\{([^}]+)\}/.exec(css)?.[1]
  assert.ok(mask)
  assert.match(mask, /-webkit-mask-image:/)
  assert.match(mask, /(?<!-webkit-)mask-image:/)
  assert.deepEqual([...new Set([...mask.matchAll(/linear-gradient\(to (\w+), black/g)].map(([, direction]) => direction))].sort(),
    ['bottom', 'left', 'right', 'top'])
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*transition:\s*none;[\s\S]*animation:\s*none;/)
})
