import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { CreateAgentSessionOptions, ExtensionFactory, ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { MessageId } from '@damiao/contracts'
import { brainPersonaPrompt, conversationHistoryPrompt, deliveredMessagePrompt, sideChatSeedPrompt } from '@damiao/prompts'
import { Schema } from 'effect'
import { agentHomeFence, commitAgentHomeWrite } from '../../platform/agent-home-lock.js'
import { createAssetGuardExtension } from '../assets/guard.js'
import { normalizeMcpConnectorSourceId } from '../connectors/mcp-pool.js'
import { CapabilitySettings, defaultStateDirectory } from './capabilities.js'
import type { InferenceRequest } from './domain.js'
import { BrainModelConfigStore } from './model-config.js'
import { safeModelFailure } from './model-request-errors.js'
import { createBackgroundReadOnlyExtension, createCatastrophicBashGuardExtension, createFocusProjectionGuardExtension, createHerdrLifecycleGuardExtension, createOutputCapExtension } from './pi-guards.js'
import { defaultSoul } from './soul.js'
import { buildSystemPrompt, DEFAULT_TAIL_CHAR_BUDGET, herdrReady, tailWithinBudget } from './standing-context.js'

const MAX_AUTO_COMPACTION_CONTEXT_TOKENS = 200_000
const FOREGROUND_AUTO_MAX_RETRIES = 1

const UUID_SHAPE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function toValidPiSessionId(threadId: string | null): string {
  if (threadId === null) return '00000000-0000-4000-8000-000000000001'
  if (UUID_SHAPE_RE.test(threadId)) return threadId.toLowerCase()
  const hex = createHash('sha256').update(threadId).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/**
 * Appends Damiao's spoken proactive message into the persistent Pi session JSONL (when one exists)
 * so subsequent foreground turns know what Damiao proactively told the user (Section 7.1 & Decision F).
 */
export async function appendSpokenProactiveToPiSession(input: {
  readonly stateDir: string
  readonly cwd: string
  readonly threadId: string | null
  readonly content: string
  readonly sentAt: string
  readonly messageId?: MessageId
  readonly source?: 'schedule' | 'proactive' | 'herdr-question' | 'herdr-delivery' | 'onboarding'
}): Promise<boolean> {
  const { SessionManager } = await import('@earendil-works/pi-coding-agent')
  const sessionsDir = join(input.stateDir, 'sessions')
  const sessionId = toValidPiSessionId(input.threadId)
  const existingPath = SessionManager.findById(input.cwd, sessionId, sessionsDir)
  if (!existingPath) {
    // When no Pi session file exists yet, first foreground turn will seed full SQLite history including this message.
    return false
  }
  return commitAgentHomeWrite(input.stateDir, () => {
    const sm = SessionManager.open(existingPath, sessionsDir, input.cwd)
    const entryType = input.messageId ? `${input.source ?? 'proactive-sent'}:${input.messageId}` : 'proactive-sent'
    if (input.messageId && sm.getEntries().some((entry) => entry.type === 'custom_message' && (
      entry.customType === entryType || entry.customType === 'daemon-history' && Array.isArray(entry.details)
        && entry.details.includes(input.messageId)
    ))) return true
    sm.appendCustomMessageEntry(
      entryType,
      deliveredMessagePrompt.render({
        source: input.source, hasMessageId: Boolean(input.messageId), sentAt: input.sentAt, content: input.content,
      }),
      false,
    )
    return true
  })
}

/**
 * Opens the pi session for one turn. With a state directory and `sessionMode !== 'ephemeral'`,
 * the session is the persistent JSONL session of that conversation; background wakeups and memory
 * consolidation use `sessionMode: 'ephemeral'` so they run in a compact in-memory context.
 */
export async function openPiSession(
  request: InferenceRequest,
  {
    modelRuntime,
    model,
    configStore = new BrainModelConfigStore(),
    tailCharBudget = DEFAULT_TAIL_CHAR_BUDGET,
    stateDir,
    agentDir,
    deviceId,
    homeSignal,
  }: Required<Pick<CreateAgentSessionOptions, 'modelRuntime'>> & Pick<CreateAgentSessionOptions, 'model'> & {
    configStore?: BrainModelConfigStore
    tailCharBudget?: number
    stateDir?: string
    agentDir?: string
    deviceId?: string
    homeSignal?: AbortSignal
  },
) {
  const {
    createAgentSession,
    createMcpExtension,
    createToolSearchExtension,
    DEFAULT_COMPACTION_SETTINGS,
    DefaultResourceLoader,
    getAgentDir,
    SessionManager,
    SettingsManager,
  } = await import('@earendil-works/pi-coding-agent')
  homeSignal?.throwIfAborted()
  const { cwd, instructions, context, tools, soul = defaultSoul } = request
  const unattended = request.readOnlyGuard?.unattended === true
  const mountedTools = request.disableAllTools ? [] : unattended
    ? tools.filter(({ name, readOnly }) => readOnly === true || name === 'loop_continuation_settle')
    : tools
  const isEphemeral = request.sessionMode === 'ephemeral'
  const composedSystemPrompt = request.scheduledQuery?.instructions ?? (request.disableAllTools ? instructions : brainPersonaPrompt.render({
    name: soul.name, personality: soul.personality, instructions,
    ...(request.coordinationPrompt ? {} : {
      base: buildSystemPrompt(context.message.threadId === null ? 'main' : 'side_chat', request.herdrEnvironment),
    }),
  }))

  let sessionManager: ReturnType<typeof SessionManager.inMemory>
  if (stateDir && !isEphemeral) {
    const sessionsDir = join(stateDir, 'sessions')
    sessionManager = commitAgentHomeWrite(stateDir, () => {
      mkdirSync(sessionsDir, { recursive: true, mode: 0o700 })
      const sessionId = toValidPiSessionId(context.message.threadId)
      const existingPath = SessionManager.findById(cwd, sessionId, sessionsDir)
      return existingPath
        ? SessionManager.open(existingPath, sessionsDir, cwd)
        : SessionManager.create(cwd, sessionsDir, { id: sessionId })
    })
    const fence = agentHomeFence(stateDir)
    // Pi serializes synchronously here, including its first flush of fileEntries.
    const persist = sessionManager._persist.bind(sessionManager)
    sessionManager._persist = (entry) => {
      const write = () => {
        if (entry.type !== 'message' || entry.message.role !== 'assistant'
          || (entry.message.stopReason !== 'error' && entry.message.stopReason !== 'aborted')) return persist(entry)
        const original = entry.message
        if (!original.errorMessage) return persist(entry)
        entry.message = { ...original, errorMessage: safeModelFailure(original) }
        try { persist(entry) } finally { entry.message = original }
      }
      return fence ? fence.commit(write) : write()
    }
  } else {
    sessionManager = SessionManager.inMemory(cwd)
  }
  if (sessionManager.getEntryCount() === 0 && !isEphemeral) {
    const summary = context.threadSummary?.trim()
    if (summary) sessionManager.appendCustomMessageEntry('sidechat-seed', sideChatSeedPrompt.render({ summary }), false)
    const tail = tailWithinBudget(context.history, tailCharBudget)
    if (tail.length) {
      const history = tail.map(({ role, content }) => ({ role, content }))
      sessionManager.appendCustomMessageEntry('daemon-history', conversationHistoryPrompt.render({ history }),
        false, tail.map(({ id }) => id))
    }
  }

  const effective = model ? undefined : await configStore.getEffectiveModel(cwd)
  if (!model && request.modelOverride) {
    const overrideModel = modelRuntime!.getModel(request.modelOverride.provider, request.modelOverride.modelId)
    if (overrideModel) {
      model = overrideModel
    } else throw new Error(`Requested Pi model override ${request.modelOverride.provider}/${request.modelOverride.modelId} was not found`)
  }
  if (!model && effective?.provider && effective?.modelId) {
    const resolvedModel = modelRuntime!.getModel(effective.provider, effective.modelId)
    if (resolvedModel) {
      model = resolvedModel
    } else if (effective.source === 'configured') {
      throw new Error(`Configured Pi model ${effective.provider}/${effective.modelId} was not found`)
    }
  }
  const thinkingLevel = request.thinkingOverride
    ? (model && !model.reasoning ? 'off' : request.thinkingOverride)
    : (model && !model.reasoning ? 'off' : effective?.thinkingLevel ?? 'high')

  const settingsManager = SettingsManager.inMemory({
    defaultProvider: request.modelOverride?.provider ?? effective?.provider ?? undefined,
    defaultModel: request.modelOverride?.modelId ?? effective?.modelId ?? undefined,
    defaultThinkingLevel: thinkingLevel,
    ...(deviceId ? { deviceId } : {}),
    cacheWarming: 'off',
    compaction: { enabled: !isEphemeral },
    // Cap foreground auto-retries to 1 (2 attempts total) so an upstream hang cannot stall a session for 15-20 minutes;
    // disable retries on budgeted/background turns where an extra request would exceed the budget check.
    retry: {
      enabled: !request.scheduledQuery && !request.coordinationPrompt && !request.disableAllTools && request.tokenBudget === undefined,
      maxRetries: FOREGROUND_AUTO_MAX_RETRIES,
    },
  }, { projectTrusted: false })

  const capabilities = new CapabilitySettings(stateDir ?? defaultStateDirectory())
  const extensionFactories: ExtensionFactory[] = [
    ...(request.maxOutputTokens === undefined ? [] : [createOutputCapExtension(request.maxOutputTokens)]),
    ...(request.disableAllTools || request.customToolsOnly
      ? []
      : [
          ...(request.scheduledQuery || unattended ? [] : [createMcpExtension({
            loadConfig() {
              const config = capabilities.loadMcp()
              const excluded = request.excludeMcpConnectorIds
              if (!excluded?.size) return config
              const servers = config.servers.filter(({ name }) => {
                const id = normalizeMcpConnectorSourceId(name)
                return !id || !excluded.has(id)
              })
              return { ...config, servers }
            },
            startupWaitMs: 2_500,
          })]),
          createToolSearchExtension(),
          createCatastrophicBashGuardExtension(),
          createHerdrLifecycleGuardExtension(stateDir ?? defaultStateDirectory(), cwd),
          createFocusProjectionGuardExtension(stateDir ?? defaultStateDirectory(), cwd),
          ...(request.assetGuard ? [createAssetGuardExtension(request.assetGuard, cwd)] : []),
          ...(request.readOnlyGuard ? [createBackgroundReadOnlyExtension(request.readOnlyGuard, cwd, mountedTools)] : []),
        ]),
  ]

  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: agentDir ?? getAgentDir(),
    settingsManager,
    noSkills: true,
    noExtensions: true,
    extensionFactories,
    skillsOverride: () => {
      if (!request.disableAllTools && !request.customToolsOnly) {
        try {
          const skills = capabilities.enabledSkills().filter((skill) => skill.name !== 'herdr' || herdrReady(request.herdrEnvironment))
          return { skills, diagnostics: [] }
        } catch { /* Broken local skill settings must not block the turn. */ }
      }
      return { skills: [], diagnostics: [] }
    },
    noContextFiles: true,
    noPromptTemplates: true,
    noThemes: true,
    systemPrompt: composedSystemPrompt,
  })
  await resourceLoader.reload()

  let sessionRef: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined
  let endedWithDecision = false
  const customTools: ToolDefinition[] = mountedTools.map((tool) => ({
    name: tool.name, label: tool.name, description: tool.description,
    parameters: (tool.jsonSchema ?? Schema.toJsonSchemaDocument(tool.parameters).schema) as ToolDefinition['parameters'],
    executionMode: 'sequential',
    async execute(_id, input, signal) {
      const result = await tool.execute(input, signal)
      const endsTurn =
        typeof result === 'object' && result !== null && !Array.isArray(result)
        && (('status' in result && result.status === 'pending_decision')
          || (tool.endsTurnOnCompletion && '__endProactiveTurn' in result && result.__endProactiveTurn === true))
      if (endsTurn) {
        endedWithDecision = true
        void sessionRef?.abort().catch(() => {})
      }
      return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result }
    },
  }))

  homeSignal?.throwIfAborted()
  const { session } = await createAgentSession({
    cwd,
    modelRuntime,
    model,
    thinkingLevel,
    settingsManager,
    resourceLoader,
    sessionManager,
    customTools,
    ...(request.disableAllTools
      ? { noTools: 'all' as const, tools: [] }
      : request.customToolsOnly
        ? { noTools: 'builtin' as const, tools: mountedTools.map(({ name }) => name) }
        : {
            // Pi reapplies these modifiers after restoring the recorded tool loadout.
            tools: ['+grep', '+find', '+ls', '+tool_search', ...customTools.map(({ name }) => `+${name}`),
              ...(unattended && !request.readOnlyGuard?.allowedWritePaths.length
                ? ['-edit', '-write'] : [])],
          }),
  })
  sessionRef = session
  // Pi may select a restored or fallback model while creating the session.
  const contextWindow = session.model?.contextWindow
  if (!isEphemeral && contextWindow !== undefined && Number.isSafeInteger(contextWindow)) {
    const reserveTokens = contextWindow - MAX_AUTO_COMPACTION_CONTEXT_TOKENS
    if (reserveTokens > DEFAULT_COMPACTION_SETTINGS.reserveTokens) {
      settingsManager.applyOverrides({ compaction: { reserveTokens } })
    }
  }
  const disposeSession = session.dispose.bind(session)
  const abortOnLockLoss = () => { void session.abort().catch(() => {}) }
  homeSignal?.addEventListener('abort', abortOnLockLoss, { once: true })
  let closing: Promise<void> | undefined
  const dispose = () => closing ??= (async () => {
    homeSignal?.removeEventListener('abort', abortOnLockLoss)
    try {
      homeSignal?.throwIfAborted()
      await session.abort()
    } finally {
      try {
        if (session.extensionRunner.hasHandlers('session_shutdown')) {
          await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
        }
      } finally { disposeSession() }
      await session.modelRuntime.settleCredentialWrites()
    }
  })()
  try {
    await session.bindExtensions({ mode: 'print', onError: ({ event }) => console.error('[PiExtension] Handler failed:', event) })
  } catch (error) {
    await dispose()
    throw error
  }
  return Object.assign(session, { dispose, endedWithDecision: () => endedWithDecision })
}
