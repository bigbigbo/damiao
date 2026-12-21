import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readlinkSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { CreateAgentSessionOptions, ExtensionFactory, ToolDefinition } from '@earendil-works/pi-coding-agent'
import {
  ClientRequestId, EventSeq, maxOrchestrationChars, MessageId, NonBlank,
  type JsonValue, type Message, type ThreadId,
} from '@damiao/contracts'
import {
  agentPatrolSystemPrompt, brainPersonaPrompt, brainSystemPrompt, brainUserPrompt, conversationHistoryPrompt,
  deliveredMessagePrompt, memoryMetabolismSystemPrompt, orchestrationDraftSystemPrompt, orchestrationDraftUserPrompt,
  parkedHerdrContextPrompt, proactiveTurnInstructions, scheduledQueryPrompt, scheduleTimeContextPrompt, sideChatRule, sideChatSeedPrompt,
  situationContextPrompt, standingContextPrompt,
} from '@damiao/prompts'
import { Cause, Deferred, Effect, Latch, Layer, Option, PubSub, Schema, Scope, Semaphore, Stream } from 'effect'
import { createAssetGuardExtension, destructiveTargets, resolveToolPath, type AssetGuardSnapshot } from '../assets/guard.js'
import { AssetsService } from '../assets/service.js'
import { assetTools } from '../assets/tool.js'
import { HerdrGateway } from '../../platform/herdr-gateway.js'
import { herdrSettingsPath } from '../../platform/herdr-settings.js'
import { DaemonConfig } from '../../platform/config.js'
import { SqliteStore } from '../../platform/sqlite-store.js'
import { parseAgentPatrolOutput } from '../connectors/agent-patrol.js'
import { AmbientContextService } from '../connectors/domain.js'
import { normalizeMcpConnectorSourceId } from '../connectors/mcp-pool.js'
import { Conversation } from '../conversation/domain.js'
import { aiConversationSearch, searchConversationsTool } from '../conversation/ai-search.js'
import { MiniAppHost } from '../mini-app/domain.js'
import { proposeMiniAppTool } from '../mini-app/infra.js'
import { ProactiveService } from '../proactive/service.js'
import type { ProactiveAgentBridge, ProactiveAgentRequest } from '../proactive/agent.js'
import { syncPendingDeliveries, type SyncProactivePi } from '../proactive/delivery.js'
import { proactivePreferencesFile, readProactivePreferencesFile } from '../proactive/preference-file.js'
import { proactiveCheckpointTool, proactiveTools } from '../proactive/tools.js'
import { Schedules } from '../schedules/infra.js'
import { noScheduledReply } from '../schedules/query.js'
import { scheduleTool } from '../schedules/tool.js'
import { makeBackgroundBudget, readBackgroundTokenCap, startMemoryClock } from './background.js'
import { CapabilitySettings, defaultStateDirectory } from './capabilities.js'
import {
  BrainInference, BrainService, InferenceError, TOKEN_BUDGET_EXHAUSTED_MESSAGE,
  type ActiveBrainSessionControls, type BackgroundReadOnlyGuard, type BrainDelta, type BrainMiniAppGate,
  type BrainResult, type BrainTool, type HerdrPromptEnvironment, type InferenceRequest, type InferenceTokenUsage, type TurnContext,
} from './domain.js'
import { focusFilePath } from './focus-store.js'
import { HerdrOrchestrationService } from './herdr-dispatch.js'
import { HerdrCoordinator, herdrReplyTool } from './herdr-coordinator.js'
import { HerdrObserver } from './herdr-observer.js'
import { awaitingHerdrReplies } from './herdr-session.js'
import { standingMarkdownLimits } from './memory-files.js'
import { runMemoryMetabolism } from './memory-metabolism.js'
import { CodingCliProbe } from '../connectors/cli-probes.js'
import { OrchestrationPreferences, probeHerdrEnvironment } from './orchestration-prefs.js'
import { BrainModelConfigStore } from './model-config.js'
import { catastrophicBashReason, herdrLifecycleBashReason, validateReadOnlyRecheckCommand } from './command-guards.js'
import { defaultSoul, readSoul } from './soul.js'

export { sideChatSystemPrompt, systemPrompt } from '@damiao/prompts'

const SideChatToolInput = Schema.Struct({
  title: NonBlank.check(Schema.isMaxLength(80)),
  contextSummary: NonBlank.check(Schema.isMaxLength(6000)),
  openingMessage: Schema.optionalKey(Schema.String.annotate({
    description: 'Write 2 to 4 warm, natural sentences in the user’s language as your first message in the side chat. Name the topic, briefly connect it to the main conversation, and suggest what the user can send here to continue.',
  })),
})

export function buildUserPrompt(context: TurnContext): string {
  return brainUserPrompt.render({ content: context.message.content, quotedMessage: context.quotedMessage })
}

export const DEFAULT_TAIL_CHAR_BUDGET = 70_000
const MAX_AUTO_COMPACTION_CONTEXT_TOKENS = 200_000

/** The newest messages that fit the character budget; at least the latest one is always kept. */
export function tailWithinBudget(messages: readonly Message[], tailCharBudget = DEFAULT_TAIL_CHAR_BUDGET): readonly Message[] {
  const budget = Math.max(1, Math.floor(tailCharBudget))
  let used = 0
  let start = messages.length
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const length = messages[index]!.content.length
    if (start < messages.length && used + length > budget) break
    used += length
    start = index
  }
  return messages.slice(start)
}

export function summarizeHerdrFocusLabel(goal: string): string {
  const collapsed = goal.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= 72) return collapsed
  const clause = collapsed.split(/[。！？；;\n]/)[0]?.trim() ?? collapsed
  if (clause.length >= 12 && clause.length <= 72) return clause
  const commaParts = clause.split(/[，,]/)
  let acc = ''
  for (const part of commaParts) {
    const candidate = acc ? `${acc}，${part.trim()}` : part.trim()
    if (candidate.length > 72) break
    acc = candidate
  }
  if (acc.length >= 16) return acc
  return `${collapsed.slice(0, 71).trimEnd()}…`
}

function herdrReady(environment?: HerdrPromptEnvironment) {
  return environment?.skillEnabled === true && environment.state === 'ready'
}

export function buildSystemPrompt(scope: 'main' | 'side_chat', environment?: HerdrPromptEnvironment): string {
  if (!environment) return brainSystemPrompt.render({ scope })
  const { state, skillEnabled, binaryPath, orchestration } = environment
  return brainSystemPrompt.render({ scope, environment: { state, skillEnabled, binaryPath, orchestration } })
}

