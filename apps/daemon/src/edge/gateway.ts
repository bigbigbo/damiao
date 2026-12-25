import { AsyncLocalStorage } from 'node:async_hooks'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { streamSSE } from 'hono/streaming'
import {
  AdvanceLastSeen, AmbientConnectorSource, AnswerDecision, AssistantSoul, Command, ComposioManagedAccount, ConflictError,
  ConfirmWorldFactCandidateInput, DismissWorldFactCandidateInput,
  CreateMessage, CreateProactiveTodo, CreateSchedule, CreateThread, DecisionId, EventQuery, JsonValue,
  ConversationSearchInput,
  GenerateOrchestrationDraftInput, HerdrIntegrationInstallInput, HerdrRuntimeEnsureInput, MessageId, MiniAppEndpointMethod, MiniAppId, MiniAppManifest, NonBlank, NotFoundError, PageQuery,
  ProactiveFeedQuery, ProactivePresenceInput, RenameThread, RunSensorV2Input, ScheduleCommand, SetProactiveFocus, SourceId, StartComposioAuthInput, SteerBrainInput, UpdateComposioConfigInput, UpdateSchedule,
  ThreadId, ThreadListQuery, UpdateBrainModelConfig, UpdateCapabilities, UpdateColdIndexCapacity, UpdateConnectorV2Input,
  UpdateOrchestrationPreferencesInput, UpdateHerdrSettingsInput, UpdateProactivePreferences, UpdateProactiveTodo, UpdateSensorV2Input,
  UpdateWorldFactInput, ValidationError, WorldFactCandidateQuery, WorldFactInput, maxImageAttachmentBytes, type BrainModelSettings, type EffectiveBrainModel,
  type ProactiveRunsPayload,
  AgentHomeUnavailable, BrainModelConnectivityInput, BrainModelSelectionError,
  DeclineCapabilityInput, DismissOnboardingRailInput, OnboardingModelPreviewQuery, SkipIcebreakerInput, StartOrRetryIcebreakerInput,
  OnboardingDecisionKind, RetryDecisionExecutionInput,
} from '@damiao/contracts'
import { Cause, Clock, Effect, Exit, PubSub, Schema, Stream, type ManagedRuntime } from 'effect'
import { createAssetRoutes, type Assets } from '../contexts/assets/index.js'
import type { createProactivePresence } from '../contexts/proactive/presence.js'
import type { ProactiveService } from '../contexts/proactive/service.js'
import { CapabilitySettings, defaultStateDirectory } from '../contexts/brain/capabilities.js'
import {
  BrainModelConfigStore, InferenceError, type BrainService,
} from '../contexts/brain/index.js'
import type { HerdrOrchestration } from '../contexts/brain/herdr-dispatch.js'
import { OrchestrationPreferences, probeHerdrEnvironment } from '../contexts/brain/orchestration-prefs.js'
import type { CodingCliProbe } from '../contexts/connectors/cli-probes.js'
import { readSoul, writeSoul } from '../contexts/brain/soul.js'
import type { OnboardingService } from '../contexts/brain/onboarding-service.js'
import { capabilitySuggestionsEnabled } from '../contexts/brain/capability-suggestions.js'
import type { DecisionExecutionService } from '../contexts/brain/decision-execution.js'
import {
  AmbientConnectorError, AmbientContextService, AmbientReadOnlyViolationError, SensorReadOnlyViolationError,
} from '../contexts/connectors/index.js'
import { Conversation } from '../contexts/conversation/domain.js'
import { aiConversationSearch } from '../contexts/conversation/ai-search.js'
import {
  GITHUB_INBOX_APP_ID, githubInboxBundle, githubInboxBundleChecks, MiniAppError, MiniAppHost, validateMiniAppBundle,
} from '../contexts/mini-app/index.js'
import type { Schedules } from '../contexts/schedules/infra.js'
import { sanitizeHerdrExcerpt } from '../platform/herdr-redaction.js'
import { HERDR_TARGET_PATTERN, HerdrCommandFailure, type HerdrGateway } from '../platform/herdr-gateway.js'
import { managedHerdrPath } from '../platform/herdr-runtime.js'
import { readHerdrSettings, writeHerdrSettings } from '../platform/herdr-settings.js'
import { DaemonConfig } from '../platform/config.js'
import { saveImageAttachment } from '../platform/image-attachments.js'
import { SqliteStore } from '../platform/sqlite-store.js'
import { collectLiveActivitySnapshot } from './live-activity.js'
import type { AgentHomeLock } from '../platform/agent-home-lock.js'
import type { AgentHomeConfigLock } from '../platform/agent-home-config-lock.js'
import { type PiModelRuntime } from '../contexts/brain/pi-model-runtime.js'
import { testModelConnectivity } from '../contexts/brain/connectivity-test.js'
import { checkBrainModelSelection, publishBrainModel } from '../contexts/brain/brain-model-updates.js'
import { matchesHostToken, mountPairing, type Pairing } from './pairing.js'
import { mountProviderRoutes, type ProviderRoutes } from './provider-routes.js'
import { jsonBody, optionalJsonBody } from './request-body.js'

type GatewayServices = Conversation | DaemonConfig | SqliteStore | MiniAppHost | AmbientContextService
type GatewayRuntime = Pick<ManagedRuntime.ManagedRuntime<GatewayServices, unknown>, 'runPromise' | 'runPromiseExit'>

const InstallMiniAppBody = Schema.Struct({
  appId: MiniAppId,
  version: NonBlank,
  manifest: MiniAppManifest,
  files: Schema.Record(Schema.String, Schema.String),
  proposeEnable: Schema.optionalKey(Schema.Boolean),
})
const EnableMiniAppBody = Schema.Struct({ version: NonBlank })

const AbortBrainBody = Schema.Struct({
  threadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  messageId: Schema.optionalKey(Schema.NullOr(MessageId)),
})

