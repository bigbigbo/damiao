import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  Bootstrap, CreateDecision, DecisionId, EventSeq, MessageId, ThreadId,
  type Decision, type Message,
} from '@damiao/contracts'
import { Option, Schema } from 'effect'
import {
  decodeInlineWidgetRef, extractInlineWidgetRefs, extractMessageMeta, extractReplyReadReceipts,
  hasProposalCard, matchesProposalCard, replayMessage,
} from '../src/services/payloads.js'
import { initModelAction, initModelSettings, selectModelForm, updateModelAction } from '../src/tea/modelSettings.js'
import {
  applyAuthSnapshot, deviceSecondsLeft, emptyAuthRegistry, endpointDefaults, hasProtectedComposerInput, initialProviderAuth,
  isActiveSession, markAuthSessionUnavailable, selectProviderView, updateDeviceFeedback, updateProviderAuth,
  validPromptValue, validateCustom, validateRelay,
} from '../src/tea/providerAuth.js'
import { authSnapshot, fixtureTime, sessionId } from './onboarding-fixtures.js'

test('auth views recover an active session, and stale list/poll snapshots cannot reopen terminal or missing sessions', () => {
  const one = authSnapshot()
  const two = authSnapshot({ revision: 2, status: 'verifying', activePrompt: null })
  const terminal = authSnapshot({ revision: 3, status: 'synced_with_warning', finishedAt: fixtureTime, warning: '未同步' })
  const initial = applyAuthSnapshot(emptyAuthRegistry, one)
  assert.deepEqual(selectProviderView(initialProviderAuth, initial.snapshots), { type: 'session', id: sessionId })
  const home = updateProviderAuth(initialProviderAuth, { type: 'view', view: { type: 'home' } })
  assert.deepEqual(selectProviderView(home, initial.snapshots), { type: 'home' })
  const advanced = applyAuthSnapshot(initial, two)
  assert.equal(applyAuthSnapshot(advanced, one), advanced)
  const ended = applyAuthSnapshot(advanced, terminal)
  assert.equal(ended.snapshots.some(isActiveSession), false)
  assert.equal(ended.snapshots[0]?.warning, '未同步')
  assert.equal(ended.snapshots[0]?.activePrompt, null)
  assert.equal(applyAuthSnapshot(ended, authSnapshot({ revision: 4 })), ended)
  const cancelled = applyAuthSnapshot(advanced, authSnapshot({ status: 'cancelled', revision: 3, finishedAt: fixtureTime }))
  assert.equal(applyAuthSnapshot(cancelled, two), cancelled)
  const missing = markAuthSessionUnavailable(advanced, sessionId)
  assert.equal(missing.snapshots.length, 0)
  assert.equal(applyAuthSnapshot(missing, two), missing)
  assert.equal(applyAuthSnapshot(missing, terminal), missing)
  const successor = authSnapshot({ sessionId: 'pauth_22345678-1234-1234-1234-123456789abc' })
  assert.deepEqual(applyAuthSnapshot(missing, successor).snapshots, [successor])
  assert.equal(markAuthSessionUnavailable(ended, sessionId), ended)
})

test('relay and custom drafts reuse the daemon URL contract and reject command-like credentials', () => {
  const draft = { ...endpointDefaults, baseUrl: 'http://[::1]:11434/v1', modelIds: 'fixture-model', credential: 'fixture credential' }
  const relay = validateRelay(draft)
  assert.ok(relay.ok)
  assert.equal(relay.input.providerId, undefined)
  assert.equal(relay.input.baseUrl, draft.baseUrl)
  assert.equal(relay.input.explicitApi, 'openai-completions')
  for (const baseUrl of ['http://gateway.example.invalid/v1', 'http://127.1/v1', 'https://example.invalid/v1?',
    'https://example.invalid/v1#', 'https://name@example.invalid/v1', 'https://example.invalid/\n', '!fixture']) {
    assert.equal(validateRelay({ ...draft, baseUrl }).ok, false, baseUrl)
  }
  for (const credential of [' !fixture', 'fixture\u0000value', 'line\nbreak']) {
    assert.equal(validateRelay({ ...draft, credential }).ok, false)
  }
  const env = validateRelay({ ...draft, baseUrl: 'https://example.invalid/v1', mode: 'env_var', credential: 'EXAMPLE_KEY' })
  assert.ok(env.ok)
  assert.deepEqual(env.input.credential, { mode: 'env_var', envVarName: 'EXAMPLE_KEY' })
  assert.equal(validateRelay({ ...draft, mode: 'env_var', credential: '$EXAMPLE_KEY' }).ok, false)
  const custom = { ...draft, id: 'fixture', name: 'Fixture', mode: 'none' as const, credential: '' }
  assert.equal(validateCustom(custom).ok, true)
  assert.equal(validateCustom({ ...custom, baseUrl: 'https://example.invalid/v1' }).ok, false)
  assert.equal(validateCustom({ ...custom, modelIds: 'same\nsame' }).ok, false)
})

