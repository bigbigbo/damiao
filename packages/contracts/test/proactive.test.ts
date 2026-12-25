import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Schema } from 'effect'
import {
  ConfirmWorldFactCandidateInput, DismissWorldFactCandidateInput, ProactiveFeedQuery, UpdateProactivePreferences,
  UpdateProactiveTodo, WorldFactCandidateInput, WorldFactCandidateQuery, WorldFactInput,
} from '../src/index.js'

test('proactive commands reject retired actions, invalid windows, missing versions and extraneous fields', () => {
  const strict = { onExcessProperty: 'error' } as const
  assert.throws(() => Schema.decodeUnknownSync(UpdateProactiveTodo, strict)({ state: 'done' }))
  assert.deepEqual(Schema.decodeUnknownSync(UpdateProactiveTodo, strict)({ state: 'faded', version: 1, reviewNote: 'No longer relevant' }),
    { state: 'faded', version: 1, reviewNote: 'No longer relevant' })
  assert.throws(() => Schema.decodeUnknownSync(UpdateProactiveTodo, strict)({ state: 'faded', version: 1, reviewNote: ' ' }))
  assert.throws(() => Schema.decodeUnknownSync(UpdateProactivePreferences, strict)({ windowHours: 73 }))
  assert.throws(() => Schema.decodeUnknownSync(UpdateProactivePreferences, strict)({ enabled: true, ring: true }))
  assert.deepEqual(Schema.decodeUnknownSync(UpdateProactivePreferences, strict)({ excludedSources: ['private'] }), { excludedSources: ['private'] })
  assert.throws(() => Schema.decodeUnknownSync(ProactiveFeedQuery)({ before: 0 }))
  assert.throws(() => Schema.decodeUnknownSync(WorldFactInput)({
    factKey: 'release', summary: '发布提前', impact: 'global', deadlineAt: '2026-12-19T10:00:00Z', expiresAt: '2026-12-18T10:00:00Z',
  }))
})

test('candidate-only keys normalize to bounded ASCII identifiers without narrowing manual fact keys', () => {
  const decode = Schema.decodeUnknownSync(WorldFactCandidateInput, { onExcessProperty: 'error' })
  const summary = '某同事未来两天请假'
  assert.equal(decode({ factKey: '  Team.A_2:Leave-Notice  ', summary }).factKey, 'team.a_2:leave-notice')
  assert.equal(decode({ factKey: '1' + 'a'.repeat(79), summary }).factKey.length, 80)
  for (const factKey of ['-leave', 'a'.repeat(81), 'leave notice', 'leave\nnotice', 'leave\u0000notice', '请假']) {
    assert.throws(() => decode({ factKey, summary }), /仅允许小写字母、数字及/)
  }
  assert.equal(Schema.decodeUnknownSync(WorldFactInput)({ factKey: '同事 请假', summary, impact: 'normal' }).factKey, '同事 请假')
  assert.throws(() => decode({ factKey: 'leave', summary, impact: 'global' }))
  assert.throws(() => decode({ factKey: 'leave', summary, sourceRef: 'desk:example' }))
  assert.throws(() => decode({ factKey: 'leave', summary, evidenceFeedIds: ['1', '2', '3', '4', '5'] }))
  assert.throws(() => decode({ factKey: 'leave', summary, deadlineAt: '2035-01-05', expiresAt: '2035-01-04' }))
})

test('candidate commands are one-click only and batch hydration accepts up to fifty IDs', () => {
  const command = { clientRequestId: 'request', expectedVersion: 1 }
  const strict = { onExcessProperty: 'error' } as const
  for (const schema of [ConfirmWorldFactCandidateInput, DismissWorldFactCandidateInput]) {
    const decode = Schema.decodeUnknownSync(schema, strict)
    assert.deepEqual(decode(command), command)
    assert.throws(() => decode({ ...command, expectedVersion: 0 }))
    assert.throws(() => decode({ ...command, summary: 'changed' }))
    assert.throws(() => decode({ ...command, expiresAt: '2035-01-04' }))
  }
  const query = Schema.decodeUnknownSync(WorldFactCandidateQuery, strict)
  const ids = Array.from({ length: 50 }, (_, i) => `candidate-${i}`)
  assert.deepEqual(query({ ids: ids.join(',') }), { ids })
  assert.throws(() => query({ ids: [...ids, 'overflow'].join(',') }))
  assert.throws(() => query({ ids: 'candidate,,other' }))
  assert.throws(() => query({ status: 'pending', ids: 'candidate' }))
  assert.throws(() => query({ status: 'unknown' }))
})
