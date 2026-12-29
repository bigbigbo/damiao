import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DiscoveredModel, SensorMode, SourceId, ThinkingLevel } from '@damiao/contracts'
import { assertProperty, schemaArbitrary } from '@damiao/testing'
import fc from 'fast-check'
import { initialLibraryState, selectLibraryFilters, updateLibrary } from '../src/tea/library.js'
import {
  displayModelName, filterQuickModels, formatContextWindow, groupModelsByProvider, initialQuickModelPopover,
  initModelSettings, normalizeThinkingLevel, resolveNextThinkingLevel, selectModelDefaults, selectModelForm,
  updateModelSettings, updateQuickModelPopover,
} from '../src/tea/modelSettings.js'
import { selectSettingsContent, selectSettingsNavigation } from '../src/tea/settingsNavigation.js'
import {
  buildCapacityCommand, buildIntervalPatch, initialCapacity, initSensor, selectCapacity, updateCapacity, updateSensor,
} from '../src/tea/sensors.js'

test('library only commits the latest search draft and keeps independent filters through stale callbacks', () => {
  assertProperty(fc.property(fc.array(fc.tuple(fc.string(), fc.string()), { minLength: 1 }), (edits) => {
    let state = updateLibrary(initialLibraryState, { type: 'scopeSelected', scope: 'archived' })
    state = updateLibrary(state, { type: 'kindSelected', kind: 'code' })
    for (const [first, latest] of edits) {
      state = updateLibrary(state, { type: 'searchEdited', value: first })
      const before = selectLibraryFilters(state)
      state = updateLibrary(state, { type: 'searchEdited', value: latest })
      if (first !== latest) {
        state = updateLibrary(state, { type: 'searchElapsed', value: first })
        assert.deepEqual(selectLibraryFilters(state), before)
      }
      state = updateLibrary(state, { type: 'searchElapsed', value: latest })
      const after = selectLibraryFilters(state)
      assert.equal(after.q, latest.trim() || undefined)
      assert.equal(after.scope, 'archived')
      assert.equal(after.kind, 'code')
    }
  }))
})

test('model provider selection picks a model in that group and defaults refresh preserves other form state', () => {
  const models = fc.array(schemaArbitrary(DiscoveredModel), { minLength: 1, maxLength: 8 })
  assertProperty(fc.property(models, fc.string(), schemaArbitrary(ThinkingLevel), (discovered, token, thinkingLevel) => {
    const groups = groupModelsByProvider(discovered)
    const baseline = selectModelDefaults(null, null, groups)
    let state = updateModelSettings(initModelSettings(baseline), { type: 'tokenChanged', value: token })
    state = updateModelSettings(state, { type: 'thinkingChanged', level: thinkingLevel })
    for (const { provider } of discovered) {
      state = updateModelSettings(state, { type: 'providerSelected', provider, groups })
      const form = selectModelForm(state, groups)
      const first = discovered.find((model) => model.provider === provider)!
      assert.equal(form.activeDiscoveredModel, first)
      assert.deepEqual(form.modelsForSelectedProvider, discovered.filter((model) => model.provider === provider))
      assert.equal(form.token, token.trim())
      assert.deepEqual(form.modelCommand, provider.trim() && first.id.trim()
        ? { provider: provider.trim(), modelId: first.id.trim(), thinkingLevel }
        : null)
    }
    state = updateModelSettings(state, { type: 'defaultsChanged', baseline })
    assert.equal(state.selectedModelId, baseline.selectedModelId)
    assert.equal(state.tokenInput, token)
  }))
})

