import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Schema } from 'effect'
import { AttentionBudget, AttentionConfig, UpdateAttentionConfigInput } from '../src/attention.js'

test('continuation config distinguishes an omitted cap from unlimited and zero', () => {
  const decodePatch = Schema.decodeUnknownSync(UpdateAttentionConfigInput)
  const lane = { work: true, personal: true }
  const config = {
    dailyQuota: 3, dailyTokenCap: 1_000_000, arrivalHour: 9, wrapHour: 18, prepDailyCap: 20_000,
    moments: { arrival: lane, shift: lane, ps: lane, wrap: lane }, mutedUntil: null,
    silentProbes: { gh_pr: true, jira: true, git_ref: true, calendar: true },
  }
  for (const patch of [{}, { continuationDailyCap: null }, { continuationDailyCap: 0 }, { continuationDailyCap: 500_000 }]) {
    assert.deepEqual(decodePatch(patch), patch)
    assert.deepEqual(Schema.decodeUnknownSync(AttentionConfig)({ ...config, ...patch }), { ...config, ...patch })
  }
  for (const continuationDailyCap of [-1, 0.1, 'unlimited', 2_000_001]) {
    assert.throws(() => decodePatch({ continuationDailyCap }))
  }
})

test('budget snapshots preserve reported continuation spend even when the cap is null', () => {
  const budget = { spentTokens: 25_000, tokenCap: 10_000, cardsToday: 0, dailyQuota: 3, prepTokens: 0, prepCap: 20_000 }
  const decode = Schema.decodeUnknownSync(AttentionBudget)
  assert.deepEqual(decode(budget), budget)
  const unlimited = { ...budget, continuationTokens: 25_000, continuationCap: null }
  assert.deepEqual(decode(unlimited), unlimited)
})
