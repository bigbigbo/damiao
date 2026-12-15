import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  EventSeq,
  MessageId,
  ThreadId,
  type AgentEvent,
  type Bootstrap,
  type BrainModelSettings,
  type Message,
  type MessageReadReceipt,
  type ThreadPage,
} from '@damiao/contracts'
import { QueryClient, QueryClientProvider, type InfiniteData } from '@tanstack/react-query'
import { Effect } from 'effect'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createActor } from 'xstate'
import { MainTimeline } from '../src/components/MainTimeline.js'
import { MarkdownContent } from '../src/components/MarkdownContent.js'
import { MessageItem } from '../src/components/MessageItem.js'
import { ModelSettingsPanel } from '../src/components/SettingsDialog.js'
import { Sidebar } from '../src/components/Sidebar.js'
import { ThreadPanel } from '../src/components/ThreadPanel.js'
import { workspaceMachine } from '../src/machines/workspaceMachine.js'
import { queryKeys, type WorkspaceMetaSnapshot } from '../src/queries/keys.js'
import {
  applyBootstrapSnapshot,
  applySseEvent,
  mergeLatestThreadPage,
} from '../src/queries/sync.js'
import { createApiClient } from '../src/services/api.js'
import { DecodeError } from '../src/services/errors.js'

const TOKEN = 'f'.repeat(64)

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function makeBrainModelSettings(overrides: Partial<BrainModelSettings> = {}): BrainModelSettings {
  return {
    models: [
      {
        provider: 'anthropic',
        id: 'claude-sonnet-4-5',
        name: 'Claude Sonnet 4.5',
        reasoning: true,
        strengths: ['工具编排', '长上下文归纳'],
        recommendedFor: '日常秘书编排与复杂多端协调',
      },
      {
        provider: 'openai',
        id: 'gpt-5-mini',
        name: 'GPT-5 Mini',
        reasoning: false,
        strengths: ['极速响应'],
        recommendedFor: '高频轻量问答与快速分流',
      },
    ],
    brainConfig: {
      provider: 'anthropic',
      modelId: 'claude-sonnet-4-5',
      thinkingLevel: 'medium',
      updatedAt: '2026-11-22T00:05:00.000Z',
    },
    effectiveBrainModel: {
      provider: 'anthropic',
      modelId: 'claude-sonnet-4-5',
      thinkingLevel: 'medium',
      source: 'configured',
    },
    ...overrides,
  }
}

test('API client decodes brain-model settings and brain-model update with Effect Schema', async () => {
  let settingsBody: unknown = makeBrainModelSettings()

  const calls: Array<{ method: string; url: string; body: unknown }> = []
  const api = createApiClient({
    baseUrl: 'http://127.0.0.1:17471',
    getToken: () => TOKEN,
    fetchImpl: async (input, init) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ method, url, body })

      if (url.endsWith('/v1/system/brain-model') && method === 'GET') {
        return jsonResponse(settingsBody)
      }
      if (url.endsWith('/v1/system/brain-model') && method === 'PUT') {
        return jsonResponse({
          brainConfig: {
            provider: 'openai',
            modelId: 'gpt-5-mini',
            thinkingLevel: null,
            updatedAt: '2026-11-22T00:13:00.000Z',
          },
          effectiveBrainModel: {
            provider: 'openai',
            modelId: 'gpt-5-mini',
            thinkingLevel: null,
            source: 'configured',
          },
        })
      }
      return jsonResponse({ error: 'Not found' }, 404)
    },
  })

  const loaded = await Effect.runPromise(api.getBrainModelSettings())
  assert.equal(loaded.models.length, 2)
  assert.equal(loaded.brainConfig.modelId, 'claude-sonnet-4-5')
  assert.equal(loaded.effectiveBrainModel.source, 'configured')
  assert.deepEqual(calls[0], {
    method: 'GET',
    url: 'http://127.0.0.1:17471/v1/system/brain-model',
    body: undefined,
  })

  const updated = await Effect.runPromise(
    api.updateBrainModel({ provider: 'openai', modelId: 'gpt-5-mini', thinkingLevel: null }),
  )
  assert.equal(updated.effectiveBrainModel.modelId, 'gpt-5-mini')
  assert.deepEqual(calls[1]?.body, {
    provider: 'openai',
    modelId: 'gpt-5-mini',
    thinkingLevel: null,
  })

  settingsBody = { models: [{ provider: 'openai' }] }
  await assert.rejects(
    Effect.runPromise(api.getBrainModelSettings()),
    (error) => error instanceof DecodeError,
  )
})