test('sensor highlight and disclosure preserve drafts; only applicable valid intervals are saved', () => {
  assertProperty(fc.property(schemaArbitrary(SensorMode), fc.integer({ min: -10, max: 100_000 }), (mode, number) => {
    const draft = String(number)
    let state = updateSensor(initSensor(false), { type: 'intervalEdited', value: draft })
    state = updateSensor(state, { type: 'highlightChanged', highlighted: true })
    assert.equal(state.expanded, true)
    state = updateSensor(state, { type: 'toggleExpanded' })
    assert.equal(updateSensor(state, { type: 'highlightChanged', highlighted: true }), state)
    assert.equal(state.expanded, false)
    assert.equal(state.intervalDraft, draft)
    const command = buildIntervalPatch(mode, state.intervalDraft)
    if (mode === 'push') assert.deepEqual(command, { patch: {} })
    else if (number >= (mode === 'pull' ? 5 : 60) && number <= 86_400) {
      assert.deepEqual(command, { patch: { intervalSec: number } })
      assert.deepEqual(buildIntervalPatch(mode, ' '), { patch: { intervalSec: null } })
    } else assert.ok('error' in command)
    assert.equal(updateSensor(state, { type: 'configurationSaved' }).intervalDraft, null)
  }))
})

test('cold-index draft survives snapshot changes until save and capacity stays within the valid range', () => {
  assertProperty(fc.property(fc.integer({ min: 45, max: 100_010 }), fc.nat(150_000), (draft, total) => {
    const snapshot = { maxFragments: 5000, totalFragments: total, countsBySource: {}, latestBySource: {} }
    const state = updateCapacity(initialCapacity, { type: 'edit', value: ` ${draft} ` })
    const model = selectCapacity(snapshot, state)
    assert.equal(model.displayedValue, ` ${draft} `)
    assert.ok(model.usage !== null && model.usage >= 0 && model.usage <= 100)
    const command = buildCapacityCommand(model.displayedValue)
    if (draft >= 50 && draft <= 100_000) assert.deepEqual(command, { patch: { maxFragments: draft } })
    else assert.ok('error' in command)
    assert.equal(selectCapacity(snapshot, updateCapacity(state, { type: 'saved' })).displayedValue, '5000')
  }))
})

test('settings panel selection gates authenticated content, and tab selection drops connector focus', () => {
  const tabs = fc.constantFrom('soul', 'model', 'connectors', 'sensors', 'skills', 'herdr', 'proactive', 'privacy')
  assertProperty(fc.property(tabs, fc.boolean(), fc.boolean(), schemaArbitrary(SourceId), (tab, open, token, connectorId) => {
    const jump = selectSettingsNavigation({ type: 'connectorJump', tab: 'sensors', connectorId })
    assert.equal(jump.focusConnectorId, connectorId)
    for (const target of ['connectors', 'sensors', 'herdr', 'skills'] as const) {
      assert.deepEqual(selectSettingsNavigation({ type: 'capabilitySuggestion', tab: target, focusConnectorId: connectorId }), {
        tab: target, focusConnectorId: target === 'connectors' ? connectorId : null,
      })
    }
    assert.equal(selectSettingsNavigation({ type: 'tabSelected', tab }).focusConnectorId, null)
    const content = selectSettingsContent(open, token, tab)
    if (!open) assert.equal(content.activePanel, null)
    else if (!token && tab !== 'model' && tab !== 'proactive') assert.equal(content.activePanel, null)
    else assert.equal(content.activePanel, tab)
    assert.equal(content.queriesEnabled, open && token)
  }))
})

