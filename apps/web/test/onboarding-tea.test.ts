import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventSeq, MessageId, type OnboardingUpdatedSummary } from '@damiao/contracts'
import { emptyOnboarding, projectOnboardingSummary } from '../src/tea/onboarding.js'

const claimId = MessageId.make('fixture-greeting')
const sent: OnboardingUpdatedSummary = {
  status: 'icebreaker_sent', stateVersion: 4, claimId, messageId: claimId, messageSeq: EventSeq.make(4), error: null,
  mainTurnCount: 0, declinedCapabilities: [],
  railSteps: { brainConnected: true, personaConfigured: false, orchestrationConfigured: false, railDismissed: false },
}

test('a terminal snapshot settles the greeting when it predates the homepage, even if SSE replays the claim', () => {
  for (const status of ['icebreaker_sent', 'completed'] as const) {
    const summary = { ...sent, status }
    const state = projectOnboardingSummary(emptyOnboarding(), summary, 'snapshot', EventSeq.make(60))
    assert.equal(state.icebreakerSlot, null)
    assert.ok(state.settledClaims.has(claimId))
    assert.equal(projectOnboardingSummary(state, summary, 'event').icebreakerSlot, null)
  }
})

test('promotion still works for an empty or covering homepage, an existing draft, and live SSE', () => {
  for (const oldest of [undefined, EventSeq.make(4), EventSeq.make(1)]) {
    assert.equal(projectOnboardingSummary(emptyOnboarding(), sent, 'snapshot', oldest).icebreakerSlot?.phase, 'promoting')
  }
  const generating = projectOnboardingSummary(emptyOnboarding(), {
    ...sent, status: 'icebreaker_generating', stateVersion: 3, messageId: null, messageSeq: null,
  }, 'event')
  assert.equal(projectOnboardingSummary(generating, sent, 'snapshot', EventSeq.make(60)).icebreakerSlot?.phase, 'promoting')
  assert.equal(projectOnboardingSummary(emptyOnboarding(), sent, 'event', EventSeq.make(60)).icebreakerSlot?.phase, 'promoting')
})

test('a rollback snapshot hides capability cards without rewinding a newer decline event', () => {
  const state = projectOnboardingSummary(emptyOnboarding(), { ...sent, capabilitySuggestionsEnabled: true }, 'snapshot')
  const declined = projectOnboardingSummary(state, {
    ...sent, stateVersion: 5, declinedCapabilities: ['sensors'],
  }, 'event')
  const rolledBack = projectOnboardingSummary(declined, { ...sent, capabilitySuggestionsEnabled: false }, 'snapshot')
  assert.equal(rolledBack.summary?.capabilitySuggestionsEnabled, false)
  assert.equal(rolledBack.summary?.stateVersion, 5)
  assert.deepEqual(rolledBack.summary?.declinedCapabilities, ['sensors'])
})
