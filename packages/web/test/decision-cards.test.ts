import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DecisionId, ThreadId, type Decision } from '@damiao/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { DecisionCard } from '../src/components/DecisionCard.js'
import { ThreadPanel } from '../src/components/ThreadPanel.js'
import { queryKeys } from '../src/queries/keys.js'
import { upsertDecision } from '../src/queries/sync.js'
import { createApiClient } from '../src/services/api.js'

const TOKEN = 'd'.repeat(64)
const threadId = ThreadId.make('th-decisions')

const externalWrite: Decision = {
  id: DecisionId.make('dec-ext-1'),
  threadId,
  kind: 'external_write',
  proposal: {
    title: '外发 PR 评论草稿',
    target: 'github:org/web#88',
    identity: 'personal',
    action: 'comment',
    draft: '默认外发草稿内容，支持直接在待处理抽屉中修改后再确认发送。',
  },
  answer: null,
  status: 'pending',
  expiresAt: null,
  version: 1,
  createdAt: '2026-11-21T12:01:30.000Z',
}

const appEnable: Decision = {
  id: DecisionId.make('dec-app-1'),
  threadId: null,
  kind: 'app_enable',
  proposal: {
    appId: 'pr-radar',
    name: 'PR Radar',
    version: 'v2',
    currentVersion: 'v1',
    description: '盯盘待审 PR 与失败 CI',
    permissions: ['feed.read'],
    endpoints: [
      { method: 'GET', path: '/items', description: 'List items' },
      { method: 'POST', path: '/comment', description: 'Comment', writeExternal: true },
    ],
  },
  answer: null,
  status: 'pending',
  expiresAt: null,
  version: 1,
  createdAt: '2026-11-21T12:02:00.000Z',
}

test('DecisionCard renders the external-write draft editor and the app-enable approval', () => {
  const externalHtml = renderToStaticMarkup(
    createElement(DecisionCard, { decision: externalWrite, onAnswer: async () => {}, onOpenThread: () => {} }),
  )
  assert.match(externalHtml, /decision-card-dec-ext-1/)
  assert.match(externalHtml, /外发 PR 评论草稿/)
  assert.match(externalHtml, /目标: github:org\/web#88/)
  assert.match(externalHtml, /external-write-draft-dec-ext-1/)
  assert.match(externalHtml, /默认外发草稿内容/)
  assert.match(externalHtml, /确认发送/)
  assert.match(externalHtml, /取消发送/)
  assert.match(externalHtml, /打开话题/)

  const appHtml = renderToStaticMarkup(
    createElement(DecisionCard, {
      decision: appEnable,
      onAnswer: async () => {},
      onLoadAppPreview: async () => '<p>preview</p>',
    }),
  )
  assert.match(appHtml, /decision-card-dec-app-1/)
  assert.match(appHtml, /启用独立小应用/)
  assert.match(appHtml, /PR Radar/)
  assert.match(appHtml, /v1 -&gt; v2/)
  assert.match(appHtml, /feed\.read/)
  assert.match(appHtml, /POST \/comment \(外写需确认\)/)
  assert.match(appHtml, /预览界面/)
  assert.match(appHtml, /确认启用/)
  assert.match(appHtml, /暂不启用/)

  const answeredHtml = renderToStaticMarkup(
    createElement(DecisionCard, { decision: { ...appEnable, status: 'approved' }, onAnswer: async () => {} }),
  )
  assert.doesNotMatch(answeredHtml, /确认启用/)
})

test('ThreadPanel and the pending queue stay in sync through the shared decisions cache', () => {
  const queryClient = new QueryClient()
  const api = createApiClient({ getToken: () => TOKEN })
  queryClient.setQueryData<ReadonlyArray<Decision>>(queryKeys.decisions, [externalWrite, appEnable])
  queryClient.setQueryData(queryKeys.thread(threadId), {
    pages: [{
      thread: { id: threadId, title: '评论草稿', summary: null, status: 'open', version: 1, updatedAt: externalWrite.createdAt },
      messages: [],
      nextBefore: null,
    }],
    pageParams: [undefined],
  })

  const render = () => {
    const decisions = queryClient.getQueryData<ReadonlyArray<Decision>>(queryKeys.decisions) ?? []
    const threadHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(ThreadPanel, {
          api,
          threadId,
          pendingDecisions: decisions,
          streamingDrafts: [],
          onOpenThread: () => {},
          onAnswerDecision: async () => {},
        }),
      ),
    )
    const queueHtml = renderToStaticMarkup(
      createElement(
        'div',
        null,
        ...decisions.map((decision) =>
          createElement(DecisionCard, { key: decision.id, decision, compact: true, onAnswer: async () => {} }),
        ),
      ),
    )
    return { decisions, threadHtml, queueHtml }
  }

  const before = render()
  assert.equal(before.decisions.length, 2)
  assert.match(before.threadHtml, /decision-card-dec-ext-1/)
  assert.doesNotMatch(before.threadHtml, /decision-card-dec-app-1/)
  assert.match(before.queueHtml, /decision-card-dec-ext-1/)
  assert.match(before.queueHtml, /decision-card-dec-app-1/)

  upsertDecision(queryClient, { ...externalWrite, status: 'approved', version: 2, answer: { edited: false } })

  const after = render()
  assert.deepEqual(after.decisions.map(({ id }) => id), ['dec-app-1'])
  assert.doesNotMatch(after.threadHtml, /decision-card-dec-ext-1/)
  assert.doesNotMatch(after.queueHtml, /decision-card-dec-ext-1/)
  assert.match(after.queueHtml, /decision-card-dec-app-1/)
})
