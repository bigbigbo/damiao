import { timingSafeEqual } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { streamSSE } from 'hono/streaming'
import { JudgeTestInput } from '@damiao/contracts'
import {
  AdvanceLastSeen, AttentionLogLimit, AmbientConnectorSource, AnswerDecision, AssistantSoul, CaptureLoopInput, Command, ComposioManagedAccount, ConflictError, JudgeModelConfig,
  ConnectorSyncRunInput, CreateMessage, CreateSchedule, CreateThread, DecisionId, EventQuery, JsonValue,
  ConversationSearchInput,
  GenerateOrchestrationDraftInput, HerdrIntegrationInstallInput, HerdrRuntimeEnsureInput, LoopId, MessageId, MiniAppEndpointMethod, MiniAppId, MiniAppManifest, NonBlank, NotFoundError, PageQuery,
  ReactAttentionTouchInput, RescueAttentionInboundInput, RenameThread, ReportPresenceInput, RunSensorV2Input, ScheduleCommand, SourceId, StartComposioAuthInput, UpdateComposioConfigInput, UpdateSchedule,
  ThreadId, ThreadListQuery, AttentionOnboardingConsent, AttentionRuleInput, ConfirmOnboardingInput, UpdateAttentionHabitInput, UpdateAttentionConfigInput, UpdateAttentionLoopInput, UpdateBrainModelConfig, UpdateCapabilities, UpdateConnectorsConfig, UpdateConnectorV2Input,
  UpdateOrchestrationPreferencesInput, UpdateHerdrSettingsInput, UpdateSensorV2Input, UpdateWorldFactInput, ValidationError, maxImageAttachmentBytes, type BrainModelSettings, type EffectiveBrainModel,
} from '@damiao/contracts'
import { Cause, Effect, Exit, PubSub, Schema, Stream, type ManagedRuntime } from 'effect'
import { createAssetRoutes, type Assets } from '../contexts/assets/index.js'
import type { AttentionService } from '../contexts/attention/infra.js'
import { CapabilitySettings, defaultStateDirectory } from '../contexts/brain/capabilities.js'
import {
  BrainModelConfigStore, InferenceError, type BrainService,
} from '../contexts/brain/index.js'
import type { HerdrOrchestration } from '../contexts/brain/herdr-dispatch.js'
import { OrchestrationPreferences, probeHerdrEnvironment } from '../contexts/brain/orchestration-prefs.js'
import type { CodingCliProbe } from '../contexts/connectors/cli-probes.js'
import { readSoul, writeSoul } from '../contexts/brain/soul.js'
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
import { readHerdrSettings, writeHerdrSettings } from '../platform/herdr-settings.js'
import { DaemonConfig } from '../platform/config.js'
import { saveImageAttachment } from '../platform/image-attachments.js'
import { SqliteStore } from '../platform/sqlite-store.js'
import { collectLiveActivitySnapshot } from './live-activity.js'

type GatewayRuntime = ManagedRuntime.ManagedRuntime<
  Conversation | DaemonConfig | SqliteStore | MiniAppHost | AmbientContextService,
  unknown
>

const InstallMiniAppBody = Schema.Struct({
  appId: MiniAppId,
  version: NonBlank,
  manifest: MiniAppManifest,
  files: Schema.Record(Schema.String, Schema.String),
  proposeEnable: Schema.optionalKey(Schema.Boolean),
})
const EnableMiniAppBody = Schema.Struct({ version: NonBlank })

/** A habits-notebook key: `window:arrival`, `quiet:shift:work`, `circuit:jira`, `propose:quota:4`, ... */
const HabitKeyParam = Schema.String.check(Schema.isPattern(/^[a-z]+:[\w:.-]{1,80}$/))

const AbortBrainBody = Schema.Struct({
  threadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  messageId: Schema.optionalKey(Schema.NullOr(MessageId)),
})

function jsonBody<Value>(context: Context, schema: Schema.Decoder<Value>, strict = false) {
  return Effect.tryPromise({
    try: () => context.req.json<unknown>(),
    catch: () => new ValidationError({ message: 'Expected a JSON object' }),
  }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(schema, strict ? { onExcessProperty: 'error' } : undefined)))
}

/** Decodes a body that may be empty: an absent body counts as `{}`. */
function optionalJsonBody<Value>(context: Context, schema: Schema.Decoder<Value>, strict = false) {
  return Effect.promise(() => context.req.text()).pipe(
    Effect.flatMap((text) => Effect.try({
      try: () => (text.trim().length > 0 ? JSON.parse(text) : {}) as unknown,
      catch: () => new ValidationError({ message: 'Expected a JSON object' }),
    })),
    Effect.flatMap(Schema.decodeUnknownEffect(schema, strict ? { onExcessProperty: 'error' } : undefined)),
  )
}

