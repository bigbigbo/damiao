import {
  ConflictError, CreateIsolatedRelayProviderInput, NotFoundError, ProviderAuthSessionId, ProviderId,
  RespondProviderAuthInput, StartProviderAuthInput, UpsertCustomProviderInput, ValidationError, AgentHomeUnavailable,
} from '@damiao/contracts'
import { Clock, Effect, Schema } from 'effect'
import type { Hono } from 'hono'
import type { BrainModelUpdates } from '../contexts/brain/brain-model-updates.js'
import { InferenceError } from '../contexts/brain/domain.js'
import type { LocalRuntimesProbe } from '../contexts/brain/local-runtimes-probe.js'
import { customAuthMode, type ModelsJsonStore } from '../contexts/brain/models-json-store.js'
import type { OnboardingService } from '../contexts/brain/onboarding-service.js'
import type { PiModelRuntime } from '../contexts/brain/pi-model-runtime.js'
import type { ProviderAuthSessions } from '../contexts/brain/provider-auth-sessions.js'
import { makeProviderCatalog } from '../contexts/brain/provider-catalog.js'
import { jsonBody, optionalJsonBody } from './request-body.js'

export interface ProviderRoutes {
  readonly updates: BrainModelUpdates['Service']
  readonly files: ModelsJsonStore['Service']
  readonly sessions: ProviderAuthSessions['Service']
  readonly localRuntimes: LocalRuntimesProbe['Service']
}

const EmptyBody = Schema.declare((body): body is Record<string, never> =>
  typeof body === 'object' && body !== null && !Array.isArray(body) && Object.keys(body).length === 0)
const providerId = Schema.decodeUnknownSync(ProviderId)
const sessionId = Schema.decodeUnknownSync(ProviderAuthSessionId)
const io = <A>(tryAction: () => Promise<A>) => Effect.tryPromise({
  try: tryAction,
  catch: (error) => error instanceof AgentHomeUnavailable || error instanceof ConflictError
    || error instanceof NotFoundError || error instanceof ValidationError ? error
    : new InferenceError({ message: '无法完成 Provider 操作，请检查 Pi 配置。' }),
})
const check = <A>(tryAction: () => A) => Effect.try({ try: tryAction, catch: (error) => error })
const privateBody = <A>(body: Effect.Effect<A, unknown>) => body.pipe(Effect.mapError(() =>
  new ValidationError({ message: 'Provider 请求格式无效，请检查必填字段、字段类型及允许的地址。' })))

