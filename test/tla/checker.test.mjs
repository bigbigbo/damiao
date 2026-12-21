import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

test('TLA-ts rejects a reachable invariant violation with a counterexample', () => {
  const model = fileURLToPath(new URL('./fixtures/broken-invariant.tla.ts', import.meta.url))
  const { status, stdout, stderr, error } = spawnSync('tla', [model, '-noTE'], { encoding: 'utf8' })
  assert.ifError(error)
  const output = stdout + stderr
  assert.equal(status, 12, output)
  assert.match(output, /Invariant deliveredAtMostOnce is violated/)
  assert.match(output, /State 3: <replayTwice/)
  assert.match(output, /deliveries = 2/)
})
