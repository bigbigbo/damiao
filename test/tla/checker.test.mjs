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

function checkAuthMutation(filename, guard, invariant, action, replacement = '') {
  const tmp = mkdtempDisposableSync(join(tmpdir(), 'damiao-tla-auth-'))
  try {
    const source = readFileSync(new URL(filename, import.meta.url), 'utf8')
    const mutation = source.replace(guard, replacement)
    assert.notEqual(mutation, source)
    const model = join(tmp.path, filename)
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
  checkAuthMutation('auth-interaction.tla.ts', " || (method === 'oauth' && peer.method === 'oauth')", 'singleOAuthLease', /State 3: <start/)
})

test('AuthInteraction detects a stale response if the prompt revision guard is removed', () => {
  checkAuthMutation('auth-interaction.tla.ts', ' || s.prompt !== revision', 'rejectsStaleResponse', /<respond/)
})

test('provider auth cache rejects a stale poll after a newer response', () => {
  checkAuthMutation('provider-auth-client.tla.ts', ' && revision > cached', 'monotoneSessionRevision', /<completePoll/)
})

test('provider auth cache keeps the 404 tombstone when a terminal poll arrives late', () => {
  checkAuthMutation('provider-auth-client.tla.ts', '!unavailable && ', 'refreshExactlyOnce', /<completePoll/)
})

test('model probe cleanup cannot clear a newer owner', () => {
  checkAuthMutation('model-action-client.tla.ts', 'if (owner === 1) ', 'currentProbeKeepsOwnership', /<finishFirst/)
})

test('icebreaker rejects a dispatch whose target has drifted', () => {
  checkAuthMutation('onboarding-icebreaker.tla.ts', ' || !routeMatches', 'zeroSendWithoutTargetMatch', /<sendUpstream/)
})

test('icebreaker rejects a same-route request after an external credential edit', () => {
  checkAuthMutation('onboarding-icebreaker.tla.ts', "(auth !== 'unchanged' && auth !== 'owned_refresh') || ",
    'zeroSendWithoutTargetMatch', /<sendUpstream/)
})

test('icebreaker checks the lease generation even on the same tab', () => {
  checkAuthMutation('onboarding-icebreaker.tla.ts', '  if (generation !== attempt) return\n', 'staleOwnerZeroMutation', /<lateStaleCallback/)
})

test('icebreaker rejects an orphan message after a failed final CAS', () => {
  checkAuthMutation('onboarding-icebreaker.tla.ts', '      // Both inserts roll back.\n', 'noOrphanMessageOnCasMiss', /<commitOrFail/,
    '      messages += 1\n')
})

test('decision execution rejects a manual close carrying a stale execution version', () => {
  checkAuthMutation('decision-execution.tla.ts', ' || expected !== executionVersion', 'retryMustMatchVersion', /<retryOrManualResolve/,
    " || (resolution !== 'close' && expected !== executionVersion)")
})

test('capability suggestions reject a candidate declined before the reply commits', () => {
  checkAuthMutation('capability-suggestions.tla.ts', ' && !declined(candidate)', 'hintsAndWritesRespectDeclines',
    /<beginOffer\b[\s\S]*<acceptOffer\b[\s\S]*<decline\b[\s\S]*<saveReply\b[\s\S]*invalidRef = TRUE/)
})

test('world fact candidates detect an orphan when duplicate delivery does not skip insertion', () => {
  checkAuthMutation('world-fact-candidates.tla.ts', "if (outcome !== 'sent') return", 'NoOrphanCandidateWithoutMessage',
    /<WorkerCommitOrAbort\("duplicate"\)/, "if (outcome === 'abort') return")
})

test('world fact candidates detect replaying live state instead of the stored response', () => {
  checkAuthMutation('world-fact-candidates.tla.ts', 'matching ? saved.status', 'IdempotentReplayConsistent',
    /<Client(?:Confirm|Dismiss)\b[\s\S]*badReplay = TRUE/, 'matching ? candidate.status')
})

test('foreground steer queue rejects cross-scope steering if the target scope lookup falls back to scope 1', () => {
  checkAuthMutation('foreground-steer-queue.tla.ts', "const scope2Running = permit2 === 'D'",
    'noCrossScopeSteer', /<attemptCrossScopeSteer/, "const scope2Running = permit1 === 'A' && a === 'open'")
})