const UUID_SHAPE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function toValidPiSessionId(threadId: string | null): string {
  if (threadId === null) return '00000000-0000-4000-8000-000000000001'
  if (UUID_SHAPE_RE.test(threadId)) return threadId.toLowerCase()
  const hex = createHash('sha256').update(threadId).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function createCatastrophicBashGuardExtension(): ExtensionFactory {
  return (api) => {
    api.on('tool_call', async (event) => {
      if (event.toolName !== 'bash') return undefined
      const command = (event.input as { command?: unknown })?.command
      const reason = typeof command === 'string' ? catastrophicBashReason(command) : undefined
      return reason ? { block: true, reason: `${reason}. Ask the user explicitly first.` } : undefined
    })
  }
}

function resolveGuardedPath(raw: string, cwd: string): string | null {
  let current = resolveToolPath(raw, cwd)
  for (let depth = 0; current && depth < 8; depth++) {
    try {
      if (!lstatSync(current).isSymbolicLink()) return current
      const target = readlinkSync(current)
      current = resolveToolPath(isAbsolute(target) ? target : resolve(dirname(current), target), cwd)
    } catch {
      return current
    }
  }
  return current
}

export function createHerdrLifecycleGuardExtension(stateDir: string, cwd: string): ExtensionFactory {
  const reasonForWrite = 'Herdr 设置仅允许用户修改，禁止助手直接写入或修改。'
  const protectedPaths = [herdrSettingsPath(stateDir)]
  return (api) => {
    api.on('tool_call', async (event) => {
      if (event.toolName !== 'write' && event.toolName !== 'edit' && event.toolName !== 'bash') return undefined
      const targets = new Set(protectedPaths.map((path) => resolveGuardedPath(path, cwd)).filter(Boolean))
      const input = (event.input ?? {}) as { path?: unknown; command?: unknown }
      if (event.toolName === 'write' || event.toolName === 'edit') {
        const candidate = typeof input.path === 'string' ? resolveGuardedPath(input.path, cwd) : null
        return targets.has(candidate) ? { block: true, reason: reasonForWrite } : undefined
      }
      const command = typeof input.command === 'string' ? input.command : ''
      const reason = herdrLifecycleBashReason(command)
      if (reason) return { block: true, reason }
      if (destructiveTargets(command, cwd).some((target) => targets.has(resolveGuardedPath(target, cwd)))) {
        return { block: true, reason: reasonForWrite }
      }
      return undefined
    })
  }
}

/** FOCUS.md is a read-only projection of SQLite state. */
export function createFocusProjectionGuardExtension(stateDir: string, cwd: string): ExtensionFactory {
  const reason = 'memory/FOCUS.md 是只读投影。用 todo 更新待办，用 focus 更新正在办，长期目标写 memory/GOALS.md。'
  return (api) => {
    api.on('tool_call', async (event) => {
      if (event.toolName !== 'write' && event.toolName !== 'edit' && event.toolName !== 'bash') return undefined
      const focus = resolveToolPath(focusFilePath(stateDir), cwd)
      const input = (event.input ?? {}) as { path?: unknown; command?: unknown }
      const targets = event.toolName === 'bash'
        ? destructiveTargets(typeof input.command === 'string' ? input.command : '', cwd)
        : [typeof input.path === 'string' ? resolveToolPath(input.path, cwd) : null]
      return focus && targets.includes(focus) ? { block: true, reason } : undefined
    })
  }
}

type Payload = Record<string, unknown>
interface CapModel { readonly api: string; readonly compat?: unknown }
type CapField = readonly [record: Payload, key: string]

const isPayload = (value: unknown): value is Payload => typeof value === 'object' && value !== null && !Array.isArray(value)
const nested = (payload: Payload, key: string): Payload => {
  if (!isPayload(payload[key])) payload[key] = {}
  return payload[key] as Payload
}
const compatOf = (model: CapModel) => (isPayload(model.compat) ? model.compat : {})
/** A Responses provider that does not accept `max_output_tokens` cannot be capped; Pi then omits the field. */
const responsesCap = (payload: Payload, model: CapModel): CapField | null =>
  typeof payload.max_output_tokens === 'number' || compatOf(model).supportsMaxOutputTokens !== false ? [payload, 'max_output_tokens'] : null

/**
 * Where each provider family takes a reply cap that the provider itself enforces, per the Pi 1.6 serializers. A family
 * missing here (a proxy such as `pi-messages`, or an API Pi does not know) cannot be capped before dispatch.
 */
const OUTPUT_CAP_FIELDS: Readonly<Record<string, (payload: Payload, model: CapModel) => CapField | null>> = {
  'anthropic-messages': (payload) => [payload, 'max_tokens'],
  'openai-completions': (payload, model) => [payload, typeof payload.max_tokens === 'number' ? 'max_tokens'
    : typeof payload.max_completion_tokens === 'number' ? 'max_completion_tokens'
      : compatOf(model).maxTokensField === 'max_tokens' ? 'max_tokens' : 'max_completion_tokens'],
  'openai-responses': responsesCap,
  'azure-openai-responses': responsesCap,
  'openai-codex-responses': responsesCap,
  'google-generative-ai': (payload) => [nested(payload, 'config'), 'maxOutputTokens'],
  'google-vertex': (payload) => [nested(payload, 'config'), 'maxOutputTokens'],
  'bedrock-converse-stream': (payload) => [nested(payload, 'inferenceConfig'), 'maxTokens'],
  'mistral-conversations': (payload) => [payload, 'maxTokens'],
}

/** Whether a request to this model can carry a reply cap the provider enforces; checked before anything is sent. */
export function outputCapEnforceable(model: CapModel | undefined): boolean {
  const field = model ? OUTPUT_CAP_FIELDS[model.api] : undefined
  return field !== undefined && field({}, model!) !== null
}

/**
 * Sets the provider's reply cap on every request: lowered when the payload carries a larger one, added when it carries
 * none. A request it cannot cap (a model outside the allowlist) is aborted before it is sent.
 */
export function createOutputCapExtension(maxTokens: number): ExtensionFactory {
  return (api) => {
    api.on('before_provider_request', (event, ctx) => {
      const payload = event.payload
      const field = isPayload(payload) && ctx.model ? OUTPUT_CAP_FIELDS[ctx.model.api]?.(payload, ctx.model) ?? null : null
      if (!field) {
        ctx.abort()
        return undefined
      }
      const [record, key] = field
      const current = record[key]
      record[key] = typeof current === 'number' && current > 0 ? Math.min(current, maxTokens) : maxTokens
      return payload
    })
  }
}

const nativeReadTools = new Set(['read', 'grep', 'find', 'ls'])
const escalationReason = '续跑只允许核实。需要写入、发送或用户决定时，请调用 loop_continuation_settle 交卷为 escalate。'

function createBackgroundReadOnlyExtension(guard: BackgroundReadOnlyGuard, cwd: string, mountedTools: readonly BrainTool[]): ExtensionFactory {
  const allowedResolved = new Set(guard.allowedWritePaths.map((p) => resolve(cwd, p)))
  const mountedNames = new Set(mountedTools.map(({ name }) => name))
  const allowFullTools = !guard.unattended && guard.allowFullTools
  const blockedReason = guard.unattended ? escalationReason : '此后台回合仅允许只读检查。'
  return (api) => {
    api.on('tool_call', async (event) => {
      if (nativeReadTools.has(event.toolName)) {
        guard.onReadOnlyInspection?.()
        return undefined
      }
      if (event.toolName === 'edit' || event.toolName === 'write') {
        if (allowFullTools) return undefined
        const rawPath = (event.input as { path?: unknown })?.path
        const resolved = typeof rawPath === 'string' ? resolve(cwd, rawPath) : ''
        return allowedResolved.has(resolved) ? undefined : { block: true, reason: blockedReason }
      }
      if (event.toolName === 'bash') {
        const rawCmd = (event.input as { command?: unknown })?.command
        const cmd = typeof rawCmd === 'string' ? rawCmd : ''
        try {
          validateReadOnlyRecheckCommand(cmd)
          guard.onReadOnlyInspection?.()
        } catch (error) {
          if (!allowFullTools) {
            return { block: true, reason: `${blockedReason} ${error instanceof Error ? error.message : String(error)}` }
          }
        }
        return undefined
      }
      return guard.unattended && event.toolName !== 'tool_search' && !mountedNames.has(event.toolName)
        ? { block: true, reason: escalationReason }
        : undefined
    })
  }
}

function extractSessionTokenUsage(messages: readonly unknown[]): InferenceTokenUsage {
  let input = 0
  let output = 0
  let cacheRead = 0
  let cacheWrite = 0
  let total = 0
  let effectiveTenths = 0
  let costUsd = 0
  const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0

  for (const raw of messages) {
    if (typeof raw !== 'object' || raw === null) continue
    const msg = raw as { role?: unknown; usage?: Record<string, unknown> }
    if (msg.role !== 'assistant' || !msg.usage || typeof msg.usage !== 'object') continue
    const u = msg.usage
    const i = count(u.input)
    const o = count(u.output)
    const cr = count(u.cacheRead)
    const cw = count(u.cacheWrite)
    const rawTotal = count(u.totalTokens) || i + o + cr + cw
    input += i
    output += o
    cacheRead += cr
    cacheWrite += cw
    total += rawTotal
    if (typeof u.cost === 'object' && u.cost !== null) costUsd += count((u.cost as { total?: unknown }).total)
    // Pi normalizes input separately from both cache buckets. Keep total-only responses in mixed sessions.
    effectiveTenths += cr > 0 ? Math.min(rawTotal * 10, (i + o + cw) * 10 + cr) : rawTotal * 10
  }

  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    total,
    effective: Math.min(total, Math.ceil(effectiveTenths / 10)),
    ...(costUsd > 0 ? { costMicroUsd: Math.round(costUsd * 1_000_000) } : {}),
  }
}

/**
 * Sums the usage of every assistant response of one run as it ends, failed responses included: Pi drops a
 * failed attempt from `session.messages` before retrying it. With a `tokenBudget`, the session is aborted at the
 * end of a tool turn once effective usage reaches it, so the follow-up request for those tool results is never sent.
 */