test('quick model popover helpers format context windows, normalize effort, filter models, and reset on close', () => {
  assert.equal(formatContextWindow(1_000_000), '1M')
  assert.equal(formatContextWindow(1_048_576), '1M')
  assert.equal(formatContextWindow(1_500_000), '1.5M')
  assert.equal(formatContextWindow(200_000), '200K')
  assert.equal(formatContextWindow(128_000), '128K')
  assert.equal(formatContextWindow(8_192), '8K')
  assert.equal(formatContextWindow(512), '512')
  assert.equal(formatContextWindow(1), '1')
  assert.equal(formatContextWindow(100_000_000), '100M')
  assert.equal(formatContextWindow(0.1), null)
  assert.equal(formatContextWindow(1.5), null)
  assert.equal(formatContextWindow(100_000_001), null)
  assert.equal(formatContextWindow(Infinity), null)
  assert.equal(formatContextWindow(0), null)
  assert.equal(formatContextWindow(-100), null)
  assert.equal(formatContextWindow(Number.NaN), null)
  assert.equal(formatContextWindow(null), null)
  assert.equal(formatContextWindow(undefined), null)

  assert.equal(normalizeThinkingLevel('high'), 'high')
  assert.equal(normalizeThinkingLevel('xhigh'), 'xhigh')
  assert.equal(normalizeThinkingLevel('off'), null)
  assert.equal(normalizeThinkingLevel(null), null)
  assert.equal(resolveNextThinkingLevel({ reasoning: true }, 'medium'), 'medium')
  assert.equal(resolveNextThinkingLevel({ reasoning: true }, 'off'), null)
  assert.equal(resolveNextThinkingLevel({ reasoning: false }, 'high'), null)

  assert.equal(displayModelName({ id: 'org/alpha', name: 'org/Alpha Pro' }), 'Alpha Pro')
  assert.equal(displayModelName({ id: 'beta-1', name: '  ' }), 'beta-1')

  const discovered = [
    { provider: 'prov-a', id: 'alpha-1', name: 'Alpha Pro', reasoning: true, contextWindow: 1_000_000, strengths: [], recommendedFor: '' },
    { provider: 'prov-b', id: 'beta-fast', name: 'Beta Mini', reasoning: false, contextWindow: 200_000, strengths: [], recommendedFor: '' },
  ]
  const names = new Map([['prov-a', 'Provider Alpha'], ['prov-b', 'Provider Beta']])
  assert.deepEqual(filterQuickModels(discovered, 'alpha', names).map(({ id }) => id), ['alpha-1'])
  assert.deepEqual(filterQuickModels(discovered, 'beta-fast', names).map(({ id }) => id), ['beta-fast'])
  assert.deepEqual(filterQuickModels(discovered, 'prov-b mini', names).map(({ id }) => id), ['beta-fast'])
  assert.deepEqual(filterQuickModels(discovered, 'missing', names), [])

  let state = updateQuickModelPopover(initialQuickModelPopover, { type: 'openChanged', open: true })
  state = updateQuickModelPopover(state, { type: 'queryChanged', value: 'alpha' })
  state = updateQuickModelPopover(state, { type: 'saveStarted', id: 1 })
  state = updateQuickModelPopover(state, { type: 'saveFailed', id: 1, error: '保存失败' })
  assert.equal(state.error, '保存失败')
  state = updateQuickModelPopover(state, { type: 'saveStarted', id: 2 })
  assert.equal(state.error, null)
  state = updateQuickModelPopover(state, { type: 'openChanged', open: false })
  assert.deepEqual(state, initialQuickModelPopover)
  state = updateQuickModelPopover(state, { type: 'saveFailed', id: 2, error: '迟到的保存失败' })
  state = updateQuickModelPopover(state, { type: 'openChanged', open: true })
  assert.equal(state.error, null)
})

test('quick model popover only accepts feedback from the latest save in the open session', () => {
  const open = updateQuickModelPopover(initialQuickModelPopover, { type: 'openChanged', open: true })
  const first = updateQuickModelPopover(open, { type: 'saveStarted', id: 1 })
  const second = updateQuickModelPopover(first, { type: 'saveStarted', id: 2 })
  assert.equal(updateQuickModelPopover(second, { type: 'saveFailed', id: 1, error: '旧错误' }), second)
  const failed = updateQuickModelPopover(second, { type: 'saveFailed', id: 2, error: '新错误' })
  assert.equal(failed.error, '新错误')
  assert.equal(updateQuickModelPopover(failed, { type: 'saveSucceeded', id: 1 }), failed)
  const closed = updateQuickModelPopover(first, { type: 'openChanged', open: false })
  const reopened = updateQuickModelPopover(closed, { type: 'openChanged', open: true })
  assert.equal(updateQuickModelPopover(reopened, { type: 'saveFailed', id: 1, error: '旧错误' }), reopened)
})