export function mountProviderRoutes(
  app: Pick<Hono, 'get' | 'post' | 'put' | 'delete'>,
  run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>,
  models: PiModelRuntime['Service'],
  { sessions, files, updates, localRuntimes }: ProviderRoutes,
  onboarding?: OnboardingService['Service'],
) {
  const catalog = makeProviderCatalog(models, files)
  const savedPreview = (target: { provider: string; modelId: string }, matches: () => boolean) => Effect.gen(function* () {
    const preview = onboarding ? yield* onboarding.previewFor(target) : undefined
    if (preview?.fetchBindable && (yield* check(matches).pipe(Effect.orElseSucceed(() => false)))) return preview
  })
  app.get('/system/providers', async (context) => {
    context.header('Cache-Control', 'no-store')
    return context.json(await run(Effect.flatMap(Clock.currentTimeMillis, (now) =>
      io(() => catalog.list(now, context.req.query('refresh') === '1')))))
  })
  app.get('/system/providers/:providerId/models', async (context) =>
    context.json(await catalog.models(providerId(context.req.param('providerId')))))

  app.post('/system/provider-auth/sessions', async (context) => {
    context.header('Cache-Control', 'no-store')
    const result = await run(privateBody(jsonBody(context, StartProviderAuthInput, true)).pipe(Effect.flatMap(sessions.start)))
    return context.json(result.snapshot, result.created ? 201 : 200)
  })
  app.get('/system/provider-auth/sessions', (context) => {
    context.header('Cache-Control', 'no-store')
    return context.json(sessions.list())
  })
  app.get('/system/provider-auth/sessions/:sessionId', (context) => {
    context.header('Cache-Control', 'no-store')
    return context.json(sessions.get(sessionId(context.req.param('sessionId'))))
  })
  app.post('/system/provider-auth/sessions/:sessionId/respond', async (context) => {
    context.header('Cache-Control', 'no-store')
    const id = sessionId(context.req.param('sessionId'))
    const input = await run(privateBody(jsonBody(context, RespondProviderAuthInput, true)))
    models.signal.throwIfAborted()
    return context.json(sessions.respond(id, input))
  })
  app.post('/system/provider-auth/sessions/:sessionId/cancel', async (context) => {
    context.header('Cache-Control', 'no-store')
    const id = sessionId(context.req.param('sessionId'))
    return context.json(await run(privateBody(optionalJsonBody(context, EmptyBody, true)).pipe(Effect.andThen(sessions.cancel(id)))))
  })

  app.delete('/system/providers/:providerId/auth', async (context) => {
    const id = providerId(context.req.param('providerId'))
    if (context.req.query('confirmShared') !== '1') throw new ConflictError({ message: '请确认移除与 Pi CLI 共享的凭据。' })
    await run(privateBody(optionalJsonBody(context, EmptyBody, true)))
    return context.json(await run(sessions.exclusive(Effect.gen(function* () {
      yield* io(async () => {
        sessions.assertInactive(id)
        files.assertWritable()
        const runtime = await models.getRuntime()
        const rawAuth = files.readAuth().data
        const entry = files.readModels().data.providers[id]
        if (runtime.getProviderAuthStatus(id).source === 'environment'
          || (entry && customAuthMode(entry, Object.hasOwn(rawAuth, id)) === 'env_var')) {
          throw new ConflictError({ message: '请在运行环境中移除该 Provider 的环境变量。' })
        }
        if (!Object.hasOwn(rawAuth, id)) throw new NotFoundError({ message: '未找到共享凭据。' })
        await models.logout(id)
      })
      return yield* updates.publish
    }).pipe(Effect.uninterruptible))))
  })
  app.post('/system/relay-providers', async (context) => {
    const input = await run(privateBody(jsonBody(context, CreateIsolatedRelayProviderInput, true)))
    const result = await run(sessions.exclusive(Effect.gen(function* () {
      const { matchesSavedConfig, ...target } = yield* io(() => files.createRelay(input, sessions.assertInactive))
      const brain = yield* (input.selectAsActiveBrain ? updates.select(target) : updates.publish)
      const now = yield* Clock.currentTimeMillis
      const icebreakerPreview = input.selectAsActiveBrain && context.req.query('previewIcebreaker') === '1'
        ? yield* savedPreview(target, matchesSavedConfig) : undefined
      return { providerId: target.provider, modelId: target.modelId, ...brain,
        provider: yield* io(() => catalog.provider(target.provider, now)),
        ...(icebreakerPreview && { icebreakerPreview }) }
    }).pipe(Effect.uninterruptible)))
    return context.json(result, 201)
  })
  app.put('/system/custom-providers/:providerId', async (context) => {
    const id = providerId(context.req.param('providerId'))
    const input = await run(privateBody(jsonBody(context, UpsertCustomProviderInput, true)))
    return context.json(await run(sessions.exclusive(Effect.gen(function* () {
      yield* check(() => sessions.assertInactive(id))
      const matches = yield* io(() => files.upsert(id, input))
      yield* updates.publish
      const now = yield* Clock.currentTimeMillis
      const entry = yield* io(() => catalog.provider(id, now))
      const icebreakerPreview = context.req.query('previewIcebreaker') === '1'
        ? yield* savedPreview({ provider: id, modelId: input.models[0]!.id }, matches) : undefined
      return { ...entry, ...(icebreakerPreview && { icebreakerPreview }) }
    }).pipe(Effect.uninterruptible))))
  })
  app.delete('/system/custom-providers/:providerId', async (context) => {
    const id = providerId(context.req.param('providerId'))
    await run(privateBody(optionalJsonBody(context, EmptyBody, true)))
    return context.json(await run(sessions.exclusive(Effect.gen(function* () {
      yield* check(() => sessions.assertInactive(id))
      yield* io(() => files.remove(id))
      return yield* updates.publish
    }).pipe(Effect.uninterruptible))))
  })
  app.get('/system/local-runtimes/probe', async (context) => {
    context.header('Cache-Control', 'no-store')
    return context.json(await run(localRuntimes.probe))
  })
}
