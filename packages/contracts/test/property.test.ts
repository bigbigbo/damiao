import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Arbitrary, Effect, Schema } from 'effect'
import fc from 'fast-check'
import { AgentEvent, BrainQueueSnapshot, CreateMessage, DiscoveredModel, Message, QuoteRef, ScheduleRule } from '../src/index.js'

function generated<S extends Schema.Constraint>(schema: S) {
  const arbitrary = Arbitrary.schema(schema)
  return fc.noShrink(fc.integer()).map((seed) =>
    Effect.runSync(Arbitrary.sampleEffect(arbitrary, { seed, count: 1, size: 4 }))[0]!,
  )
}

function roundTrip<S extends Schema.ConstraintCodec<unknown, unknown>>(schema: S, value: NoInfer<S['Type']>) {
  const encoded = Schema.encodeSync(schema)(value)
  assert.deepEqual(Schema.decodeUnknownSync(schema)(JSON.parse(JSON.stringify(encoded))), JSON.parse(JSON.stringify(value)))
}

test('message and SSE event contracts round trip across JSON', () => {
  fc.assert(fc.property(generated(Message), generated(AgentEvent), generated(BrainQueueSnapshot), (message, event, queue) => {
    roundTrip(Message, message)
    roundTrip(AgentEvent, event)
    roundTrip(BrainQueueSnapshot, queue)
    assert.equal(Schema.is(AgentEvent)({ ...event, seq: -event.seq - 1 }), false)
  }), { seed: 20171, numRuns: 100 })
})

test('a generated quote is accepted in a message, but two quotes are rejected', () => {
  fc.assert(fc.property(generated(QuoteRef), (quote) => {
    const message = { clientRequestId: 'fixture-request', expectedVersion: 0, content: 'Fixture message', refs: [quote] }
    assert.equal(Schema.is(CreateMessage)(message), true)
    assert.equal(Schema.is(CreateMessage)({ ...message, refs: [quote, quote] }), false)
  }), { seed: 20172, numRuns: 100 })
})

test('weekly schedules round trip and reject invalid local dates, weekdays and missing anchors', () => {
  const interval = fc.integer({ min: 2, max: 12 })
  const weekday = fc.integer({ min: 1, max: 7 })
  fc.assert(fc.property(interval, weekday, fc.integer({ min: 1, max: 28 }), (intervalWeeks, dayOfWeek, dayOfMonth) => {
    const unanchored = {
      kind: 'weekly', time: '13:45', weekday: dayOfWeek, intervalWeeks,
    } as const
    const rule = { ...unanchored, anchorDate: `2026-02-${String(dayOfMonth).padStart(2, '0')}` }
    roundTrip(ScheduleRule, Schema.decodeUnknownSync(ScheduleRule)(rule))
    assert.equal(Schema.is(ScheduleRule)(unanchored), false)
    assert.equal(Schema.is(ScheduleRule)({ ...rule, anchorDate: '2026-02-29' }), false)
    assert.equal(Schema.is(ScheduleRule)({ ...rule, weekday: dayOfWeek + 7 }), false)
  }), { seed: 20173, numRuns: 100 })
})

test('DiscoveredModel accepts optional or nullable contextWindow for backward compatibility', () => {
  const legacy = {
    provider: 'fixture-provider',
    id: 'fixture-model',
    name: 'Fixture Model',
    reasoning: true,
    strengths: ['多步推理'],
    recommendedFor: '复杂任务',
  }
  assert.deepEqual(Schema.decodeUnknownSync(DiscoveredModel)(legacy), legacy)
  assert.deepEqual(Schema.decodeUnknownSync(DiscoveredModel)({ ...legacy, contextWindow: null }), {
    ...legacy,
    contextWindow: null,
  })
  for (const contextWindow of [1, 200_000, 100_000_000]) {
    roundTrip(DiscoveredModel, Schema.decodeUnknownSync(DiscoveredModel)({ ...legacy, contextWindow }))
  }
  for (const contextWindow of [0, -1, 1.5, 100_000_001, NaN, Infinity, -Infinity, '200K']) {
    assert.equal(Schema.is(DiscoveredModel)({ ...legacy, contextWindow }), false, String(contextWindow))
  }
})