async function eventStream(
  context: Context,
  runtime: GatewayRuntime,
  brain?: BrainService['Service'],
  presence?: GatewayOptions['presence'],
  onboarding?: GatewayOptions['onboarding'],
) {
  const after = await runtime.runPromise(Effect.gen(function* () {
    const query = context.req.header('Last-Event-ID') ?? context.req.query('after')
    const decoded = yield* Schema.decodeUnknownEffect(EventQuery)(query === undefined ? {} : { after: query })
    const store = yield* SqliteStore
    const { minSeq, maxSeq } = yield* store.eventBounds
    const cursor = decoded.after ?? maxSeq
    if (cursor > maxSeq || (minSeq !== null && cursor < minSeq - 1)) {
      return yield* new ConflictError({ message: 'Event cursor is no longer valid. Reload /v1/bootstrap and reconnect.' })
    }
    return cursor
  }))

  return streamSSE(context, async (stream) => {
    const controller = new AbortController()
    const requestSignal = context.req.raw.signal
    if (stream.aborted || requestSignal.aborted) return
    const closePresence = presence?.openStream()
    const abortStream = () => stream.abort()
    requestSignal.addEventListener('abort', abortStream, { once: true })
    stream.onAbort(() => {
      closePresence?.()
      controller.abort()
    })
    try {
      const exit = await runtime.runPromiseExit(Effect.scoped(Effect.gen(function* () {
        const store = yield* SqliteStore
        const live = brain ? yield* PubSub.subscribe(brain.deltas) : undefined
        const queue = brain && context.req.query('brainQueue') === '1' ? yield* PubSub.subscribe(brain.queueChanges) : undefined
        const saved = store.followEvents(after).pipe(
          Stream.map((event) => ({ id: String(event.seq), data: JSON.stringify(event) })),
        )
        const greeting = onboarding ? yield* PubSub.subscribe(onboarding.deltas) : undefined
        const frames = live ? Stream.merge(saved, Stream.fromSubscription(live).pipe(
          Stream.map((delta) => ({ event: 'brain.delta', data: JSON.stringify(delta) })),
        )) : saved
        const withGreeting = greeting ? Stream.merge(frames, Stream.fromSubscription(greeting).pipe(
          Stream.map((delta) => ({ event: 'brain.delta', data: JSON.stringify(delta) })),
        )) : frames
        yield* Effect.promise(() => stream.write(': connected\n\n'))
        const allFrames = brain && queue ? Stream.merge(withGreeting,
          Stream.concat(Stream.succeed(undefined), Stream.fromSubscription(queue)).pipe(
            Stream.map(() => ({ event: 'brain.queue', data: JSON.stringify(brain.queueSnapshot()) })),
          )) : withGreeting
        yield* Stream.runForEach(allFrames, (frame) => Effect.promise(() => stream.writeSSE(frame)))
      })), { signal: controller.signal })
      if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) throw Cause.squash(exit.cause)
    } finally {
      requestSignal.removeEventListener('abort', abortStream)
      closePresence?.()
    }
  })
}

export interface GatewayOptions {
  readonly directory?: string
  readonly home?: string
  readonly piAgentDir?: string
  readonly modelConfig?: BrainModelConfigStore
  readonly models?: PiModelRuntime['Service']
  readonly providers?: ProviderRoutes
  readonly lock?: AgentHomeLock['Service']
  readonly pairing?: Pairing['Service']
  readonly isLoopbackRequest?: typeof import('./pairing.js').isLoopbackRequest
  readonly schedules?: Schedules['Service']
  readonly assets?: Assets
  readonly herdr?: HerdrGateway['Service']
  readonly herdrOrchestration?: HerdrOrchestration
  readonly codingClis?: CodingCliProbe['Service']
  readonly proactive?: ProactiveService['Service']
  readonly presence?: ReturnType<typeof createProactivePresence>
  readonly proactiveRuns?: () => Promise<ProactiveRunsPayload>
  readonly onboarding?: OnboardingService['Service']
  readonly configLock?: AgentHomeConfigLock['Service']
  readonly decisionExecution?: DecisionExecutionService['Service']
}

const NONE_EFFECTIVE_MODEL: EffectiveBrainModel = {
  provider: null,
  modelId: null,
  thinkingLevel: null,
  source: 'none',
}