async function eventStream(context: Context, runtime: GatewayRuntime, brain?: BrainService['Service'], connect?: () => () => void) {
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
    if (stream.aborted) return
    const disconnect = connect?.()
    stream.onAbort(() => { disconnect?.(); controller.abort() })
    const exit = await runtime.runPromiseExit(Effect.scoped(Effect.gen(function* () {
      const store = yield* SqliteStore
      const live = brain ? yield* PubSub.subscribe(brain.deltas) : undefined
      const saved = store.followEvents(after).pipe(
        Stream.map((event) => ({ id: String(event.seq), data: JSON.stringify(event) })),
      )
      const frames = live ? Stream.merge(saved, Stream.fromSubscription(live).pipe(
        Stream.map((delta) => ({ event: 'brain.delta', data: JSON.stringify(delta) })),
      )) : saved
      yield* Effect.promise(() => stream.write(': connected\n\n'))
      yield* Stream.runForEach(frames, (frame) => Effect.promise(() => stream.writeSSE(frame)))
    })), { signal: controller.signal }).finally(() => disconnect?.())
    if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
      throw Cause.squash(exit.cause)
    }
  })
}

export interface GatewayOptions {
  readonly directory?: string
  readonly modelConfig?: BrainModelConfigStore
  readonly schedules?: Schedules['Service']
  readonly assets?: Assets
  readonly herdr?: HerdrGateway['Service']
  readonly herdrOrchestration?: HerdrOrchestration
  readonly codingClis?: CodingCliProbe['Service']
  readonly attention?: AttentionService['Service']
}

const NONE_EFFECTIVE_MODEL: EffectiveBrainModel = {
  provider: null,
  modelId: null,
  thinkingLevel: null,
  source: 'none',
}