test('TanStack Query sync hydrates readReceipts & effectiveBrainModel and processes message.read & brain.model_updated SSE events', async () => {
  const queryClient = new QueryClient()
  const invalidated: string[] = []
  const origInvalidate = queryClient.invalidateQueries.bind(queryClient)
  queryClient.invalidateQueries = ((filters: { queryKey?: readonly unknown[] }) => {
    if (filters?.queryKey) invalidated.push(filters.queryKey.join(':'))
    return origInvalidate(filters as Parameters<typeof origInvalidate>[0])
  }) as typeof queryClient.invalidateQueries

  const userMsg: Message = {
    id: MessageId.make('msg-u1'),
    seq: EventSeq.make(1),
    threadId: null,
    role: 'user',
    content: '早报我扫一眼就行，不用回长文',
    refs: [],
    version: 1,
    createdAt: '2026-11-22T00:01:00.000Z',
  }

  const bootstrap: Bootstrap = {
    messages: [userMsg],
    nextBefore: null,
    cursorSeq: EventSeq.make(2),
    lastSeen: { userLastSeenSeq: EventSeq.make(0), version: 0 },
    brief: [
      {
        count: 1,
        latest: {
          seq: EventSeq.make(2),
          type: 'proactive.candidate_downgraded',
          entityId: 'cand-1',
          version: 1,
          summary: { summary: '进展更新' },
          createdAt: '2026-11-22T00:01:30.000Z',
        },
      },
    ],
    pendingDecisions: [],
    enabledMiniApps: [],
    readReceipts: [
      {
        messageId: MessageId.make('msg-u0'),
        threadId: null,
        mode: 'replied',
        note: null,
        readAt: '2026-11-22T00:00:30.000Z',
      },
    ],
    effectiveBrainModel: {
      provider: 'anthropic',
      modelId: 'claude-sonnet-4-5',
      thinkingLevel: 'medium',
      source: 'configured',
    },
  }

  applyBootstrapSnapshot(queryClient, bootstrap)

  const initialMeta = queryClient.getQueryData<WorkspaceMetaSnapshot>(queryKeys.meta)!
  assert.equal(initialMeta.effectiveBrainModel?.modelId, 'claude-sonnet-4-5')
  const initialReceipts = queryClient.getQueryData<Record<string, MessageReadReceipt>>(queryKeys.readReceipts)!
  assert.equal(initialReceipts['msg-u0']?.mode, 'replied')
  assert.equal(initialReceipts['msg-u1'], undefined)

  // Seed the brain-model settings cache so brain.model_updated updates it in place.
  queryClient.setQueryData<BrainModelSettings>(queryKeys.brainModelSettings, makeBrainModelSettings())

  // ThreadPage readReceipts merge into shared readReceipts cache.
  const threadId = ThreadId.make('th-503')
  const threadPage: ThreadPage = {
    thread: {
      id: threadId,
      title: '测试话题',
      summary: null,
      status: 'open',
      version: 1,
      updatedAt: '2026-11-22T00:02:00.000Z',
    },
    messages: [],
    nextBefore: null,
    readReceipts: [
      {
        messageId: MessageId.make('msg-th-u1'),
        threadId,
        mode: 'acknowledged',
        note: '话题内已确认',
        readAt: '2026-11-22T00:02:10.000Z',
      },
    ],
  }
  mergeLatestThreadPage(queryClient, threadId, threadPage)
  assert.equal(
    queryClient.getQueryData<Record<string, MessageReadReceipt>>(queryKeys.readReceipts)?.['msg-th-u1']?.note,
    '话题内已确认',
  )

  const api = createApiClient({
    getToken: () => TOKEN,
    fetchImpl: async () => jsonResponse(bootstrap),
  })

  // SSE message.read event updates readReceipts immediately and clears acknowledged briefing items.
  const readEvent: AgentEvent = {
    seq: EventSeq.make(3),
    type: 'message.read',
    entityId: userMsg.id,
    version: 1,
    summary: {
      messageId: userMsg.id,
      threadId: null,
      mode: 'acknowledged',
      note: '已清理未读早报',
      readAt: '2026-11-22T00:03:00.000Z',
      markBriefingRead: true,
    },
    createdAt: '2026-11-22T00:03:00.000Z',
  }
  await applySseEvent(queryClient, api, readEvent, null)

  const afterRead = queryClient.getQueryData<Record<string, MessageReadReceipt>>(queryKeys.readReceipts)!
  assert.equal(afterRead['msg-u1']?.mode, 'acknowledged')
  assert.equal(afterRead['msg-u1']?.note, '已清理未读早报')
  assert.deepEqual(queryClient.getQueryData<WorkspaceMetaSnapshot>(queryKeys.meta)?.brief, [])

  // SSE brain.model_updated updates meta and brain-model settings without wiping brainConfig.
  const modelEvent: AgentEvent = {
    seq: EventSeq.make(4),
    type: 'brain.model_updated',
    entityId: 'brain-model',
    version: 2,
    summary: {
      effectiveBrainModel: {
        provider: 'openai',
        modelId: 'gpt-5-mini',
        thinkingLevel: 'low',
        source: 'configured',
      },
    },
    createdAt: '2026-11-22T00:04:00.000Z',
  }
  await applySseEvent(queryClient, api, modelEvent, null)

  assert.equal(
    queryClient.getQueryData<WorkspaceMetaSnapshot>(queryKeys.meta)?.effectiveBrainModel?.modelId,
    'gpt-5-mini',
  )
  const cachedSettings = queryClient.getQueryData<BrainModelSettings>(queryKeys.brainModelSettings)
  assert.equal(cachedSettings?.effectiveBrainModel.modelId, 'gpt-5-mini')
  assert.equal(cachedSettings?.brainConfig.provider, 'anthropic')
  assert.equal(cachedSettings?.models.length, 2)
  assert.ok(invalidated.includes(queryKeys.brainModelSettings.join(':')))
})

