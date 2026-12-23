import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

function checkAuthMutation(guard, invariant, action) {
  const tmp = mkdtempDisposableSync(join(tmpdir(), 'damiao-tla-auth-'))
  try {
    const source = readFileSync(new URL('./auth-interaction.tla.ts', import.meta.url), 'utf8')
    const mutation = source.replace(guard, '')
    assert.notEqual(mutation, source)
    const model = join(tmp.path, 'auth-interaction.tla.ts')
    writeFileSync(model, mutation)
    const { status, stdout, stderr, error } = spawnSync('tla', [model, '-noTE', '-seed', '1', '-fp', '0'], { encoding: 'utf8' })
    assert.ifError(error)
    const output = stdout + stderr
    assert.equal(status, 12, output)
    assert.ok(output.includes(`Invariant ${invariant} is violated`), output)
    assert.match(output, action)
  } finally { tmp.remove() }
}

test('AuthInteraction detects a second OAuth lease if the cross-provider guard is removed', () => {
  checkAuthMutation(" || (method === 'oauth' && peer.method === 'oauth')", 'singleOAuthLease', /State 3: <start/)
})

test('AuthInteraction detects a stale response if the prompt revision guard is removed', () => {
  checkAuthMutation(' || s.prompt !== revision', 'rejectsStaleResponse', /<respond/)
})