export function createGateway(
  runtime: GatewayRuntime,
  token: string,
  brain?: BrainService['Service'],
  options?: GatewayOptions,
) {
  const app = new Hono().basePath('/v1')
  const tokenBytes = Buffer.from(token)
  const modelConfig = options?.modelConfig ?? new BrainModelConfigStore(options?.directory)
  const capabilities = new CapabilitySettings(options?.directory ?? defaultStateDirectory())
  const orchestration = new OrchestrationPreferences(capabilities.directory)
  const resolveEffectiveModel = () =>
    modelConfig.getEffectiveModel(options?.directory).catch(() => NONE_EFFECTIVE_MODEL)
  let classifierCatalog: { expiresAt: number; models: Promise<{ provider: string; modelId: string }[]> } | undefined
  const listClassifierModels = () => {
    const now = Date.now()
    if (!classifierCatalog || now >= classifierCatalog.expiresAt) {
      const models = import('@earendil-works/pi-coding-agent').then(async ({ ModelRuntime }) =>
        (await (await ModelRuntime.create({ refreshOnCreate: false })).getAvailableOfType('classifier'))
          .map((model) => ({ provider: model.provider, modelId: model.id }))).catch(() => [])
      classifierCatalog = { expiresAt: now + 5 * 60_000, models }
    }
    return classifierCatalog.models
  }

  app.onError((error, context) => {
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
    if (error instanceof ConflictError) return context.json({ error: error.message }, 409)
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

  app.use('*', async (context, next) => {
    const bearer = context.req.header('Authorization')?.match(/^Bearer ([a-f0-9]{64})$/i)?.[1]
    if (!bearer || !timingSafeEqual(Buffer.from(bearer), tokenBytes)) {
      context.header('WWW-Authenticate', 'Bearer')
      return context.json({ error: 'Unauthorized' }, 401)
    }
    await next()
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
    const effectiveBrainModel = yield* Effect.promise(resolveEffectiveModel)
    return {
      ...snapshot,
      enabledMiniApps: [...enabledMiniApps],
      effectiveBrainModel,
      ...(brain ? { activeBrainMessages: brain.activeMessages() } : {}),
    }
  }))))

  app.get('/system/soul', async (context) => {
    const { directory } = await runtime.runPromise(Effect.service(DaemonConfig))
    return context.json(await readSoul(directory))
  })
  app.put('/system/soul', async (context) => {
    const input = await runtime.runPromise(jsonBody(context, AssistantSoul))
    const { directory } = await runtime.runPromise(Effect.service(DaemonConfig))
    return context.json(await writeSoul(directory, input))
  })

  app.get('/system/brain-model', async (context) => {
    const [models, brainConfig, effectiveBrainModel] = await Promise.all([
      modelConfig.listDiscoveredModels(options?.directory).catch(() => []),
      modelConfig.getConfig().catch(() => ({ provider: null, modelId: null, thinkingLevel: null, updatedAt: null })),
      resolveEffectiveModel(),
    ])
    return context.json({ models, brainConfig, effectiveBrainModel } satisfies BrainModelSettings)
  })
  app.get('/system/judge-model', async (context) => {
    const config = await modelConfig.getJudgeConfig()
    const status = options?.attention ? await runtime.runPromise(options.attention.judgeStatus()) : {
      state: 'paused', degraded: true, reason: '感知服务未连接', since: null, callsToday: 0, costTodayUsd: 0, averageLatencyMs: 0,
    }
    return context.json({ ...config, status, classifierModels: await listClassifierModels() })
  })
  app.put('/system/judge-model', async (context) => {
    const input = await runtime.runPromise(jsonBody(context, JudgeModelConfig, true))
    const config = await modelConfig.setJudgeConfig(input)
    if (options?.attention) await runtime.runPromise(options.attention.resetJudgeFault())
    return context.json(config)
  })
  app.put('/system/brain-model', async (context) => context.json(await runtime.runPromise(Effect.gen(function* () {
    const input = yield* jsonBody(context, UpdateBrainModelConfig)
    const brainConfig = yield* Effect.promise(() => modelConfig.setConfig(input))
    const effectiveBrainModel = yield* Effect.promise(resolveEffectiveModel)
    const store = yield* SqliteStore
    yield* store.write((tx) => {
      tx.appendEvent({
        type: 'brain.model_updated',
        entityId: 'brain-model',
        version: 1,
        summary: { brainConfig, effectiveBrainModel },
      })
    })
    return { brainConfig, effectiveBrainModel }
  }))))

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
    const answered = yield* Conversation.use((service) => service.answer(id, input))
    if (answered.status === 'approved' && answered.kind === 'app_enable') {
      yield* MiniAppHost.use((host) => host.handleApprovedEnableDecision(answered))
    }
    return answered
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

    const outcome = await runtime.runPromise(Effect.gen(function* () {
      const id = yield* miniAppId(idParam)
      return yield* MiniAppHost.use((host) => host.invokeHttp({
        appId: id,
        method,
        path: subPath,
        query: context.req.query(),
        body,
        source: 'http',
      }))
    }))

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

  const attention = options?.attention
  if (attention) {
    app.get('/attention/presence', async (context) => context.json(await runtime.runPromise(attention.getPresence())))
    app.post('/attention/presence', async (context) => context.json(await runtime.runPromise(
      jsonBody(context, ReportPresenceInput, true).pipe(Effect.flatMap(attention.reportPresence)),
    )))
    app.get('/attention/logs', async (context) => {
      const limit = context.req.query('limit') ?? '50'
      if (!/^\d+$/.test(limit)) throw new ValidationError({ message: '日志条数必须是 1 到 200 的整数。' })
      return context.json(await runtime.runPromise(
        Schema.decodeUnknownEffect(AttentionLogLimit)(Number(limit)).pipe(Effect.flatMap(attention.logs)),
      ))
    })
    app.get('/attention/config', async (context) => context.json(await runtime.runPromise(attention.config())))
    app.post('/attention/judge/test', async (context) => context.json(await runtime.runPromise(
      optionalJsonBody(context, JudgeTestInput, true).pipe(Effect.flatMap(({ mode }) => attention.testJudge(mode))),
    )))
    app.put('/attention/config', async (context) => context.json(await runtime.runPromise(
      jsonBody(context, UpdateAttentionConfigInput, true).pipe(Effect.flatMap((input) => attention.updateConfig(input))),
    )))
    app.get('/attention/ledger', async (context) => context.json(await runtime.runPromise(attention.ledger())))
    app.get('/attention/facts', async (context) => context.json(await runtime.runPromise(attention.activeWorldFacts())))
    app.patch('/attention/facts/:id', async (context) => context.json(await runtime.runPromise(
      jsonBody(context, UpdateWorldFactInput, true).pipe(Effect.flatMap((input) => attention.correctWorldFact(context.req.param('id'), input))),
    )))
    app.post('/attention/facts/:id/dismiss', async (context) => context.json(await runtime.runPromise(
      attention.dismissWorldFactById(context.req.param('id')),
    )))
    app.post('/attention/inbound/rescue', async (context) => context.json(await runtime.runPromise(
      jsonBody(context, RescueAttentionInboundInput, true).pipe(Effect.flatMap((input) => attention.rescueInbound(input))),
    )))
    app.post('/attention/loops', async (context) => context.json(await runtime.runPromise(
      jsonBody(context, CaptureLoopInput, true).pipe(Effect.flatMap((input) => attention.capture(input))),
    ), 201))
    app.patch('/attention/loops/:id', async (context) => context.json(await runtime.runPromise(
      jsonBody(context, UpdateAttentionLoopInput, true).pipe(Effect.flatMap((input) => attention.updateLoop(context.req.param('id'), input))),
    )))
    app.post('/attention/loops/:id/undo-close', async (context) => context.json(await runtime.runPromise(
      attention.updateLoop(context.req.param('id'), { action: 'undo_close' }),
    )))
    app.post('/attention/touches/:id/expose', async (context) => context.json(await runtime.runPromise(
      attention.expose(context.req.param('id')),
    )))
    app.post('/attention/touches/:id/react', async (context) => context.json(await runtime.runPromise(
      jsonBody(context, ReactAttentionTouchInput, true).pipe(Effect.flatMap((input) => attention.react(context.req.param('id'), input))),
    )))
    app.get('/attention/explain/:loopId', async (context) => context.json(await runtime.runPromise(
      Schema.decodeUnknownEffect(LoopId)(context.req.param('loopId')).pipe(Effect.flatMap((id) => attention.explain(id))),
    )))
    // P3: the Day-1 invite (one consent, then one read-only scan), the habits notebook and rules stated in chat.
    app.post('/attention/onboarding', async (context) => context.json(await runtime.runPromise(
      jsonBody(context, AttentionOnboardingConsent, true).pipe(Effect.flatMap(({ consent }) => attention.onboard(consent))),
    )))
    app.post('/attention/onboarding/confirm', async (context) => context.json(await runtime.runPromise(
      jsonBody(context, ConfirmOnboardingInput, true).pipe(Effect.flatMap(({ candidateIds }) => attention.confirmOnboarding(candidateIds))),
    )))
    app.patch('/attention/habits/:key', async (context) => context.json(await runtime.runPromise(
      Schema.decodeUnknownEffect(HabitKeyParam)(context.req.param('key')).pipe(
        Effect.mapError(() => new ValidationError({ message: '提醒偏好条目无效' })),
        Effect.flatMap((key) => jsonBody(context, UpdateAttentionHabitInput, true).pipe(Effect.flatMap((input) => attention.updateHabit(key, input)))),
      ),
    )))
    app.post('/attention/rules', async (context) => context.json(await runtime.runPromise(
      jsonBody(context, AttentionRuleInput, true).pipe(Effect.flatMap((input) => attention.addRule(input))),
    )))

  }

  // --- Live Activity Telemetry (Damiao Live Desk) ---
  app.get('/live-activity', async (context) => context.json(await runtime.runPromise(
    collectLiveActivitySnapshot({ schedules: options?.schedules, attention }),
  )))

  // --- Connectors Endpoints ---
  app.get('/connectors/config', async (context) => context.json(await runtime.runPromise(
    AmbientContextService.use((service) => service.getConfig()),
  )))
  app.put('/connectors/config', async (context) => context.json(await runtime.runPromise(
    jsonBody(context, UpdateConnectorsConfig).pipe(
      Effect.flatMap((input) => AmbientContextService.use((service) => service.updateConfig(input))),
    ),
  )))
  app.get('/connectors/status', async (context) => context.json(await runtime.runPromise(
    AmbientContextService.use((service) => service.getStatus()),
  )))
  app.post('/connectors/probe', async (context) => context.json(await runtime.runPromise(
    AmbientContextService.use((service) => service.probe()),
  )))
  app.post('/connectors/sync', async (context) => context.json(await runtime.runPromise(
    optionalJsonBody(context, ConnectorSyncRunInput).pipe(
      Effect.flatMap(({ connector }) => AmbientContextService.use((service) => service.syncConnectors(connector))),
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
    return { ...status, detectedCodingClis }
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
    capabilities.setHerdrEnabled(enabled)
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
    return context.json(orchestration.write(input))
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
    const snapshot = capabilities.update(input)
    if (input.action !== 'skill') {
      await runtime.runPromise(
        AmbientContextService.use((service) => service.syncMcpJson()).pipe(Effect.ignore),
      )
    }
    return context.json(snapshot)
  })

  app.get('/events/stream', (context) => eventStream(context, runtime, brain, attention?.connectEventStream))
  return app
}