test('MarkdownContent and chat bubbles render structured rich text without raw ** or (<path>), reject unsafe links, and show read receipts', () => {
  const richMarkdown = [
    '## 本次变更总结',
    '',
    '已完成 **聊天气泡** 与 *富文本渲染*，并修复 `readReceipts` 同步。',
    '',
    '- 检查 [MessageItem.tsx](packages/web/src/components/MessageItem.tsx) 气泡样式',
    '- 查看 [官方文档](https://example.com/docs) 与 [拦截脚本](javascript:alert(1))',
    '',
    '1. 右对齐用户深色气泡',
    '2. 左对齐秘书浅色气泡',
    '',
    '> **提示**：零外部 Markdown 依赖且杜绝原始星号。',
    '',
    '```ts',
    'const ok = true',
    '```',
  ].join('\n')

  const mdHtml = renderToStaticMarkup(createElement(MarkdownContent, { content: richMarkdown }))
  assert.match(mdHtml, /<h2[^>]*>本次变更总结<\/h2>/)
  assert.match(mdHtml, /<strong[^>]*>聊天气泡<\/strong>/)
  assert.match(mdHtml, /<em[^>]*>富文本渲染<\/em>/)
  assert.match(mdHtml, /<code[^>]*>readReceipts<\/code>/)
  assert.match(mdHtml, /<ul[^>]*>/)
  assert.match(mdHtml, /<ol[^>]*>/)
  assert.match(mdHtml, /<blockquote[^>]*>/)
  assert.match(mdHtml, /<pre[^>]*><code[^>]*>const ok = true<\/code><\/pre>/)
  assert.match(mdHtml, /href="https:\/\/example\.com\/docs"/)
  assert.match(mdHtml, /data-file-path="packages\/web\/src\/components\/MessageItem\.tsx"/)
  // Zero raw ** asterisks, zero raw (<path>), zero unsafe javascript: href!
  assert.doesNotMatch(mdHtml, /\*\*/)
  assert.doesNotMatch(mdHtml, /\(packages\/web\/src\/components\/MessageItem\.tsx\)/)
  assert.doesNotMatch(mdHtml, /javascript:alert/)

  const userMessage: Message = {
    id: MessageId.make('msg-user-bubble'),
    seq: EventSeq.make(10),
    threadId: null,
    role: 'user',
    content: '好的收到，顺便帮我清掉早报',
    refs: [],
    version: 1,
    createdAt: '2026-11-22T00:10:00.000Z',
  }

  const unreadUserHtml = renderToStaticMarkup(createElement(MessageItem, { message: userMessage }))
  assert.match(unreadUserHtml, /ml-auto/)
  assert.match(unreadUserHtml, /damiao-user-bubble/)
  assert.match(unreadUserHtml, /rounded-tr-sm/)
  assert.match(unreadUserHtml, /已发送/)
  assert.doesNotMatch(unreadUserHtml, /已读/)

  const readUserHtml = renderToStaticMarkup(createElement(MessageItem, {
    message: userMessage,
    readReceipt: {
      messageId: userMessage.id,
      threadId: null,
      mode: 'acknowledged',
      note: '已清空未读早报',
      readAt: '2026-11-22T00:10:02.000Z',
    },
  }))
  assert.match(readUserHtml, /message-read-receipt-msg-user-bubble/)
  assert.match(readUserHtml, /已读 · 已清空未读早报/)

  const assistantMessage: Message = {
    id: MessageId.make('msg-assistant-bubble'),
    seq: EventSeq.make(11),
    threadId: null,
    role: 'assistant',
    content: '已更新 **气泡组件**，请检查 [MarkdownContent.tsx](packages/web/src/components/MarkdownContent.tsx)。',
    refs: [],
    version: 1,
    createdAt: '2026-11-22T00:10:05.000Z',
  }
  const assistantHtml = renderToStaticMarkup(createElement(MessageItem, { message: assistantMessage }))
  assert.match(assistantHtml, /rounded-tl-sm/)
  assert.match(assistantHtml, /damiao-assistant-bubble/)
  assert.match(assistantHtml, /Damiao/)
  assert.match(assistantHtml, /<strong[^>]*>气泡组件<\/strong>/)
  assert.doesNotMatch(assistantHtml, /\*\*/)

  // Streaming draft in MainTimeline and ThreadPanel keeps left-aligned secretary bubble style.
  const timelineHtml = renderToStaticMarkup(createElement(MainTimeline, {
    assistantName: '黑豆',
    messages: [{ ...userMessage, refs: [{ kind: 'thread', threadId: 'side-chat-1' }] }, assistantMessage],
    readReceipts: {
      [userMessage.id]: {
        messageId: userMessage.id,
        threadId: null,
        mode: 'replied',
        note: null,
        readAt: '2026-11-22T00:10:05.000Z',
      },
    },
    brief: [],
    briefingCollapsed: false,
    isAcknowledgingBrief: false,
    pendingDecisions: [],
    streamingDrafts: [{
      id: 'stream-1',
      threadId: null,
      content: '正在整理 **执行摘要**...',
      updatedAt: '2026-11-22T00:10:06.000Z',
    }],
    hasOlderMessages: false,
    isFetchingOlder: false,
    isLoading: false,
    onLoadOlder: () => {},
    onCollapseBriefing: () => {},
    onExpandBriefing: () => {},
    onOpenPending: () => {},
    onOpenThreadById: () => {},
    onSendMessage: async () => {},
    onAnswerDecision: async () => {},
  }))
  assert.match(timelineHtml, /正在回复\.\.\./)
  assert.equal(timelineHtml.match(/<span(?: class="truncate")?>黑豆<\/span>/g)?.length, 2)
  assert.match(timelineHtml, /<strong[^>]*>执行摘要<\/strong>/)
  assert.match(timelineHtml, /已读/)
  assert.match(timelineHtml, /message-open-thread-msg-user-bubble/)
  assert.equal(timelineHtml.match(/打开话题/g)?.length, 1)
  const summaryHtml = renderToStaticMarkup(createElement(MessageItem, {
    message: { ...assistantMessage, refs: [{ kind: 'thread', threadId: 'side-chat-2' }] },
    onOpenThreadById: () => {},
  }))
  assert.equal(summaryHtml.match(/打开话题/g)?.length, 1)

  // ThreadPanel also renders ThreadPage readReceipts cleanly.
  const qc = new QueryClient()
  const threadId = ThreadId.make('th-bubble')
  const threadUserMsg: Message = {
    ...userMessage,
    id: MessageId.make('msg-th-user'),
    threadId,
  }
  qc.setQueryData<InfiniteData<ThreadPage, EventSeq | undefined>>(queryKeys.thread(threadId), {
    pages: [{
      thread: {
        id: threadId,
        title: '气泡样式核对',
        summary: null,
        status: 'open',
        version: 1,
        updatedAt: '2026-11-22T00:10:10.000Z',
      },
      messages: [threadUserMsg],
      nextBefore: null,
      readReceipts: [{
        messageId: threadUserMsg.id,
        threadId,
        mode: 'acknowledged',
        note: '收到',
        readAt: '2026-11-22T00:10:12.000Z',
      }],
    }],
    pageParams: [undefined],
  })
  const threadHtml = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(ThreadPanel, {
        api: createApiClient({ getToken: () => TOKEN }),
        threadId,
        pendingDecisions: [],
        streamingDrafts: [],
        onOpenThread: () => {},
        onAnswerDecision: async () => {},
      }),
    ),
  )
  assert.match(threadHtml, /damiao-canvas-glow/)
  assert.match(threadHtml, /已读 · 收到/)
  assert.doesNotMatch(threadHtml, /\*\*/)
})