export function createGateway(
  gatewayRuntime: GatewayRuntime,
  token: string,
  brain?: BrainService['Service'],
  options?: GatewayOptions,
) {
  const app = new Hono().basePath('/v1')
  const mutations = new AsyncLocalStorage<AbortSignal>()
  const withMutationSignal = (options?: { signal?: AbortSignal }) => {
    const signal = mutations.getStore()
    return signal ? { signal: options?.signal ? AbortSignal.any([signal, options.signal]) : signal } : options
  }
  const runtime = {
    runPromise<A, E>(effect: Effect.Effect<A, E, GatewayServices>, runOptions?: { signal?: AbortSignal }) {
      return gatewayRuntime.runPromise(effect, withMutationSignal(runOptions))
    },
    runPromiseExit<A, E>(effect: Effect.Effect<A, E, GatewayServices>, runOptions?: { signal?: AbortSignal }) {
      return gatewayRuntime.runPromiseExit(effect, withMutationSignal(runOptions))
    },
  } satisfies GatewayRuntime
  const tokenBytes = Buffer.from(token)
  const modelConfig = options?.models?.configStore ?? options?.modelConfig
    ?? new BrainModelConfigStore(options?.directory, { agentDir: options?.piAgentDir })
  const capabilities = new CapabilitySettings(options?.directory ?? defaultStateDirectory(), options?.home, options?.piAgentDir)
  const orchestration = new OrchestrationPreferences(capabilities.directory)
  const configWrite = <A>(write: () => A | Promise<A>) => options?.configLock
    ? options.configLock.withWrite(write) : Promise.resolve().then(write)
  const resolveEffectiveModel = async (currentSnapshot = false) => {
    try {
      return options?.models
        ? (await options.models.resolveModel(undefined, { currentSnapshot })).effectiveBrainModel
        : await modelConfig.getEffectiveModel(options?.directory)
    } catch {
      return options?.models ? { ...NONE_EFFECTIVE_MODEL, modelReady: false, authStatus: 'unconfigured' as const,
        hasAnyConfiguredProvider: false } : NONE_EFFECTIVE_MODEL
    }
  }

  app.onError((error, context) => {
    if (options?.lock?.signal.aborted && context.req.method !== 'GET' && context.req.method !== 'HEAD') {
      return context.json({ error: 'Agent Home 写锁不可用，请重启 Daemon。', code: 'agent_home_unavailable' }, 503)
    }
    if (error instanceof AgentHomeUnavailable) return context.json({ error: error.message, code: 'agent_home_unavailable' }, 503)
    if (error instanceof ValidationError || Schema.isSchemaError(error)) return context.json({ error: error.message }, 400)
    if (error instanceof AmbientReadOnlyViolationError) {
      return context.json({ error: error.message, code: 'readonly_violation', connector: error.connector }, 403)
    }
    if (error instanceof SensorReadOnlyViolationError) {
      return context.json({
        error: error.message,
        code: 'readonly_violation',
        connector: error.connectorId,
        operation: error.operation,
      }, 403)
    }
    if (error instanceof AmbientConnectorError) {
      return context.json({ error: error.message, code: 'connector_error', connector: error.connector }, 502)
    }
    if (error instanceof HerdrCommandFailure) return context.json({ error: sanitizeHerdrExcerpt(error.message), code: error.code }, 503)
    if (error instanceof NotFoundError) return context.json({ error: error.message }, 404)
    if (error instanceof ConflictError) return context.json({
      error: error.message, ...(error.code && { code: error.code }), ...(error.decision && { decision: error.decision }),
    }, 409)
    if (error instanceof BrainModelSelectionError) return context.json({ error: error.message, code: error.code }, 422)
    if (error instanceof InferenceError) return context.json({ error: error.message, code: 'inference_error' }, 503)
    if (error instanceof MiniAppError) {
      const status =
        error.code === 'invalid_manifest' || error.code === 'invalid_path'
          ? 400
          : error.code === 'permission_denied'
            ? 403
            : error.code === 'not_enabled'
              ? 404
              : error.code === 'no_previous_version'
                ? 409
                : error.code === 'timeout'
                  ? 504
                  : 502
      return context.json({ error: error.message, code: error.code }, status)
    }
    console.error(error)
    return context.json({ error: 'Internal server error' }, 500)
  })

  if (options?.pairing) mountPairing(app, token, options.pairing, (effect) => {
    options.lock?.assertOwner()
    return runtime.runPromise(effect)
  }, options.isLoopbackRequest)

  app.use('*', async (context, next) => {
    if (!matchesHostToken(context.req.header('Authorization'), tokenBytes)) {
      context.header('WWW-Authenticate', 'Bearer')
      return context.json({ error: 'Unauthorized' }, 401)
    }
    if (!options?.lock || context.req.method === 'HEAD' || context.req.method === 'GET') return next()
    options.lock.assertOwner()
    await mutations.run(options.lock.signal, next)
  })

  const pageQuery = Schema.decodeUnknownEffect(PageQuery)
  const threadListQuery = Schema.decodeUnknownEffect(ThreadListQuery)
  const threadId = Schema.decodeUnknownEffect(ThreadId)
  const decisionId = Schema.decodeUnknownEffect(DecisionId)
  const miniAppId = Schema.decodeUnknownEffect(MiniAppId)
  const miniAppMethod = Schema.decodeUnknownEffect(MiniAppEndpointMethod)

  app.get('/bootstrap', async (context) => context.json(await runtime.runPromise(Effect.gen(function* () {
    const query = yield* pageQuery(context.req.query())
    const snapshot = yield* Conversation.use((service) => service.bootstrap(query))
    const enabledMiniApps = yield* MiniAppHost.use((host) => host.listEnabled())
    const effectiveBrainModel = yield* Effect.promise(() => resolveEffectiveModel(true))
    const onboarding = snapshot.onboarding
    const preview = options?.onboarding && onboarding && ['pending', 'icebreaker_failed'].includes(onboarding.status)
      ? yield* options.onboarding.preview : undefined
    return {
      ...snapshot,
      enabledMiniApps: [...enabledMiniApps],
      effectiveBrainModel,
      ...(onboarding && { onboarding: {
        ...onboarding, ...(preview && { preview }),
        capabilitySuggestionsEnabled: capabilitySuggestionsEnabled(),
        railSteps: { ...onboarding.railSteps, brainConnected: Boolean(effectiveBrainModel.modelReady || onboarding.railSteps.brainConnected) },
      } }),
      ...(brain ? { activeBrainMessages: brain.activeMessages(), brainQueue: brain.queueSnapshot() } : {}),
    }
  }))))

  if (options?.onboarding) {
    const onboarding = options.onboarding
    app.use('/onboarding/*', async (context, next) => {
      context.header('Cache-Control', 'no-store')
      return next()
    })
    app.get('/onboarding/status', async (context) => context.json(await runtime.runPromise(onboarding.status)))
    app.get('/onboarding/icebreaker/preview', async (context) => context.json(await runtime.runPromise(
      Schema.decodeUnknownEffect(OnboardingModelPreviewQuery, { onExcessProperty: 'error' })(context.req.query())
        .pipe(Effect.flatMap(onboarding.previewFor)),
    )))
    app.get('/onboarding/icebreaker/relay-disclosure', async (context) => context.json(
      await runtime.runPromise(onboarding.relayDisclosure),
    ))
    for (const action of ['start', 'retry'] as const) {
      app.post(`/onboarding/icebreaker/${action}`, async (context) => context.json(await runtime.runPromise(
        jsonBody(context, StartOrRetryIcebreakerInput, true).pipe(
          Effect.flatMap((input) => onboarding.start(input, action === 'retry')),
        ),
      ), 202))
    }
    app.post('/onboarding/icebreaker/skip', async (context) => context.json(await runtime.runPromise(
      jsonBody(context, SkipIcebreakerInput, true).pipe(Effect.flatMap(onboarding.skip)),
    )))
    app.post('/onboarding/rail/dismiss', async (context) => context.json(await runtime.runPromise(
      optionalJsonBody(context, DismissOnboardingRailInput, true).pipe(Effect.andThen(onboarding.rail('dismiss'))),
    )))
    app.post('/onboarding/decline', async (context) => context.json(await runtime.runPromise(
      jsonBody(context, DeclineCapabilityInput, true).pipe(Effect.flatMap(onboarding.decline)),
    )))
  }

  app.get('/system/soul', async (context) => {
    const { directory } = await runtime.runPromise(Effect.service(DaemonConfig))
    return context.json(await readSoul(directory))
  })
  app.put('/system/soul', async (context) => {
    const input = await runtime.runPromise(jsonBody(context, AssistantSoul))
    const { directory } = await runtime.runPromise(Effect.service(DaemonConfig))
    const soul = await configWrite(async () => {
      const saved = await writeSoul(directory, input)
      if (options?.onboarding) await runtime.runPromise(options.onboarding.rail('persona'))
      return saved
    })
    return context.json(soul)
  })

  app.get('/system/brain-model', async (context) => {
    const [snapshot, brainConfig] = await Promise.all([
      options?.models?.resolveModel().catch(() => undefined),
      modelConfig.getConfig().catch(() => ({ provider: null, modelId: null, thinkingLevel: null, updatedAt: null })),
    ])
    const models = await modelConfig.listDiscoveredModels(options?.directory, snapshot?.available).catch(() => [])
    const effectiveBrainModel = snapshot?.effectiveBrainModel ?? await resolveEffectiveModel()
    return context.json({ models, brainConfig, effectiveBrainModel } satisfies BrainModelSettings)
  })
  app.put('/system/brain-model', async (context) => context.json(await runtime.runPromise(Effect.gen(function* () {
    const input = yield* jsonBody(context, UpdateBrainModelConfig, true)
    if (options?.providers) {
      const { sessions, updates } = options.providers
      return yield* sessions.exclusive(updates.select(input).pipe(Effect.uninterruptible))
    }
    const now = yield* Clock.currentTimeMillis
    const brainConfig = yield* Effect.tryPromise({
      async try() {
        if (input.provider && input.modelId) {
          if (!options?.models) throw new InferenceError({ message: '模型运行环境不可用。' })
          checkBrainModelSelection(await options.models.getRuntime(), input.provider, input.modelId)
        }
        return modelConfig.setConfig(input, now)
      },
      catch: (error) => error,
    })
    const effectiveBrainModel = yield* Effect.promise(() => resolveEffectiveModel())
    return yield* publishBrainModel(yield* SqliteStore, brainConfig, effectiveBrainModel)
  }))))
  if (options?.models && options.providers) mountProviderRoutes(app, runtime.runPromise, options.models, options.providers, options.onboarding)
  app.post('/system/brain-model/test', async (context) => {
    const models = options?.models
    if (!models) throw new InferenceError({ message: '模型运行环境不可用。' })
    const input = await runtime.runPromise(jsonBody(context, BrainModelConnectivityInput, true))
    const signal = AbortSignal.any([context.req.raw.signal, models.signal])
    try {
      return context.json(await runtime.runPromise(testModelConnectivity(models.getRuntime, input), { signal }))
    } catch (error) {
      models.signal.throwIfAborted()
      throw error
    }
  })

  app.post('/client-state/last-seen', async (context) => context.json(await runtime.runPromise(
    jsonBody(context, AdvanceLastSeen).pipe(Effect.flatMap((input) => Conversation.use((service) => service.advanceLastSeen(input)))),
  )))
  app.get('/messages', async (context) => context.json(await runtime.runPromise(
    pageQuery(context.req.query()).pipe(Effect.flatMap((query) => Conversation.use((service) => service.messages(query)))),
  )))
  app.post('/conversations/search', async (context) => context.json(await runtime.runPromise(
    jsonBody(context, ConversationSearchInput, true).pipe(
      Effect.flatMap((input) => Conversation.use((service) => service.search(input))),
    ), { signal: context.req.raw.signal },
  )))
  app.post('/conversations/search/ai', async (context) => context.json(await runtime.runPromise(
    jsonBody(context, ConversationSearchInput, true).pipe(Effect.flatMap((input) =>
      brain ? brain.searchConversations(input, context.req.raw.signal)
        : Conversation.use((service) => aiConversationSearch(input, service.search, undefined, context.req.raw.signal)),
    )),
  )))
  app.post('/messages', async (context) => context.json(await runtime.runPromise(
    jsonBody(context, CreateMessage).pipe(Effect.flatMap((input) => Conversation.use((service) => service.postMessage(input)))),
  ), 201))
  app.post('/attachments/images', bodyLimit({
    maxSize: maxImageAttachmentBytes + 16 * 1024,
    onError: (context) => context.json({ error: '单张图片不能超过 15 MB。' }, 413),
  }), async (context) => {
    if (!/^multipart\/form-data\s*;/i.test(context.req.header('content-type') ?? '')) {
      return context.json({ error: '请以 multipart/form-data 上传一张图片。' }, 415)
    }
    const form = await context.req.formData().catch(() => null)
    const [file, extra] = form?.getAll('file') ?? []
    if (!(file instanceof File) || extra !== undefined || file.size === 0) {
      throw new ValidationError({ message: '每次请上传一张非空图片。' })
    }
    if (file.size > maxImageAttachmentBytes) return context.json({ error: '单张图片不能超过 15 MB。' }, 413)
    const { directory } = await runtime.runPromise(Effect.service(DaemonConfig))
    return context.json(await saveImageAttachment(directory, file), 201)
  })
  app.post('/brain/abort', async (context) => {
    const payload = await runtime.runPromise(optionalJsonBody(context, AbortBrainBody))
    if (!brain) return context.json({ aborted: false, messageId: null })
    return context.json(await runtime.runPromise(brain.abortTurn(payload)))
  })
  app.post('/brain/steer', async (context) => {
    const payload = await runtime.runPromise(jsonBody(context, SteerBrainInput))
    if (!brain) return context.json({ steered: false, messageId: null, targetMessageId: null })
    return context.json(await runtime.runPromise(brain.steerTurn(payload)))
  })

  app.get('/threads', async (context) => context.json(await runtime.runPromise(
    threadListQuery(context.req.query()).pipe(
      Effect.flatMap(({ status }) => Conversation.use((service) => service.threads(status))),
    ),
  )))
  app.post('/threads', async (context) => context.json(await runtime.runPromise(
    jsonBody(context, CreateThread).pipe(Effect.flatMap((input) => Conversation.use((service) => service.openSideChat(input)))),
  ), 201))
  app.get('/threads/:id', async (context) => context.json(await runtime.runPromise(Effect.gen(function* () {
    const id = yield* threadId(context.req.param('id'))
    const query = yield* pageQuery(context.req.query())
    return yield* Conversation.use((service) => service.thread(id, query))
  }))))
  app.patch('/threads/:id', async (context) => context.json(await runtime.runPromise(Effect.gen(function* () {
    const id = yield* threadId(context.req.param('id'))
    const input = yield* jsonBody(context, RenameThread)
    return yield* Conversation.use((service) => service.renameSideChat(id, input))
  }))))
  app.post('/threads/:id/close', async (context) => context.json(await runtime.runPromise(Effect.gen(function* () {
    const id = yield* threadId(context.req.param('id'))
    const input = yield* jsonBody(context, Command)
    return yield* Conversation.use((service) => service.closeSideChat(id, input))
  }))))
  app.post('/threads/:id/reopen', async (context) => context.json(await runtime.runPromise(Effect.gen(function* () {
    const id = yield* threadId(context.req.param('id'))
    const input = yield* jsonBody(context, Command)
    return yield* Conversation.use((service) => service.reopenSideChat(id, input))
  }))))
  app.post('/threads/:id/messages', async (context) => context.json(await runtime.runPromise(Effect.gen(function* () {
    const id = yield* threadId(context.req.param('id'))
    const input = yield* jsonBody(context, CreateMessage)
    return yield* Conversation.use((service) => service.reply(id, input))
  })), 201))

  app.get('/decisions', async (context) => context.json(await runtime.runPromise(
    Conversation.use((service) => service.pendingDecisions()),
  )))
  app.get('/decisions/:id', async (context) => context.json(await runtime.runPromise(
    decisionId(context.req.param('id')).pipe(Effect.flatMap((id) => Conversation.use((service) => service.decision(id)))),
  )))
  app.post('/decisions/:id/answer', async (context) => context.json(await runtime.runPromise(Effect.gen(function* () {
    const id = yield* decisionId(context.req.param('id'))
    const input = yield* jsonBody(context, AnswerDecision)
    const decision = yield* Conversation.use((service) => service.decision(id))
    const answered = yield* options?.decisionExecution && Schema.is(OnboardingDecisionKind)(decision.kind)
      ? options.decisionExecution.answer(id, input)
      : Conversation.use((service) => service.answer(id, input))
    if (answered.status === 'approved' && answered.kind === 'app_enable') {
      yield* MiniAppHost.use((host) => host.handleApprovedEnableDecision(answered))
    }
    return answered
  }))))
  app.post('/decisions/:id/execution/retry', async (context) => context.json(await runtime.runPromise(Effect.gen(function* () {
    const id = yield* decisionId(context.req.param('id'))
    const input = yield* jsonBody(context, RetryDecisionExecutionInput, true)
    if (!options?.decisionExecution) return yield* new NotFoundError({ message: '决策执行不可用。' })
    return yield* options.decisionExecution.retry(id, input)
  }))))

  app.get('/apps', async (context) => context.json(await runtime.runPromise(Effect.gen(function* () {
    const enabled = yield* MiniAppHost.use((host) => host.listEnabled())
    const installed = yield* MiniAppHost.use((host) => host.listInstalled())
    return { enabled: [...enabled], installed: [...installed] }
  }))))
  app.post('/apps/install', async (context) => context.json(await runtime.runPromise(
    jsonBody(context, InstallMiniAppBody).pipe(
      Effect.flatMap((input) => MiniAppHost.use((host) => host.installVersion(input))),
    ),
  ), 201))
  app.post(`/apps/install/${GITHUB_INBOX_APP_ID}`, async (context) => context.json(await runtime.runPromise(
    validateMiniAppBundle(githubInboxBundle, githubInboxBundleChecks).pipe(
      Effect.flatMap((input) => MiniAppHost.use((host) => host.installVersion({
        ...input,
        requireNewVersion: true,
        proposeEnable: true,
        allowReservedBuiltin: true,
      }))),
    ),
  ), 201))
  app.get('/apps/:id', async (context) => context.json(await runtime.runPromise(
    miniAppId(context.req.param('id')).pipe(
      Effect.flatMap((id) => MiniAppHost.use((host) => host.getApp(id))),
    ),
  )))
  app.get('/apps/:id/ui', async (context) => context.json(await runtime.runPromise(
    miniAppId(context.req.param('id')).pipe(
      Effect.flatMap((id) => MiniAppHost.use((host) => host.getUi(id))),
    ),
  )))
  app.get('/apps/:id/ui/raw', async (context) => {
    const doc = await runtime.runPromise(
      miniAppId(context.req.param('id')).pipe(
        Effect.flatMap((id) => MiniAppHost.use((host) => host.getUi(id))),
      ),
    )
    context.header('Content-Security-Policy', doc.csp)
    context.header('X-Content-Type-Options', 'nosniff')
    return context.html(doc.html)
  })
  app.get('/apps/:id/preview', async (context) => context.json(await runtime.runPromise(
    miniAppId(context.req.param('id')).pipe(
      Effect.flatMap((id) => MiniAppHost.use((host) => host.previewVersion(id))),
    ),
  )))
  app.get('/apps/:id/preview/:version', async (context) => context.json(await runtime.runPromise(
    miniAppId(context.req.param('id')).pipe(
      Effect.flatMap((id) => MiniAppHost.use((host) => host.previewVersion(id, context.req.param('version')))),
    ),
  )))
  app.post('/apps/:id/propose-enable', async (context) => context.json(await runtime.runPromise(Effect.gen(function* () {
    const id = yield* miniAppId(context.req.param('id'))
    const { version } = yield* jsonBody(context, EnableMiniAppBody)
    return yield* MiniAppHost.use((host) => host.proposeEnable(id, version))
  })), 201))
  app.post('/apps/:id/enable', async (context) => context.json(await runtime.runPromise(Effect.gen(function* () {
    const id = yield* miniAppId(context.req.param('id'))
    const { version } = yield* jsonBody(context, EnableMiniAppBody)
    return yield* MiniAppHost.use((host) => host.enableVersion(id, version))
  }))))
  app.post('/apps/:id/rollback', async (context) => context.json(await runtime.runPromise(
    miniAppId(context.req.param('id')).pipe(
      Effect.flatMap((id) => MiniAppHost.use((host) => host.rollback(id))),
    ),
  )))
  app.post('/apps/:id/refresh', async (context) => {
    const rawText = await context.req.text()
    let reason = 'manual'
    if (rawText.trim().length > 0) {
      try {
        const parsed = JSON.parse(rawText) as { reason?: unknown }
        if (typeof parsed.reason === 'string' && parsed.reason.trim()) {
          reason = parsed.reason.trim()
        }
      } catch {
        return context.json({ error: 'Expected a valid JSON body' }, 400)
      }
    }
    return context.json(await runtime.runPromise(
      miniAppId(context.req.param('id')).pipe(
        Effect.flatMap((id) => MiniAppHost.use((host) => host.refreshApp(id, reason))),
      ),
    ))
  })

  const handleMiniAppProxy = async (context: Context) => {
    const lock = options?.lock
    lock?.assertOwner()
    const methodUpper = context.req.method.toUpperCase()
    const parsedMethod = await runtime.runPromiseExit(miniAppMethod(methodUpper))
    if (Exit.isFailure(parsedMethod)) {
      return context.json({ error: `Method ${methodUpper} is not allowed` }, 405)
    }
    const method = parsedMethod.value
    const idParam = context.req.param('id') ?? ''
    const rawUrlPath = new URL(context.req.url).pathname
    const prefix = `/v1/apps/${encodeURIComponent(idParam)}/api`
    const altPrefix = `/v1/apps/${idParam}/api`
    const subPath = rawUrlPath.startsWith(prefix)
      ? rawUrlPath.slice(prefix.length) || '/'
      : rawUrlPath.startsWith(altPrefix)
        ? rawUrlPath.slice(altPrefix.length) || '/'
        : '/'

    let body: JsonValue = null
    if (method !== 'GET') {
      const rawText = await context.req.text()
      if (rawText.trim().length > 0) {
        try {
          body = Schema.decodeUnknownSync(JsonValue)(JSON.parse(rawText))
        } catch {
          return context.json({ error: 'Expected a valid JSON body' }, 400)
        }
      }
    }

    const query = Object.fromEntries(Object.entries(context.req.query())
      .filter((entry): entry is [string, string] => entry[1] !== undefined))
    const outcome = await runtime.runPromise(Effect.gen(function* () {
      const id = yield* miniAppId(idParam)
      return yield* MiniAppHost.use((host) => host.invokeHttp({
        appId: id,
        method,
        path: subPath,
        query,
        body,
        source: 'http',
      }))
    }), { signal: lock?.signal }).catch((error) => {
      lock?.signal.throwIfAborted()
      throw error
    })

    if (outcome.kind === 'pending_decision') {
      return context.json({ status: 'pending_decision', decisionId: outcome.decisionId, kind: 'external_write' }, 202)
    }
    return context.json(outcome.body, outcome.status as 200)
  }

  app.all('/apps/:id/api', handleMiniAppProxy)
  app.all('/apps/:id/api/*', handleMiniAppProxy)

  // --- Schedules ---
  const schedules = options?.schedules
  if (schedules) {
    app.get('/schedules', async (context) => context.json(await runtime.runPromise(schedules.list())))
    app.post('/schedules', async (context) => context.json(await runtime.runPromise(
      jsonBody(context, CreateSchedule, true).pipe(Effect.flatMap(schedules.create)),
    ), 201))
    app.patch('/schedules/:id', async (context) => context.json(await runtime.runPromise(
      jsonBody(context, UpdateSchedule, true).pipe(Effect.flatMap((input) => schedules.update(context.req.param('id'), input))),
    )))
    app.post('/schedules/:id/run-now', async (context) => context.json(await runtime.runPromise(
      jsonBody(context, ScheduleCommand, true).pipe(Effect.flatMap((input) => schedules.runNow(context.req.param('id'), input))),
    )))
    for (const action of ['pause', 'resume', 'cancel'] as const) {
      app.post(`/schedules/:id/${action}`, async (context) => context.json(await runtime.runPromise(
        jsonBody(context, ScheduleCommand, true).pipe(Effect.flatMap((input) => schedules.change(context.req.param('id'), action, input))),
      )))
    }
  }

  if (options?.assets) app.route('/assets', createAssetRoutes(options.assets, (id) =>
    runtime.runPromise(Conversation.use((service) => service.messageBookmarkSource(id)))))

  const proactive = options?.proactive
  const presence = options?.presence
  const proactiveRuns = options?.proactiveRuns
  if (presence) {
    app.post('/proactive/presence', bodyLimit({ maxSize: 1024 }), async (context) => {
      const input = await runtime.runPromise(jsonBody(context, ProactivePresenceInput, true))
      if (!context.req.raw.signal.aborted && presence.hasStreams()) presence.report(input, Date.now())
      return context.json({ ok: true })
    })
  }
  if (proactiveRuns) {
    app.get('/proactive/runs', async (context) => {
      context.header('Cache-Control', 'no-store')
      return context.json(await proactiveRuns())
    })
  }
  if (proactive) {
    app.get('/proactive/state', async (context) => context.json(await runtime.runPromise(proactive.state())))
    app.get('/proactive/feeds', async (context) => {
      const { before, limit } = context.req.query()
      return context.json(await runtime.runPromise(Schema.decodeUnknownEffect(ProactiveFeedQuery)({
        ...(before !== undefined ? { before: Number(before) } : {}),
        ...(limit !== undefined ? { limit: Number(limit) } : {}),
      }).pipe(Effect.flatMap(proactive.feeds))))
    })
    app.post('/proactive/todos', async (context) => context.json(await runtime.runPromise(
      jsonBody(context, CreateProactiveTodo, true).pipe(Effect.flatMap((input) => proactive.createTodo(input))),
    ), 201))
    app.patch('/proactive/todos/:id', async (context) => context.json(await runtime.runPromise(
      jsonBody(context, UpdateProactiveTodo, true).pipe(Effect.flatMap((input) => proactive.updateTodo(context.req.param('id'), input))),
    )))
    app.put('/proactive/focus', async (context) => context.json(await runtime.runPromise(
      jsonBody(context, SetProactiveFocus, true).pipe(Effect.flatMap((input) => proactive.setFocus(input))),
    )))
    app.post('/proactive/facts', async (context) => context.json(await runtime.runPromise(
      jsonBody(context, WorldFactInput, true).pipe(Effect.flatMap((input) => proactive.upsertFact(input))),
    )))
    app.patch('/proactive/facts/:id', async (context) => context.json(await runtime.runPromise(
      jsonBody(context, UpdateWorldFactInput, true).pipe(Effect.flatMap((input) => proactive.correctFact(context.req.param('id'), input))),
    )))
    app.post('/proactive/facts/:id/dismiss', async (context) => context.json(await runtime.runPromise(
      proactive.dismissFact(context.req.param('id')),
    )))
    app.get('/proactive/fact-candidates', async (context) => {
      context.header('Cache-Control', 'no-store')
      return context.json(await runtime.runPromise(
        Schema.decodeUnknownEffect(WorldFactCandidateQuery, { onExcessProperty: 'error' })(context.req.query())
          .pipe(Effect.flatMap(proactive.factCandidates.list)),
      ))
    })
    app.post('/proactive/fact-candidates/:id/confirm', async (context) => {
      const result = await runtime.runPromise(jsonBody(context, ConfirmWorldFactCandidateInput, true)
        .pipe(Effect.flatMap((input) => proactive.factCandidates.confirm(context.req.param('id'), input))))
      if ('code' in result) {
        return context.json(result, result.code === 'fact_board_full' || result.code === 'fact_expired' ? 422 : 409)
      }
      return context.json(result)
    })
    app.post('/proactive/fact-candidates/:id/dismiss', async (context) => {
      const result = await runtime.runPromise(jsonBody(context, DismissWorldFactCandidateInput, true)
        .pipe(Effect.flatMap((input) => proactive.factCandidates.dismiss(context.req.param('id'), input))))
      return 'code' in result ? context.json(result, 409) : context.json(result)
    })
    app.put('/proactive/preferences', async (context) => context.json(await runtime.runPromise(
      jsonBody(context, UpdateProactivePreferences, true).pipe(Effect.flatMap(proactive.updatePreferences)),
    )))
  }
  app.all('/attention/*', (context) => context.json({ error: '旧提醒接口已退役，请刷新客户端。' }, 410))

  // --- Live Activity Telemetry (Damiao Live Desk) ---
  app.get('/live-activity', async (context) => context.json(await runtime.runPromise(
    collectLiveActivitySnapshot({ schedules: options?.schedules, proactive }),
  )))

  // --- Cold Index Endpoints ---
  app.get('/v2/cold-index', async (context) => context.json(await runtime.runPromise(
    AmbientContextService.use((service) => service.getColdIndex()),
  )))
  app.patch('/v2/cold-index', async (context) => context.json(await runtime.runPromise(
    jsonBody(context, UpdateColdIndexCapacity).pipe(
      Effect.flatMap((input) => AmbientContextService.use((service) => service.updateColdIndex(input))),
    ),
  )))
  const decodeSourceParam = Schema.decodeUnknownEffect(AmbientConnectorSource)
  app.get('/connectors/search', async (context) => context.json(await runtime.runPromise(Effect.gen(function* () {
    const q = context.req.query('q') ?? ''
    const rawSource = context.req.query('source')
    const rawLimit = context.req.query('limit')
    const sources = rawSource ? [yield* decodeSourceParam(rawSource)] : undefined
    const limit = rawLimit !== undefined ? Number(rawLimit) : 12
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      return yield* new ValidationError({ message: 'limit must be an integer between 1 and 50' })
    }
    const items = yield* AmbientContextService.use((service) => service.search({ query: q, sources, limit }))
    return { items: [...items] }
  }))))
  // --- V2 Connectors & Sensors Endpoints ---
  const decodeSourceIdParam = Schema.decodeUnknownEffect(SourceId)
  app.get('/v2/connectors', async (context) => context.json(await runtime.runPromise(Effect.gen(function* () {
    const items = yield* AmbientContextService.use((service) => service.listConnectorsV2())
    return { items: [...items] }
  }))))
  app.patch('/v2/connectors/:id', async (context) => context.json(await runtime.runPromise(Effect.gen(function* () {
    const id = yield* decodeSourceIdParam(context.req.param('id'))
    const patch = yield* jsonBody(context, UpdateConnectorV2Input)
    return yield* AmbientContextService.use((service) => service.updateConnectorV2(id, patch))
  }))))
  app.post('/v2/connectors/:id/probe', async (context) => context.json(await runtime.runPromise(Effect.gen(function* () {
    const id = yield* decodeSourceIdParam(context.req.param('id'))
    return yield* AmbientContextService.use((service) => service.probeConnectorV2(id))
  }))))

  app.get('/sensors', async (context) => context.json(await runtime.runPromise(Effect.gen(function* () {
    const { items, maxFragments } = yield* AmbientContextService.use((service) => service.listSensors())
    return { items: [...items], maxFragments }
  }))))
  app.patch('/sensors/:id', async (context) => context.json(await runtime.runPromise(Effect.gen(function* () {
    const id = yield* decodeSourceIdParam(context.req.param('id'))
    const patch = yield* jsonBody(context, UpdateSensorV2Input)
    return yield* AmbientContextService.use((service) => service.updateSensor(id, patch))
  }))))
  app.post('/sensors/:id/run', async (context) => context.json(await runtime.runPromise(Effect.gen(function* () {
    const id = yield* decodeSourceIdParam(context.req.param('id'))
    const opts = yield* optionalJsonBody(context, RunSensorV2Input)
    return yield* AmbientContextService.use((service) => service.runSensor(id, opts))
  }))))

  app.get('/v2/plugins', async (context) => context.json(await runtime.runPromise(
    AmbientContextService.use((service) => service.getUserPluginsSnapshot()),
  )))
  app.post('/v2/plugins/reload', async (context) => context.json(await runtime.runPromise(
    AmbientContextService.use((service) => service.reloadUserPlugins()),
  )))

  app.get('/v2/composio/status', async (context) => context.json(await runtime.runPromise(
    AmbientContextService.use((service) => service.getComposioStatus()),
  )))
  app.patch('/v2/composio/config', async (context) => context.json(await runtime.runPromise(
    jsonBody(context, UpdateComposioConfigInput, true).pipe(
      Effect.mapError(() => new ValidationError({ message: 'Composio apiKey 必须为字符串或 null。' })),
      Effect.flatMap((input) => AmbientContextService.use((service) => service.updateComposioConfig(input))),
    ),
  )))
  app.post('/v2/composio/authorize', async (context) => context.json(await runtime.runPromise(
    jsonBody(context, StartComposioAuthInput, true).pipe(
      Effect.flatMap((input) => AmbientContextService.use((service) => service.startComposioAuth(input))),
    ),
  ), 201))
  app.get('/v2/composio/authorize/:authId', async (context) => context.json(await runtime.runPromise(
    Schema.decodeUnknownEffect(ComposioManagedAccount.fields.authId)(context.req.param('authId')).pipe(
      Effect.flatMap((id) => AmbientContextService.use((service) => service.pollComposioAuth(id))),
    ),
  )))
  app.delete('/v2/composio/accounts/:connectorId', async (context) => context.json(await runtime.runPromise(
    decodeSourceIdParam(context.req.param('connectorId')).pipe(
      Effect.flatMap((id) => AmbientContextService.use((service) => service.deleteComposioAccount(id))),
    ),
  )))
  app.get('/v2/cli-probes', async (context) => context.json(await runtime.runPromise(
    AmbientContextService.use((service) => service.probeLocalClis()),
  )))

  async function herdrStatus(refresh: boolean) {
    if (!options?.herdr || !options.codingClis) throw new NotFoundError({ message: 'Herdr 状态服务不可用。' })
    const [status, detectedCodingClis] = await Promise.all([
      probeHerdrEnvironment(options.herdr, capabilities, refresh),
      options.codingClis.probe(refresh),
    ])
    return { ...status, detectedCodingClis, managedInstallPath: managedHerdrPath(capabilities.directory) }
  }
  app.get('/v2/herdr/status', async (context) => context.json(await herdrStatus(context.req.query('refresh') === '1')))
  app.post('/v2/herdr/runtime/ensure', async (context) => {
    if (!options?.herdr) throw new NotFoundError({ message: 'Herdr 运行时不可用。' })
    const input = await runtime.runPromise(optionalJsonBody(context, HerdrRuntimeEnsureInput, true))
    await options.herdr.ensureRuntime(true, input.installManaged)
    return context.json(await herdrStatus(true))
  })
  app.post('/v2/herdr/integrations/install', async (context) => {
    const herdr = options?.herdr
    if (!herdr) throw new NotFoundError({ message: 'Herdr 运行时不可用。' })
    const { target } = await runtime.runPromise(jsonBody(context, HerdrIntegrationInstallInput, true))
    return herdr.withEndpoint(async () => {
      const integration = (await herdr.listIntegrations()).find((entry) => entry.target === target)
      if (!integration?.available) throw new ValidationError({ message: '未检测到此 Herdr Hook 对应的 CLI。' })
      if (integration.state !== 'current') await herdr.installIntegration(target, context.req.raw.signal)
      return context.json(await herdrStatus(true))
    })
  })
  app.post('/v2/herdr/focus', async (context) => {
    if (!options?.herdr) throw new NotFoundError({ message: 'Herdr 运维服务不可用。' })
    const { target } = await runtime.runPromise(jsonBody(context, Schema.Struct({
      target: Schema.String.check(Schema.isPattern(HERDR_TARGET_PATTERN)),
    }), true))
    try { await options.herdr.focusAgent(target) } catch {
      throw new NotFoundError({ message: '无法定位终端，请确认窗格仍然打开。' })
    }
    return context.json({ ok: true })
  })
  app.put('/v2/herdr/enabled', async (context) => {
    const { enabled } = await runtime.runPromise(jsonBody(context, Schema.Struct({ enabled: Schema.Boolean })))
    await configWrite(() => capabilities.setHerdrEnabled(enabled))
    return context.json({ skillEnabled: enabled })
  })
  const updateHerdrSettings = async (context: Context) => {
    const input = await runtime.runPromise(jsonBody(context, UpdateHerdrSettingsInput, true))
    const write = () => writeHerdrSettings(capabilities.directory, input)
    if (input.socketMode === undefined || !options?.herdrOrchestration) return context.json(await write())
    return options.herdrOrchestration.withEndpoint(async () => {
      const { socketMode } = await readHerdrSettings(capabilities.directory)
      if (socketMode !== input.socketMode) {
        const inUse = await runtime.runPromise(SqliteStore.use((store) => store.read((db) => Boolean(db.prepare(`
          SELECT 1 FROM herdr_sessions WHERE status = 'active'
          UNION ALL SELECT 1 FROM herdr_workers WHERE status <> 'released' LIMIT 1
        `).get()))))
        if (inUse) throw new ConflictError({ message: '当前连接还有工位或活动协调会话。请先处理它们再切换连接模式。' })
      }
      return context.json(await write())
    })
  }
  app.get('/v2/herdr/settings', async (context) => {
    const { warning: _warning, ...settings } = await readHerdrSettings(capabilities.directory)
    return context.json(settings)
  })
  app.put('/v2/herdr/settings', updateHerdrSettings)
  app.get('/v2/herdr/orchestration', (context) => context.json(orchestration.read()))
  app.put('/v2/herdr/orchestration', async (context) => {
    const input = await runtime.runPromise(jsonBody(context, UpdateOrchestrationPreferencesInput))
    const saved = await configWrite(async () => {
      const result = orchestration.write(input)
      if (options?.onboarding && result.content.trim()) await runtime.runPromise(options.onboarding.rail('orchestration'))
      return result
    })
    return context.json(saved)
  })
  app.post('/v2/herdr/orchestration/generate', async (context) => {
    if (!brain) throw new InferenceError({ message: '请先配置助手模型。' })
    const result = await runtime.runPromise(jsonBody(context, GenerateOrchestrationDraftInput).pipe(
      Effect.flatMap((input) => brain.generateOrchestrationDraft(input)),
    ), { signal: context.req.raw.signal })
    return context.json(result)
  })

  app.get('/capabilities', (context) => context.json(capabilities.snapshot()))
  app.post('/capabilities', async (context) => {
    const input = await runtime.runPromise(jsonBody(context, UpdateCapabilities).pipe(
      Effect.mapError(() => new ValidationError({ message: 'MCP 或 Skill 请求格式无效。' })),
    ))
    const snapshot = await configWrite(() => capabilities.update(input))
    if (input.action !== 'skill') {
      await runtime.runPromise(
        AmbientContextService.use((service) => service.syncMcpJson()).pipe(Effect.ignore),
      )
    }
    return context.json(snapshot)
  })

  app.get('/events/stream', (context) => context.req.method === 'HEAD'
    ? context.body(null, 200)
    : eventStream(context, runtime, brain, presence, options?.onboarding))
  return app
}