export function watchSessionUsage(
  session: { subscribe(listener: (event: { readonly type: string }) => void): () => void; abort(): Promise<void> },
  tokenBudget?: number,
  onUsage?: (usage: InferenceTokenUsage) => void,
  costBudgetMicroUsd?: number,
): { readonly usage: () => InferenceTokenUsage; readonly exhausted: () => boolean; readonly dispose: () => void } {
  const responses: unknown[] = []
  let exhausted = false
  const dispose = session.subscribe((event) => {
    if (event.type === 'message_end') {
      const message = (event as { readonly message?: { readonly role?: unknown } }).message
      if (message?.role === 'assistant') {
        responses.push(message)
        onUsage?.(extractSessionTokenUsage(responses))
      }
    }
    if (event.type !== 'turn_end' || exhausted || tokenBudget === undefined && costBudgetMicroUsd === undefined) return
    if (!((event as { readonly toolResults?: readonly unknown[] }).toolResults?.length)) return
    const usage = extractSessionTokenUsage(responses)
    if (usage.effective >= (tokenBudget ?? Infinity) || (usage.costMicroUsd ?? 0) >= (costBudgetMicroUsd ?? Infinity)) {
      exhausted = true
      void session.abort().catch(() => {})
    }
  })
  return { usage: () => extractSessionTokenUsage(responses), exhausted: () => exhausted, dispose }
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
  readonly source?: 'schedule' | 'proactive' | 'herdr-question' | 'herdr-delivery'
}): Promise<boolean> {
  const { SessionManager } = await import('@earendil-works/pi-coding-agent')
  const sessionsDir = join(input.stateDir, 'sessions')
  const sessionId = toValidPiSessionId(input.threadId)
  const existingPath = SessionManager.findById(input.cwd, sessionId, sessionsDir)
  if (!existingPath) {
    // When no Pi session file exists yet, first foreground turn will seed full SQLite history including this message.
    return false
  }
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
  }: Pick<CreateAgentSessionOptions, 'modelRuntime' | 'model'> & {
    configStore?: BrainModelConfigStore
    tailCharBudget?: number
    stateDir?: string
  } = {},
) {
  const {
    createAgentSession,
    createMcpExtension,
    createToolSearchExtension,
    DEFAULT_COMPACTION_SETTINGS,
    DefaultResourceLoader,
    getAgentDir,
    ModelRuntime,
    SessionManager,
    SettingsManager,
  } = await import('@earendil-works/pi-coding-agent')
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
    await mkdir(sessionsDir, { recursive: true, mode: 0o700 })
    const sessionId = toValidPiSessionId(context.message.threadId)
    const existingPath = SessionManager.findById(cwd, sessionId, sessionsDir)
    sessionManager = existingPath
      ? SessionManager.open(existingPath, sessionsDir, cwd)
      : SessionManager.create(cwd, sessionsDir, { id: sessionId })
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
    modelRuntime ??= await ModelRuntime.create()
    const overrideModel = modelRuntime.getModel(request.modelOverride.provider, request.modelOverride.modelId)
    if (overrideModel) {
      model = overrideModel
    } else throw new Error(`Requested Pi model override ${request.modelOverride.provider}/${request.modelOverride.modelId} was not found`)
  }
  if (!model && effective?.provider && effective?.modelId) {
    modelRuntime ??= await ModelRuntime.create()
    const resolvedModel = modelRuntime.getModel(effective.provider, effective.modelId)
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
    cacheWarming: 'off',
    compaction: { enabled: !isEphemeral },
    // An automatic retry would be one more request past the budget check.
    retry: { enabled: !request.scheduledQuery && !request.coordinationPrompt && !request.disableAllTools && request.tokenBudget === undefined },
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
    agentDir: getAgentDir(),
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
  let closing: Promise<void> | undefined
  const dispose = () => closing ??= (async () => {
    try {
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

/**
 * `Effect.tryPromise` for a model run. When `awaitAbort` is set (sessions that abort on `signal`), an
 * interrupted run is awaited until it settles, so the usage it reports on the way out is booked first.
 */
export function settleOnInterrupt<A>(awaitAbort: boolean, run: (signal: AbortSignal) => Promise<A>): Effect.Effect<A, InferenceError> {
  return Effect.callback<A, InferenceError>((resume, signal) => {
    const settled = run(signal).then(
      (value) => resume(Effect.succeed(value)),
      (error) => resume(Effect.fail(inferenceError(error))),
    )
    if (awaitAbort) return Effect.promise(() => settled)
  })
}

function inferenceError(cause?: unknown) {
  const detail = cause instanceof InferenceError
    ? cause.message
    : cause instanceof Error
      ? cause.message
      : ''
  if (detail) console.error('[PiInference]', detail)
  return new InferenceError({
    message: detail || 'Inference failed. Check the configured Pi model and credentials.',
  })
}

const USER_ABORTED_MESSAGE = 'INFERENCE_ABORTED_BY_USER'
const FOREGROUND_SOFT_TOOL_BUDGET = 10

function isCompactionNoop(message: string): boolean {
  return message === 'Nothing to compact (session too small)' || message === 'Already compacted'
}

function shortToolPath(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return ''
  const cleaned = raw.trim().replace(/\/+$/, '')
  const segments = cleaned.split('/').filter(Boolean)
  if (segments.length <= 2) return cleaned
  return segments.slice(-2).join('/')
}

function compactOneLine(raw: unknown, maxLen = 64): string {
  if (typeof raw !== 'string') return ''
  const single = raw.replace(/\s+/g, ' ').trim()
  if (single.length <= maxLen) return single
  return `${single.slice(0, maxLen - 1)}…`
}

export function describePiToolStep(toolName: string, args: unknown): string {
  const rec = (typeof args === 'object' && args !== null && !Array.isArray(args))
    ? (args as Record<string, unknown>)
    : {}
  switch (toolName) {
    case 'read': {
      const target = shortToolPath(rec.path)
      return target ? `读取 ${target}` : '读取文件'
    }
    case 'edit': {
      const target = shortToolPath(rec.path)
      return target ? `编辑 ${target}` : '编辑文件'
    }
    case 'write': {
      const target = shortToolPath(rec.path)
      return target ? `写入 ${target}` : '写入文件'
    }
    case 'grep': {
      const pattern = compactOneLine(rec.pattern, 32)
      const target = shortToolPath(rec.path)
      if (pattern && target) return `搜索 "${pattern}" (${target})`
      if (pattern) return `搜索 "${pattern}"`
      return '检索代码'
    }
    case 'find': {
      const target = shortToolPath(rec.path)
      const pattern = compactOneLine(rec.pattern, 24)
      if (pattern && target) return `查找 ${pattern} (${target})`
      return target ? `查找文件 ${target}` : '查找文件'
    }
    case 'ls': {
      const target = shortToolPath(rec.path)
      return target ? `浏览目录 ${target}` : '浏览目录'
    }
    case 'bash': {
      const cmd = compactOneLine(rec.command, 60)
      return cmd ? `执行: ${cmd}` : '执行终端命令'
    }
    case 'asset_path': {
      const title = compactOneLine(rec.title, 32)
      const zone = rec.zone === 'scratch' ? '中间物' : '产出'
      return title ? `规划${zone}落点: ${title}` : `规划${zone}落点`
    }
    case 'asset': {
      const action = typeof rec.action === 'string' ? rec.action : ''
      if (action === 'promote') return '收进资料库'
      if (action === 'archive') return '归档产出'
      if (action === 'restore') return '恢复产出'
      const q = compactOneLine(rec.q, 32)
      return q ? `检索资料库: ${q}` : '检索资料库'
    }
    case 'herdr_dispatch':
      return '派发 Herdr 任务'
    case 'herdr_reply':
      return rec.continue === true ? '继续 Herdr 协调' : '将用户答复送回 Herdr 工位'
    case 'herdr_status':
      return '查看 Herdr 工位进展'
    case 'herdr_cleanup':
      return rec.mode === 'stop' ? '停止 Herdr 协调' : '检查并清理 Herdr 工作区'
    case 'tool_search': {
      const q = compactOneLine(rec.query, 36)
      return q ? `查找扩展工具: ${q}` : '查找扩展工具'
    }
    case 'connector_github_list_prs': {
      const repo = compactOneLine(rec.repo, 40)
      return repo ? `查询 GitHub PR: ${repo}` : '查询 GitHub 开放 PR'
    }
    case 'connector_github_pr_details': {
      const repo = compactOneLine(rec.repo, 36)
      const num = typeof rec.number === 'number' ? `#${rec.number}` : ''
      return repo ? `查看 GitHub PR ${repo}${num}` : '查看 GitHub PR 详情'
    }
    case 'connector_jira_search_issues': {
      const jql = compactOneLine(rec.jql, 36)
      return jql ? `检索 Jira 工单: ${jql}` : '检索 Jira 工单'
    }
    case 'connector_slack_read_channel': {
      const ch = compactOneLine(rec.channel, 36)
      return ch ? `读取 Slack 频道: ${ch}` : '读取 Slack 频道消息'
    }
    default:
      if (/^(?:composio|mcp)_/.test(toolName)) return '调用连接器工具'
      return `调用 ${toolName}`
  }
}

export const PiInference = Layer.succeed(BrainInference, {
  prepareConversationSearch: (cwd, signal) => Effect.tryPromise({
    try: async () => {
      signal.throwIfAborted()
      const effective = await new BrainModelConfigStore(cwd).getEffectiveModel(cwd)
      if (!effective.provider || !effective.modelId) return undefined
      signal.throwIfAborted()
      const { ModelRuntime } = await import('@earendil-works/pi-coding-agent')
      signal.throwIfAborted()
      const runtime = await ModelRuntime.create({ signal })
      signal.throwIfAborted()
      // A virtual model may route each call to a different provider.
      const model = runtime.getPhysicalModel(effective.provider, effective.modelId)
      if (!model || !runtime.hasConfiguredAuth(model.provider)) return undefined

      return (instructions, prompt, signal) => Effect.tryPromise({
        try: async () => {
          signal.throwIfAborted()
          try {
            const result = await runtime.completeSimple(model, {
              systemPrompt: instructions,
              messages: [{ role: 'user', content: prompt, timestamp: Date.now() }],
            }, {
              signal, maxRetries: 0, disableContinuation: true,
              // Credential resolution may finish after cancellation, before the provider stream starts.
              transformHeaders: (headers) => { signal.throwIfAborted(); return headers },
            })
            if (result.stopReason === 'error' || result.stopReason === 'aborted') {
              throw new Error(result.errorMessage ?? 'Conversation search inference failed')
            }
            return result.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('')
          } finally {
            await runtime.settleCredentialWrites()
          }
        },
        catch: inferenceError,
      })
    },
    catch: inferenceError,
  }),
  infer: (request) => Effect.acquireUseRelease(
    Effect.serviceOption(DaemonConfig).pipe(Effect.flatMap((config) => Effect.tryPromise({
      try: () => openPiSession(request, {
        configStore: Option.isSome(config) ? new BrainModelConfigStore(config.value.directory) : undefined,
        stateDir: Option.isSome(config) ? config.value.directory : undefined,
      }),
      catch: inferenceError,
    }))),
    (session) => settleOnInterrupt(Boolean(request.scheduledQuery) || request.sessionMode === 'ephemeral', async (signal) => {
        let manualAbortRequested = false
        let completedToolCalls = 0
        let pacingNudgeSent = false
        let outputBytes = 0
        let outputCapped = false
        let hasStreamedText = false
        let lastAssistant: Extract<(typeof session.messages)[number], { role: 'assistant' }> | undefined
        let text = ''
        const toolLabels = new Map<string, string>()
        const toolStepLabels = new Map(request.tools.map(({ name, stepLabel }) => [name, stepLabel]))

        const cleanupControls = request.onSessionReady?.({
          async steer(text: string) {
            const trimmed = text.trim()
            if (!trimmed || !session.isStreaming) return false
            await session.steer(trimmed)
            return true
          },
          async abort() {
            manualAbortRequested = true
            await session.abort()
          },
        })

        const unsubscribe = session.subscribe((event) => {
          if (event.type === 'message_end' && event.message.role === 'assistant') {
            lastAssistant = event.message
            text = event.message.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('').trim()
            return
          }
          if (event.type === 'agent_start' || event.type === 'turn_start') {
            request.onActivity?.({ phase: 'thinking' })
            return
          }
          if (event.type === 'message_update') {
            const msgEvt = event.assistantMessageEvent
            if (msgEvt.type === 'thinking_start') {
              request.onActivity?.({ phase: 'thinking' })
            } else if (msgEvt.type === 'thinking_delta') {
              request.onActivity?.({ phase: 'thinking', thinkingDelta: msgEvt.delta })
            } else if (msgEvt.type === 'text_delta') {
              request.onDelta(msgEvt.delta)
              if (msgEvt.delta.trim()) hasStreamedText = true
              outputBytes += Buffer.byteLength(msgEvt.delta)
              if (request.maxOutputTokens !== undefined && outputBytes > request.maxOutputTokens && !outputCapped) {
                outputCapped = true
                void session.abort().catch(() => {})
              }
            }
            return
          }
          if (event.type === 'tool_execution_start') {
            const label = toolStepLabels.get(event.toolName) ?? describePiToolStep(event.toolName, event.args)
            toolLabels.set(event.toolCallId, label)
            request.onActivity?.({
              phase: 'tool',
              step: { id: event.toolCallId, kind: 'tool', toolName: event.toolName, label, status: 'running' },
            })
            return
          }
          if (event.type === 'tool_execution_end') {
            completedToolCalls += 1
            const label = toolLabels.get(event.toolCallId) ?? toolStepLabels.get(event.toolName) ?? describePiToolStep(event.toolName, undefined)
            request.onActivity?.({
              phase: 'thinking',
              step: {
                id: event.toolCallId,
                kind: 'tool',
                toolName: event.toolName,
                label,
                status: event.isError ? 'error' : 'done',
                ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
              },
            })
            if (request.sessionMode !== 'ephemeral' && !pacingNudgeSent && completedToolCalls >= FOREGROUND_SOFT_TOOL_BUDGET) {
              pacingNudgeSent = true
              void session.sendCustomMessage(
                {
                  customType: 'pacing-nudge',
                  content:
                    `[节奏提示] 当前回合已连续执行 ${completedToolCalls} 次工具调用。若已摸清关键上下文，请立即先向用户简明汇报结论；如还有工作，简述目前进展并继续处理。`,
                  display: false,
                },
                { deliverAs: 'steer' },
              ).catch(() => {})
            }
            return
          }
          if (event.type === 'compaction_start') {
            request.onActivity?.({
              phase: 'compacting',
              step: { id: 'compaction', kind: 'compaction', label: '正在压缩长对话上下文...', status: 'running' },
            })
            return
          }
          if (event.type === 'compaction_end') {
            const noOp = event.reason === 'manual' && isCompactionNoop(event.errorMessage?.replace(/^Compaction failed: /, '') ?? '')
            const failed = Boolean(event.errorMessage) && !noOp
            request.onActivity?.({
              phase: 'thinking',
              step: {
                id: 'compaction',
                kind: 'compaction',
                label: noOp ? '已跳过上下文压缩' : failed ? '上下文压缩失败' : '上下文压缩完成',
                status: failed ? 'error' : 'done',
              },
            })
          }
        })

        const abortEphemeral = () => { void session.abort().catch(() => {}) }
        const interruptibleSession = request.scheduledQuery || request.sessionMode === 'ephemeral'
        if (interruptibleSession) signal.addEventListener('abort', abortEphemeral, { once: true })
        const usageWatch = watchSessionUsage(session, request.tokenBudget, request.onUsage, request.costBudgetMicroUsd)
        const { sessionManager, model } = session
        let preTurnLeafId: string | null | undefined
        try {
          if (interruptibleSession) signal.throwIfAborted()
          if ((request.tokenBudget ?? Infinity) <= 0 || (request.costBudgetMicroUsd ?? Infinity) <= 0) {
            throw new InferenceError({ message: TOKEN_BUDGET_EXHAUSTED_MESSAGE })
          }
          if (request.maxOutputTokens !== undefined && !outputCapEnforceable(session.model)) {
            throw new InferenceError({ message: `Model API ${session.model?.api ?? 'unknown'} cannot cap the reply; the request was not sent.` })
          }
          request.onActivity?.({ phase: 'thinking' })
          const prompt = request.coordinationPrompt?.prompt ?? buildUserPrompt(request.context)
          const compaction = session.settingsManager.getCompactionSettings(model)
          if (compaction.enabled) {
            const { shouldCompact } = await import('@earendil-works/pi-coding-agent')
            signal.throwIfAborted()
            if (manualAbortRequested) throw new InferenceError({ message: USER_ABORTED_MESSAGE })
            const usage = session.getContextUsage()
            // Compact before the checkpoint so the summary survives a failed reply.
            if (usage && usage.tokens !== null && shouldCompact(usage.tokens, usage.contextWindow, compaction)) {
              await session.compact().catch((error) => {
                if (!manualAbortRequested && !(error instanceof Error && isCompactionNoop(error.message))) throw error
              })
            }
          }
          signal.throwIfAborted()
          if (manualAbortRequested) throw new InferenceError({ message: USER_ABORTED_MESSAGE })
          if (sessionManager.isPersisted()) preTurnLeafId = sessionManager.getLeafId()
          await session.prompt(prompt, { expandPromptTemplates: false })
          // A committed decision settles the caller's turn independently of the assistant text.
          if (signal.aborted || session.endedWithDecision()) return text
          if (usageWatch.exhausted() || outputCapped) {
            throw new InferenceError({ message: TOKEN_BUDGET_EXHAUSTED_MESSAGE })
          }
          if (manualAbortRequested || lastAssistant?.stopReason === 'aborted') {
            throw new InferenceError({ message: USER_ABORTED_MESSAGE })
          }
          if (lastAssistant?.stopReason === 'error') {
            throw new InferenceError({
              message: lastAssistant.errorMessage ? `Model error: ${lastAssistant.errorMessage}` : 'Model inference failed.',
            })
          }
          if (!text) throw new InferenceError({ message: 'Inference returned an empty response.' })
          return text
        } catch (error) {
          const keptPartialReply = manualAbortRequested && hasStreamedText && !outputCapped && !usageWatch.exhausted()
          const keepBranch = signal.aborted || session.endedWithDecision() || keptPartialReply || request.hasCommittedToolOutcome?.()
          if (!keepBranch && preTurnLeafId !== undefined && sessionManager.getLeafId() !== preTurnLeafId) {
            if (preTurnLeafId === null) sessionManager.resetLeaf()
            else sessionManager.branch(preTurnLeafId)
            // Pi restores the last JSONL entry on reopen; a custom entry pins the branch without entering model context.
            sessionManager.appendCustomEntry('damiao-turn-rollback')
          }
          throw error
        } finally {
          if (interruptibleSession) signal.removeEventListener('abort', abortEphemeral)
          request.onUsage?.(usageWatch.usage())
          usageWatch.dispose()
          cleanupControls?.()
          unsubscribe()
        }
      }),
    (session) => Effect.promise(async () => { await session.dispose() }),
  ),
})

function syntheticBackgroundMessage(prompt: string, threadId: ThreadId | null = null): Message {
  return {
    id: MessageId.make(`background-${randomUUID().slice(0, 8)}`),
    seq: EventSeq.make(0),
    threadId,
    role: 'user',
    content: prompt,
    refs: [],
    version: 1,
    createdAt: new Date().toISOString(),
  }
}

export async function loadStandingMarkdownFromDir(
  directory: string,
  options?: {
    readonly scope?: 'main' | 'side_chat'
    readonly proactiveIndex?: string | null
  },
): Promise<string> {
  const isSideChat = options?.scope === 'side_chat'
  const proactiveIndex = isSideChat ? null : options?.proactiveIndex ?? null
  const read = (relativePath: string) => readFile(join(directory, relativePath), 'utf8').catch(() => null)
  const [agentsMd, userMd, memoryMd, goalsMd, focusMd, orchestrationMd, preferencesMd, peopleIndex] = await Promise.all([
    read('AGENTS.md'),
    read('memory/USER.md'),
    read('memory/MEMORY.md'),
    isSideChat ? null : read('memory/GOALS.md'),
    isSideChat ? null : read('memory/FOCUS.md'),
    isSideChat ? null : read('memory/ORCHESTRATION.md'),
    isSideChat ? null : readProactivePreferencesFile(directory).catch(() => null),
    isSideChat ? null : read('memory/people/INDEX.md'),
  ])
  const sections: { label: string; text: string; truncated?: boolean }[] = []
  const warnings: { file: string; size: number; limit: number; bytes: boolean }[] = []
  const append = (file: keyof typeof standingMarkdownLimits, raw: string | null | undefined, label = file as string) => {
    const text = raw?.trim()
    if (!text) return
    const limit = standingMarkdownLimits[file]
    const bytes = file === proactivePreferencesFile ? Buffer.from(text) : undefined
    const size = bytes?.length ?? text.length
    if (!isSideChat && size > limit * 0.8) {
      warnings.push({ file, size, limit, bytes: Boolean(bytes) })
    }
    const bounded = bytes ? new TextDecoder().decode(bytes.subarray(0, limit), { stream: true }) : text.slice(0, limit)
    sections.push({ label, text: bounded, truncated: isSideChat && text.length > limit })
  }
  append('AGENTS.md', agentsMd)
  append('USER.md', userMd)
  append('MEMORY.md', memoryMd)
  if (!isSideChat) {
    append('FOCUS.md', focusMd, 'FOCUS.md (只读投影)')
    append('ORCHESTRATION.md', orchestrationMd)
    append(proactivePreferencesFile, preferencesMd)
    append('people/INDEX.md', peopleIndex)
    const hasGoals = Boolean(goalsMd?.replace(/^#.*$/gmu, '').replace(/^（.*）$/gmu, '').trim())
    if (goalsMd && hasGoals) sections.push({ label: 'GOALS.md (长期目标)', text: goalsMd.trim().slice(0, standingMarkdownLimits['FOCUS.md']) })
  }
  return standingContextPrompt.render({ directory, sections, proactiveIndex, warnings })
}

export function brainLayer(options?: { herdrPollIntervalMs?: number; memoryIntervalMs?: number; now?: () => Date }) {
  return Layer.effect(BrainService, Effect.gen(function* () {
    const conversation = yield* Conversation
    const engine = yield* BrainInference
    const herdr = yield* HerdrGateway
    const workerOrchestration = yield* HerdrOrchestrationService
    const codingClis = yield* CodingCliProbe
    const store = yield* SqliteStore
    const miniAppHost = Option.getOrUndefined(yield* Effect.serviceOption(MiniAppHost))
    const proactive = Option.getOrUndefined(yield* Effect.serviceOption(ProactiveService))
    const schedules = Option.getOrUndefined(yield* Effect.serviceOption(Schedules))
    const assets = Option.getOrUndefined(yield* Effect.serviceOption(AssetsService))
    /** Guard and tools ship together: a turn that is told to call `asset_path` always has it. */
    const assetGuard = (): { assetGuard: AssetGuardSnapshot } | undefined =>
      assets ? { assetGuard: { protectedPaths: () => assets.protectedPaths() } } : undefined
    const ambientContext = Option.getOrUndefined(yield* Effect.serviceOption(AmbientContextService))
    const config = yield* DaemonConfig
    const { directory } = config
    const capabilities = new CapabilitySettings(directory, config.home, config.piAgentDir)
    const orchestration = new OrchestrationPreferences(directory)
    const probeHerdrForTurn = Effect.tryPromise(() => probeHerdrEnvironment(herdr, capabilities)).pipe(
      Effect.orElseSucceed(() => ({ state: 'absent' as const, skillEnabled: false, binaryPath: null })),
    )
    const scope = yield* Scope.Scope
    const deltas = yield* Effect.acquireRelease(PubSub.sliding<BrainDelta>(256), PubSub.shutdown)
    const foreground = yield* Semaphore.make(1)
    const background = yield* Semaphore.make(1)
    const provider = yield* Semaphore.make(1)
    const listEnabledConnectorTools = ambientContext
      ? ambientContext.listEnabledBrainTools().pipe(Effect.orElseSucceed(() => [] as readonly BrainTool[]))
      : Effect.succeed([] as readonly BrainTool[])
    const now = options?.now ?? (() => new Date())
    const backgroundCap = yield* Effect.promise(() => readBackgroundTokenCap(directory).catch(() => 0))
    const withBackgroundBudget = yield* makeBackgroundBudget(store, () => backgroundCap, now)
    const inferWithinBudget = (request: InferenceRequest) => withBackgroundBudget((tokenBudget, report) =>
      engine.infer({ ...request, tokenBudget, onUsage: (usage) => report(usage.effective) }))
    schedules?.bind({
      async query(schedule, previousReport, signal, { manual } = { manual: false }) {
        let tokens = 0
        try {
          const soul = await readSoul(directory).catch(() => defaultSoul)
          const standingMd = await loadStandingMarkdownFromDir(directory, {
            scope: schedule.threadId === null ? 'main' : 'side_chat',
            proactiveIndex: schedule.threadId === null && proactive ? await Effect.runPromise(proactive.prompt(), { signal }) : null,
          })
          const instructions = scheduledQueryPrompt.render({
            reportMode: schedule.reportMode, assistantName: soul.name, sideChat: schedule.threadId !== null, standingMarkdown: standingMd,
          })
          const tools = [
            ...await Effect.runPromise(listEnabledConnectorTools, { signal }),
            ...(assets ? assetTools(assets, { threadId: schedule.threadId }, { readOnly: true }) : []),
          ]
          const text = await Effect.runPromise(engine.infer({
            cwd: directory, soul, instructions: '', sessionMode: 'ephemeral', scheduledQuery: { instructions },
            context: {
              message: syntheticBackgroundMessage(schedule.queryPrompt!, schedule.threadId), history: [],
              ...(schedule.reportMode === 'on_change' && previousReport !== null
                ? { quotedMessage: { role: 'assistant' as const, content: previousReport } } : {}),
            },
            tools, onDelta() {}, onUsage: (usage) => { tokens = usage.total }, ...assetGuard(),
          }).pipe(Effect.provideService(DaemonConfig, config)), { signal })
          const summary = text.trim()
          if (!summary || (!manual && schedule.reportMode === 'always' && summary === noScheduledReply)) throw new Error('任务未返回结果')
          return { ok: true, summary: summary === noScheduledReply ? null : summary, tokens }
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error), tokens }
        }
      },
      writeSession: (message, signal) => Effect.runPromise(provider.withPermit(Effect.uninterruptible(Effect.promise(() =>
        appendSpokenProactiveToPiSession({ stateDir: directory, cwd: directory, threadId: message.threadId,
          content: message.content, sentAt: message.createdAt, messageId: message.id, source: 'schedule' }).then(() => undefined),
      ))), { signal }),
    })
    ambientContext?.bindAgentPatrol(async ({ sensorId, prompt, connectorId, readOnlyToolNames, previousSummary, signal }) => {
      const soul = await readSoul(directory).catch(() => defaultSoul)
      const standingMd = await loadStandingMarkdownFromDir(directory, {
        scope: 'side_chat',
      })
      const instructions = agentPatrolSystemPrompt.render({ readOnlyToolNames, assistantName: soul.name, standingMarkdown: standingMd })
      const patrolTools = await Effect.runPromise(
        ambientContext
          .listReadOnlyPatrolTools(connectorId, readOnlyToolNames)
          .pipe(Effect.catch(() => Effect.succeed([] as readonly BrainTool[]))),
      )
      const trimmedPrevious =
        typeof previousSummary === 'string' && previousSummary.trim().length > 0
          ? previousSummary.trim()
          : null
      const text = await Effect.runPromise(
        inferWithinBudget({
          cwd: directory,
          soul,
          instructions: '',
          sessionMode: 'ephemeral',
          customToolsOnly: true,
          scheduledQuery: { instructions },
          readOnlyGuard: { allowFullTools: false, allowedWritePaths: [] },
          context: {
            message: syntheticBackgroundMessage(prompt, null),
            history: [],
            ...(trimmedPrevious !== null
              ? { quotedMessage: { role: 'assistant' as const, content: trimmedPrevious } }
              : {}),
          },
          tools: patrolTools,
          onDelta() {},
        }).pipe(
          Effect.provideService(DaemonConfig, config),
          Effect.catchIf((error) => error.message === TOKEN_BUDGET_EXHAUSTED_MESSAGE, () => Effect.succeed('NO_CHANGE')),
        ),
        { signal },
      )
      return parseAgentPatrolOutput(text, {
        sensorId,
        nowIso: new Date().toISOString(),
      })
    })
    const foregroundIdle = yield* Latch.make(true)
    const foregroundMessages = new Map<MessageId, number>()
    interface ActiveRun {
      readonly scopeKey: string
      readonly message: Message
      controls?: ActiveBrainSessionControls
      userAborted: boolean
      /** Text streamed so far in this turn only; a stopped turn keeps exactly what the user saw. */
      streamedText: string
      /** What the user added mid-turn by steering it; the turn's P.S. treats it as part of what was said. */
    }
    const activeScopeRuns = new Map<string, ActiveRun>()
    let pauseBackground: Deferred.Deferred<void> | undefined

    /** Runs a background turn only while no user turn is active; a new user turn interrupts and retries it later. */
    function runInBackground<A, E>(attempt: Effect.Effect<A, E>): Effect.Effect<A, E> {
      return background.withPermit(Effect.gen(function* () {
        while (true) {
          yield* foregroundIdle.await
          const result = yield* provider.withPermit(Effect.gen(function* () {
            if (foregroundMessages.size > 0) return Option.none<A>()
            const pause = yield* Deferred.make<void>()
            pauseBackground = pause
            return yield* Effect.raceFirst(
              attempt.pipe(Effect.map(Option.some)),
              Deferred.await(pause).pipe(Effect.as(Option.none<A>())),
            ).pipe(Effect.ensuring(Effect.sync(() => {
              if (pauseBackground === pause) pauseBackground = undefined
            })))
          }))
          if (Option.isSome(result)) return result.value
        }
      }))
    }

    const herdrEnabled = () => {
      try { return capabilities.herdrEnabled() } catch { return false }
    }
    const coordinator = new HerdrCoordinator({
      store, gateway: herdr, directory, enabled: herdrEnabled,
      preferences: () => orchestration.coordinationInstructions(),
      context: (session) => Effect.runPromise(conversation.coordinationContext(session.originMessageId)),
      runInBackground: (attempt, signal) => Effect.runPromise(runInBackground(Effect.tryPromise({
        try: attempt, catch: inferenceError,
      })), { signal }),
      infer: (request, signal) => Effect.runPromise(Effect.gen(function* () {
        const soul = yield* Effect.promise(() => readSoul(directory).catch(() => defaultSoul))
        const facts = proactive ? yield* proactive.prompt(true) : ''
        return yield* engine.infer({ ...request, soul, instructions: situationContextPrompt.render({ instructions: request.instructions, facts }) })
          .pipe(Effect.provideService(DaemonConfig, config))
      }), { signal }),
      syncMessage: (message) => Effect.runPromise(provider.withPermit(Effect.uninterruptible(Effect.promise(() =>
        appendSpokenProactiveToPiSession({
          stateDir: directory, cwd: directory, threadId: message.threadId, content: message.content,
          sentAt: message.createdAt, messageId: message.id,
          source: message.refs.some((ref) => ref && typeof ref === 'object' && 'kind' in ref && ref.kind === 'herdr_delivery')
            ? 'herdr-delivery' : 'herdr-question',
        }),
      )))),
      orchestration: workerOrchestration,
    })
    const observer = new HerdrObserver(store, herdr, herdrEnabled, () => coordinator.wake(), options?.herdrPollIntervalMs)
    yield* Effect.acquireRelease(Effect.succeed(coordinator), () => Effect.promise(() => coordinator.stop()))
    yield* Effect.acquireRelease(Effect.sync(() => observer.start()), () => Effect.promise(() => observer.stop()))

    if (backgroundCap > 0) yield* startMemoryClock(() => runInBackground(Effect.gen(function* () {
      let task: ReturnType<typeof runMemoryMetabolism> | undefined
      return yield* Effect.tryPromise({
        try: (signal) => {
          task = runMemoryMetabolism(directory, now(), (prompt) => Effect.runPromise(inferWithinBudget({
            cwd: directory,
            instructions: memoryMetabolismSystemPrompt.render({}),
            context: { message: syntheticBackgroundMessage(prompt), history: [] },
            tools: [], sessionMode: 'ephemeral', disableAllTools: true, thinkingOverride: 'off', onDelta() {},
          }).pipe(Effect.provideService(DaemonConfig, config), Effect.timeout('120 seconds')), { signal }), signal, false)
          return task
        },
        catch: inferenceError,
      }).pipe(Effect.ensuring(Effect.promise(async () => { await task?.catch(() => undefined) })))
    })).pipe(
      Effect.flatMap((result) => result.status === 'failed' ? Effect.logWarning('Memory consolidation failed', result.error) : Effect.void),
      Effect.catch((error) => Effect.logWarning('Memory consolidation failed', error)),
    ), options?.memoryIntervalMs)

    function assembleTurn(message: Message, {
      isAccepting, refs, sideChatRefs, miniAppGate, review,
    }: {
      isAccepting: () => boolean; refs: JsonValue[]; sideChatRefs: JsonValue[]
      miniAppGate?: BrainMiniAppGate; review?: ProactiveAgentRequest
    }) {
      return Effect.gen(function* () {
        const isMain = message.threadId === null
        const canActForUser = () => !review && isAccepting()
        const soul = yield* Effect.tryPromise({ try: () => readSoul(directory), catch: inferenceError })
        const proactiveIndex = isMain && proactive ? yield* proactive.prompt(false, Boolean(review)) : null
        const standingMd = yield* Effect.promise(() => loadStandingMarkdownFromDir(directory, {
          scope: isMain ? 'main' : 'side_chat', proactiveIndex,
        }))
        const probe = yield* probeHerdrForTurn
        const orchestrationMarkdown = !isMain && herdrReady(probe)
          ? yield* Effect.try(() => orchestration.promptContent()).pipe(Effect.orElseSucceed(() => ''))
          : undefined
        const herdrEnvironment = { ...probe, orchestration: orchestrationMarkdown }
        const tools: BrainTool[] = [searchConversationsTool(conversation.search)]
        const sessions = message.role === 'user' ? yield* store.read((db) => db.prepare<[Message['threadId']],
          { id: string; goal: string; paused: number; atTurnLimit: number }>(`
          SELECT id, goal, needs_attention AS paused, turn_count >= turn_limit AS atTurnLimit FROM herdr_sessions
          WHERE status = 'active' AND thread_id IS ? ORDER BY updated_at DESC LIMIT 12
        `).all(message.threadId)) : []
        const parkedWorkers = sessions.length ? yield* store.read((db) => awaitingHerdrReplies(db, message.threadId)) : []
        const mayStart = probe.skillEnabled && (herdrReady(herdrEnvironment) || herdr.supportsRuntime && probe.state !== 'incompatible')
        let focusTouchedInTurn = false
        if (message.role === 'user' && (mayStart || sessions.length)) {
          const wake = () => { observer.refresh(); coordinator.wake() }
          tools.push(...workerOrchestration.tools({
            originMessageId: message.id,
            threadId: message.threadId,
            onChange: wake,
            onDispatched: proactive && isMain
              ? async ({ sessionId, goal }) => {
                if (focusTouchedInTurn || !canActForUser()) return
                const label = summarizeHerdrFocusLabel(goal)
                if (!label) return
                await Effect.runPromise(proactive.setFocus({ label }, `herdr:${sessionId}`)).catch(() => undefined)
              }
              : undefined,
          }).filter(({ name }) => mayStart || name !== 'herdr_dispatch').map((tool) => !review || tool.readOnly ? tool : {
            ...tool,
            async execute() { throw new Error('更改编排状态需要用户指示。') },
          }))
          if (mayStart || probe.skillEnabled) tools.push(herdrReplyTool({
            store, gateway: herdr, directory, messageId: message.id, threadId: message.threadId, isAccepting: canActForUser, wake,
          }))
        }
        const parkedContext = !review && (sessions.some(({ paused }) => paused) || parkedWorkers.length)
          ? parkedHerdrContextPrompt.render({
            parkedWorkers, pausedSessions: sessions.filter(({ paused }) => paused),
          })
          : ''
        tools.push(...(yield* listEnabledConnectorTools))
        if (schedules) tools.push(scheduleTool(schedules, message, isAccepting, !review))
        if (assets) tools.push(...assetTools(assets, {
          threadId: message.threadId, messageId: review ? null : message.id,
        }, { canCurate: !review }))
        if (proactive && isMain && message.role === 'user') {
          tools.push(...proactiveTools(proactive, review ? `review:${review.runId}` : `message:${message.id}`, isAccepting, Boolean(review))
            .map((item) => item.name !== 'focus' ? item : {
              ...item,
              async execute(input: unknown, signal?: AbortSignal) {
                const result = await item.execute(input, signal)
                focusTouchedInTurn = true
                return result
              },
            }))
        }
        if (isMain) {
          tools.push({
            name: 'create_side_chat',
            description: sideChatRule,
            parameters: SideChatToolInput,
            async execute(input, signal) {
              signal?.throwIfAborted()
              if (review) throw new Error('创建旁聊需要用户明确指示。')
              if (!isAccepting()) throw inferenceError()
              if (sideChatRefs.length) return sideChatRefs[0]!
              const { title, contextSummary, openingMessage } = Schema.decodeUnknownSync(SideChatToolInput)(input)
              const thread = Effect.runSync(conversation.openSideChat({
                clientRequestId: ClientRequestId.make(`side-chat:${message.id}`),
                expectedVersion: 0,
                title: title.trim(),
                contextSummary: contextSummary.trim(),
                ...(openingMessage !== undefined ? { openingMessage } : {}),
              }))
              const ref = { kind: 'thread', threadId: thread.id, title: title.trim() }
              sideChatRefs.push(ref)
              refs.push(ref)
              return ref
            },
          })
        }
        if (miniAppHost && miniAppGate && /小应用|mini[- ]?app|看板|面板|space/i.test(message.content)) {
          tools.push(proposeMiniAppTool(miniAppHost, miniAppGate))
        }
        if (review) tools.push(proactiveCheckpointTool(review.checkpoint))

        const scheduleContext = schedules
          ? scheduleTimeContextPrompt.render({ utc: schedules.currentTime(), timeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone })
          : ''
        const excludeMcpConnectorIds = ambientContext
          ? yield* Effect.promise(() => ambientContext.connectorRegistry.listEnabledMcpConnectorIds().catch(() => undefined))
          : undefined
        return {
          cwd: directory, tools, soul, herdrEnvironment, ...assetGuard(),
          ...(excludeMcpConnectorIds?.size ? { excludeMcpConnectorIds } : {}),
          instructions: [standingMd + scheduleContext + parkedContext, ...(review ? [proactiveTurnInstructions] : [])].join('\n\n'),
        }
      })
    }

    const syncProactive: SyncProactivePi = (message) =>
      appendSpokenProactiveToPiSession({ stateDir: directory, cwd: directory, threadId: null,
        content: message.content, sentAt: message.createdAt, messageId: message.id, source: 'proactive' })
    const proactiveAgent: ProactiveAgentBridge = {
      run: (review, signal) => Effect.runPromise(Effect.gen(function* () {
        const message = syntheticBackgroundMessage(review.prompt)
        const assembled = yield* assembleTurn(message, {
          isAccepting: () => !signal.aborted, refs: [], sideChatRefs: [], review,
        })
        const text = yield* engine.infer({
          ...assembled, context: { message, history: [] }, sessionMode: 'ephemeral',
          onDelta() {}, tokenBudget: review.tokenBudget, costBudgetMicroUsd: review.costBudgetMicroUsd, onUsage: review.onUsage,
        }).pipe(Effect.provideService(DaemonConfig, config))
        return { text, name: assembled.soul.name }
      }), { signal }),
      withMainSession: (use, signal) => Effect.runPromise(
        provider.withPermit(Effect.uninterruptible(Effect.tryPromise(() => use(syncProactive)))), { signal },
      ),
    }

    function run(id: MessageId) {
      let completed: BrainResult | undefined
      let activeRunRef: ActiveRun | undefined
      const turn = Effect.gen(function* () {
        if (completed) return completed
        const context = yield* conversation.brainContext(id)
        const { message } = context
        const isMain = message.threadId === null
        if (isMain) yield* Effect.tryPromise(() => syncPendingDeliveries(store, syncProactive)).pipe(Effect.catch(() => Effect.void))
        const refs: JsonValue[] = []
        const sideChatRefs: JsonValue[] = []
        const activeRun: ActiveRun = {
          scopeKey: message.threadId ?? '__main__',
          message,
          userAborted: false,
          streamedText: '',
        }
        activeRunRef = activeRun
        activeScopeRuns.set(activeRun.scopeKey, activeRun)

        const bindSessionReady = (controls: ActiveBrainSessionControls) => {
          activeRun.controls = controls
          if (activeRun.userAborted) void controls.abort().catch(() => {})
          return () => {
            if (activeRun.controls === controls) activeRun.controls = undefined
          }
        }

        const settleUserAbort = (stopped = true) => {
          const partial = activeRun.streamedText.trim()
          if (partial.length > 0 || sideChatRefs.length > 0) {
            return conversation.saveBrainReply(message, {
              content: stopped && partial ? `${partial}\n\n*(已手动停止生成)*` : '旁聊已创建。',
              refs: sideChatRefs,
            }).pipe(
              Effect.map((messageId) => {
                completed = { status: 'answered', messageId }
                return completed
              }),
            )
          }
          return conversation.acknowledgeMessage(message, { note: '已手动停止当前回合' }).pipe(
            Effect.map(() => {
              completed = { status: 'acknowledged', messageId: message.id }
              return completed
            }),
          )
        }

        const finished = yield* Deferred.make<BrainResult>()
        let accepting = true
        function finish<Result extends BrainResult>(result: Result): Result {
          completed = result
          Effect.runSync(Deferred.succeed(finished, result))
          return result
        }
        const isAccepting = () => accepting && !completed && !activeRun.userAborted

        const assembled = yield* assembleTurn(message, {
          isAccepting, refs, sideChatRefs,
          miniAppGate: {
            recordRef: (ref) => { refs.push(ref) },
            async proposeDecision({ kind, content, details }) {
              if (completed?.status === 'pending_decision') return completed
              if (!accepting || completed) throw inferenceError()
              return finish(Effect.runSync(conversation.saveBrainProposal(message, {
                content, refs: [...refs],
              }, {
                kind,
                details: { content, ...details },
                expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
              })))
            },
          },
        })
        return yield* Effect.raceFirst(
          engine.infer({
            ...assembled,
            context,
            onSessionReady: bindSessionReady,
            hasCommittedToolOutcome: () => sideChatRefs.length > 0,
            onDelta(text) {
              if (accepting && !completed && text) {
                activeRun.streamedText += text
                PubSub.publishUnsafe(deltas, { messageId: message.id, threadId: message.threadId, text })
              }
            },
            onActivity(activity) {
              if (accepting && !completed) {
                PubSub.publishUnsafe(deltas, {
                  messageId: message.id, threadId: message.threadId, text: '', ...activity,
                })
              }
            },
          }).pipe(
            Effect.provideService(DaemonConfig, config),
            Effect.flatMap((content) => Effect.gen(function* () {
              if (completed) return completed
              if (activeRun.userAborted) return yield* settleUserAbort()
              const messageId = yield* conversation.saveBrainReply(message, { content, refs })
              completed = { status: 'answered', messageId }
              return completed
            })),
            Effect.catch((error) => {
              if (completed) return Effect.succeed(completed)
              if (activeRun.userAborted || (error instanceof InferenceError && error.message === USER_ABORTED_MESSAGE)) {
                return settleUserAbort()
              }
              if (sideChatRefs.length) return settleUserAbort(false)
              return Effect.fail(error)
            }),
          ),
          Deferred.await(finished),
        ).pipe(Effect.ensuring(Effect.sync(() => { accepting = false })))
      })

      return Effect.acquireUseRelease(
        Effect.gen(function* () {
          foregroundMessages.set(id, (foregroundMessages.get(id) ?? 0) + 1)
          Latch.closeUnsafe(foregroundIdle)
          if (pauseBackground) yield* Deferred.succeed(pauseBackground, undefined)
        }),
        () => Effect.gen(function* () {
          // A message that arrives while a turn is streaming in the same conversation steers that turn.
          const peekCtx = yield* conversation.brainContext(id).pipe(Effect.catch(() => Effect.succeed(null)))
          if (peekCtx) {
            const existing = activeScopeRuns.get(peekCtx.message.threadId ?? '__main__')
            if (existing && existing.message.id !== id && !existing.userAborted && existing.controls) {
              const steered = yield* Effect.promise(() =>
                existing.controls!.steer(buildUserPrompt(peekCtx)).catch(() => false),
              )
              if (steered) {
                PubSub.publishUnsafe(deltas, {
                  messageId: existing.message.id,
                  threadId: existing.message.threadId,
                  text: '',
                  step: {
                    id: `steer-${peekCtx.message.id}`,
                    kind: 'steer',
                    label: `收到插话: ${compactOneLine(peekCtx.message.content, 48)}`,
                    status: 'done',
                  },
                })
                yield* conversation.acknowledgeMessage(peekCtx.message, {
                  note: '已实时插话并入当前推理回合',
                }).pipe(Effect.ignore)
                completed = { status: 'acknowledged', messageId: peekCtx.message.id }
                return completed
              }
            }
          }
          return yield* foreground.withPermit(provider.withPermit(turn))
        }),
        () => Effect.sync(() => {
          if (activeRunRef && activeScopeRuns.get(activeRunRef.scopeKey) === activeRunRef) {
            activeScopeRuns.delete(activeRunRef.scopeKey)
          }
          const count = foregroundMessages.get(id) ?? 0
          if (count > 1) foregroundMessages.set(id, count - 1)
          else foregroundMessages.delete(id)
          if (foregroundMessages.size === 0) Latch.openUnsafe(foregroundIdle)
        }),
      )
    }

    const { maxSeq } = yield* store.eventBounds
    yield* store.followEvents(maxSeq).pipe(
      Stream.runForEach((event) => {
        const summary = event.summary
        const isUserMessage = event.type === 'message.created' && summary && typeof summary === 'object'
          && 'role' in summary && summary.role === 'user'
        if (!isUserMessage) return Effect.void
        return Effect.forkIn(run(MessageId.make(event.entityId)).pipe(Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.void
          const squashed = Cause.squash(cause)
          const reason = squashed instanceof Error && squashed.message
            ? squashed.message
            : 'Brain could not complete this turn'
          return store.write((tx) => tx.appendEvent({
            type: 'brain.failed', entityId: event.entityId, version: 1,
            summary: { messageId: event.entityId, reason },
          })).pipe(Effect.ignore)
        })), scope).pipe(Effect.asVoid)
      }),
      Effect.forkScoped,
    )

    return BrainService.of({
      run: (id) => Effect.suspend(() => run(id)),
      // Drafts open a separate in-memory Pi session with its own settings and no tools.
      generateOrchestrationDraft: ({ prompt, currentMarkdown }) => Effect.gen(function* () {
        const clis = yield* Effect.promise(() => codingClis.probe())
        const content = currentMarkdown ?? (yield* Effect.try({
          try: () => orchestration.promptContent(),
          catch: () => new InferenceError({ message: '无法读取编排偏好。' }),
        }))
        const request = orchestrationDraftUserPrompt.render({
          localClis: clis.map(({ command, status }) => ({ name: command, status: status === 'ready' ? 'ready' : 'missing' })),
          currentMarkdown: content,
          request: prompt,
        })
        const response = yield* engine.infer({
          cwd: directory,
          instructions: orchestrationDraftSystemPrompt.render({}),
          context: { message: syntheticBackgroundMessage(request), history: [] },
          tools: [], sessionMode: 'ephemeral', disableAllTools: true, thinkingOverride: 'off', onDelta() {},
        }).pipe(
          Effect.provideService(DaemonConfig, config),
          Effect.timeout('45 seconds'),
          Effect.mapError((error) => error instanceof InferenceError
            ? error : new InferenceError({ message: '生成编排草稿超时，请重试。' })),
        )
        const draft = response.trim().replace(/^```(?:markdown|md)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i, '$1').trim()
        if (!draft) return yield* new InferenceError({ message: '模型未返回有效草稿，请重试。' })
        if (draft.length > maxOrchestrationChars) {
          return yield* new InferenceError({
            message: `生成的草稿超过 ${maxOrchestrationChars} 字符上限（当前 ${draft.length} 字符），请精简内容或需求后重试。`,
          })
        }
        const approvalFlags = /(?<![\w-])--(?:dangerously-skip-permissions|dangerously-bypass-approvals-and-sandbox|force)(?![\w-])/g
        const suppliedFlags = new Set(`${content}\n${prompt}`.match(approvalFlags) ?? [])
        if (draft.match(approvalFlags)?.some((flag) => !suppliedFlags.has(flag))) {
          return yield* new InferenceError({ message: '模型加入了未指定的免审批参数，请重试。' })
        }
        return { draft }
      }),
      searchConversations: (input, signal) => aiConversationSearch(input, conversation.search,
        (cancellation) => engine.prepareConversationSearch?.(directory, cancellation) ?? Effect.succeed(undefined), signal),
      deltas,
      activeTurns: () => [...foregroundMessages.values()].reduce((total, count) => total + count, 0),
      proactiveAgent,
      activeMessages: () => [...foregroundMessages.keys()],
      abortTurn: (input) => Effect.promise(async () => {
        const targetRun = input?.messageId
          ? [...activeScopeRuns.values()].find((candidate) => candidate.message.id === input.messageId)
          : input?.threadId !== undefined
            ? activeScopeRuns.get(input.threadId ?? '__main__')
            : activeScopeRuns.get('__main__') ?? activeScopeRuns.values().next().value
        if (!targetRun) return { aborted: false, messageId: null }
        targetRun.userAborted = true
        await targetRun.controls?.abort().catch(() => {})
        return { aborted: true, messageId: targetRun.message.id }
      }),
    })
  }))
}