test('workspaceMachine keeps server lists out of context and Sidebar lists global apps', () => {
  const actor = createActor(workspaceMachine)
  actor.start()

  assert.equal(actor.getSnapshot().context.settingsTab, 'model')
  assert.equal('messages' in actor.getSnapshot().context, false)
  assert.equal('miniApps' in actor.getSnapshot().context, false)

  actor.stop()

  const sidebarHtml = renderToStaticMarkup(createElement(Sidebar, {
    layoutState: 'miniAppFull',
    activeMiniAppId: 'todo-app',
    miniApps: [{ id: 'todo-app', name: '全局待办', version: '1.0.0' }],
    connectionTone: 'active',
    connectionLabel: '已连接',
    onSelectMain: () => {},
    onSelectMiniApp: () => {},
    onOpenSettings: () => {},
  }))
  assert.match(sidebarHtml, /sidebar-main-button/)
  assert.match(sidebarHtml, /sidebar-sidechats-section/)
  assert.match(sidebarHtml, /我的应用/)
  assert.match(sidebarHtml, /全局待办/)
  assert.match(sidebarHtml, /1\.0\.0/)
  assert.match(sidebarHtml, /sidebar-settings-button/)
})

test('ModelSettingsPanel renders the brain model picker and daemon connection card', () => {
  const qc = new QueryClient()
  const api = createApiClient({ getToken: () => TOKEN })

  const html = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(ModelSettingsPanel, {
        api,
        hasToken: true,
        connectionState: 'streaming',
        cursorSeq: EventSeq.make(42),
        settingsOverride: makeBrainModelSettings(),
        onUpdateToken: () => {},
        onClearToken: () => {},
        onForceResync: () => {},
      }),
    ),
  )

  assert.match(html, /brain-model-config-card/)
  assert.match(html, /秘书模型配置/)
  assert.match(html, /自定义配置/)
  assert.match(html, /anthropic \/ claude-sonnet-4-5/)
  assert.match(html, /brain-provider-select/)
  assert.match(html, /brain-model-select/)
  assert.match(html, /Claude Sonnet 4\.5/)
  assert.match(html, /工具编排/)
  assert.match(html, /thinking-level-default/)
  assert.match(html, /thinking-level-xhigh/)
  assert.match(html, /save-brain-model-button/)
  assert.match(html, /reset-brain-model-button/)

  assert.match(html, /本机 Daemon 连接与凭证/)
  assert.match(html, /streaming/)
  assert.match(html, /#42/)
})
