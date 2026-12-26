import assert from 'node:assert/strict'
import test from 'node:test'
import { canAccess, externalURL, workbenchURL } from '../src/policy.ts'

const origin = 'http://127.0.0.1:23456'
const ready = { type: 'ready', origin, pairCode: 'A'.repeat(43) }

test('only a well-formed daemon IPC message can choose a workbench URL', () => {
  assert.equal(workbenchURL(ready).href, origin + '/#pair=' + ready.pairCode)
  for (const message of [undefined, {}, { ...ready, type: 'exit' }, { ...ready, pairCode: 'bad&key' }]) {
    assert.equal(workbenchURL(message), undefined)
  }
  for (const address of [origin + '@evil.example', origin + '/asset', 'http://127.0.0.1:65536', 'https://example.org']) {
    assert.equal(workbenchURL({ ...ready, origin: address }), undefined)
  }
})

test('only external HTTP(S) destinations go to a browser', () => {
  assert.equal(externalURL('https://example.org/oauth', origin), 'https://example.org/oauth')
  for (const url of ['file:///tmp/file', 'javascript:void(0)', 'custom:open', 'about:blank', origin, 'https://user@example.org']) {
    assert.equal(externalURL(url, origin), undefined)
  }
})

test('permission checks are scoped to the exact boot origin', () => {
  assert.equal(canAccess('notifications', origin + '/', origin), true)
  assert.equal(canAccess('clipboard-sanitized-write', origin, origin), true)
  for (const name of ['media', 'clipboard-read', 'display-capture', 'geolocation']) {
    assert.equal(canAccess(name, origin, origin), false)
  }
  assert.equal(canAccess('notifications', 'https://example.org', origin), false)
})
