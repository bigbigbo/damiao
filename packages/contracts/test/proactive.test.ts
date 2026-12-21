import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Schema } from 'effect'
import { ProactiveFeedQuery, UpdateProactivePreferences, UpdateProactiveTodo, WorldFactInput } from '../src/index.js'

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