test('provider prompt validation, device expiry and independent browser feedback', () => {
  const text = { type: 'text', promptId: 'one', message: 'Continue', allowEmpty: true } as const
  assert.equal(validPromptValue(text, ''), true)
  assert.equal(validPromptValue({ ...text, allowEmpty: false }, ''), false)
  assert.equal(validPromptValue({ ...text, type: 'manual_code' }, '\n'), false)
  assert.equal(validPromptValue({ ...text, type: 'secret' }, '!fixture'), false)
  assert.equal(validPromptValue({ ...text, type: 'select', options: [{ id: 'one', label: 'One' }] }, 'one'), true)
  assert.equal(validPromptValue({ ...text, type: 'select', options: [] }, 'one'), false)
  assert.deepEqual(updateDeviceFeedback({ copy: 'blocked', open: 'idle' }, { type: 'open', result: 'ok' }), { copy: 'blocked', open: 'ok' })
  const notice = {
    type: 'device_code', userCode: 'TEST-CODE', verificationUri: 'https://auth.example.invalid/device',
    expiresInSeconds: 30, intervalSeconds: null, copyCodeOnConfirm: true, openBrowserOnConfirm: true, at: fixtureTime,
  } as const
  const now = Date.parse(fixtureTime)
  assert.equal(deviceSecondsLeft(notice, new Date(now + 15_000).toISOString(), now + 500), 15)
  assert.equal(deviceSecondsLeft(notice, new Date(now + 60_000).toISOString(), now + 29_001), 1)
  assert.equal(deviceSecondsLeft(notice, new Date(now + 60_000).toISOString(), now + 32_000), 0)
})

test('stale connectivity results do not return after a round trip between models, and unmatched IDs cannot be saved', () => {
  const started = updateModelAction(initModelAction('first'), { type: 'start', id: 1 })
  const switched = updateModelAction(started, { type: 'target', key: 'second', preservePending: false })
  const back = updateModelAction(switched, { type: 'target', key: 'first', preservePending: false })
  assert.equal(updateModelAction(back, { type: 'finish', id: 1, result: null, saved: true, error: null }), back)
  assert.equal(selectModelForm(initModelSettings({
    selectedProvider: 'manual', selectedModelId: 'made-up', selectedThinkingLevel: null,
  }), new Map()).modelCommand, null)
  const blank = { draft: '', attachments: [], uploading: 0, quote: null }
  assert.equal(hasProtectedComposerInput(blank), false)
  for (const input of [{ draft: ' ' }, { uploading: 1 }, { quote: {} }, { attachments: [{}] }]) {
    assert.equal(hasProtectedComposerInput({ ...blank, ...input }), true)
  }
})

test('read decoders tolerate future kinds but attach proposals only with a matching tuple', () => {
  const id = DecisionId.make('fixture-decision')
  const threadId = ThreadId.make('fixture-thread')
  const message: Message = {
    id: MessageId.make('fixture-card'), role: 'assistant', threadId,
    content: '提案', refs: [], version: 1, seq: EventSeq.make(3), createdAt: fixtureTime,
  }
  const decision: Decision = {
    id, kind: 'future_proposal', threadId, proposal: { cardMessageId: message.id }, answer: null,
    status: 'pending', expiresAt: null, version: 1, createdAt: fixtureTime,
  }
  const ref = { kind: decision.kind, decisionId: id }
  const linked = { ...message, refs: [ref, { kind: 'reply_to', messageId: 'fixture-origin' }] }
  const snapshot = {
    messages: [linked], pendingDecisions: [decision], nextBefore: null, cursorSeq: 3,
    enabledMiniApps: [], brief: [], lastSeen: { userLastSeenSeq: 0, version: 0 },
  }
  assert.equal(Schema.decodeUnknownSync(Bootstrap)(snapshot).pendingDecisions[0]?.kind, 'future_proposal')
  assert.equal(Schema.is(CreateDecision)({ kind: decision.kind, proposal: {}, expectedVersion: 0, clientRequestId: 'fixture-request' }), false)
  assert.equal(matchesProposalCard(decision, linked, ref), true)
  assert.equal(extractMessageMeta(linked, new Map([[id, decision]])).linkedDecisionId, id)
  assert.equal(extractReplyReadReceipts([linked], [decision])[0]?.mode, 'proposed')
  assert.equal(extractReplyReadReceipts([linked])[0]?.mode, 'replied')
  for (const unmatched of [
    { ...decision, id: DecisionId.make('different') }, { ...decision, kind: 'external_write' },
    { ...decision, threadId: null }, { ...decision, proposal: { cardMessageId: 'different' } },
  ]) {
    assert.equal(hasProposalCard(unmatched), true)
    assert.equal(matchesProposalCard(unmatched, linked, ref), false)
    assert.equal(extractReplyReadReceipts([linked], [unmatched])[0]?.mode, 'replied')
  }
  assert.equal(hasProposalCard({ ...decision, proposal: {} }), false)
  for (const cardMessageId of [null, '', '  ']) {
    const standalone = { ...decision, proposal: { cardMessageId } }
    assert.equal(hasProposalCard(standalone), false)
    assert.equal(matchesProposalCard(standalone, linked, ref), false)
  }
  assert.equal(matchesProposalCard(decision, { ...linked, role: 'user' }, ref), false)
  const widget = { kind: 'capability_suggestion', category: 'skills', targetTab: 'skills', reasonSummary: 'Synthetic hint' }
  assert.equal(Option.isSome(decodeInlineWidgetRef(widget)), true)
  assert.equal(Option.isNone(decodeInlineWidgetRef({ ...widget, targetTab: 'future-tab' })), true)
  assert.equal(Option.isNone(decodeInlineWidgetRef({ ...widget, action: 'unsafe' })), true)
  assert.deepEqual(extractInlineWidgetRefs({ ...message, refs: [widget] }), [widget])
  assert.deepEqual(extractInlineWidgetRefs({ ...message, role: 'user', refs: [widget] }), [])
  assert.deepEqual(replayMessage({ ...linked, role: 'user',
    refs: [ref, { kind: 'quote', messageId: 'quoted', role: 'assistant', excerpt: '原文' }] }), {
    content: linked.content, quote: { kind: 'quote', messageId: 'quoted', role: 'assistant', excerpt: '原文' },
  })
})
