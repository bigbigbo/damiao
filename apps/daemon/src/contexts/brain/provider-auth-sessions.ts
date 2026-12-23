import {
  ConflictError, NotFoundError, ValidationError, type ProviderAuthSessionSnapshot, type ProviderModelRef,
  type RespondProviderAuthInput, type StartProviderAuthInput,
} from '@damiao/contracts'
import { CredentialSynchronizationError } from '@earendil-works/pi-coding-agent'
import { Clock, Context, Deferred, Effect, Exit, Layer, Random, Scope, Semaphore } from 'effect'
import { ModelsJsonStore } from './models-json-store.js'
import { PiModelRuntime } from './pi-model-runtime.js'
import { projectNotice, projectPrompt, type AuthInteraction } from './provider-auth-interaction.js'
import { validateAndEscapeLiteralSecret, validatePromptText } from './secret-input-guard.js'
import { BrainModelUpdates } from './brain-model-updates.js'

const minute = 60_000
const retention = 2 * minute
const iso = (ms: number) => new Date(ms).toISOString()
const conflict = (message: string) => new ConflictError({ message })
const stopping = () => conflict('旧登录会话正在中止，请稍后重试。')
const cancelledWarning = '登录已中止，但凭据可能已写入本机 ~/.pi/agent/auth.json，请核对或按需登出。'
const syncWarning = '凭据已保存，但未能同步模型设置，请重新同步。'
type Stop = 'cancelled' | 'expired'
type Terminal = Extract<ProviderAuthSessionSnapshot['status'], Stop | 'succeeded' | 'synced_with_warning' | 'failed'>
type PendingPrompt = { settle: (answer?: string, reason?: unknown, next?: 'awaiting_external') => void }
type Session = {
  snapshot: ProviderAuthSessionSnapshot
  readonly created: number
  deadline: number
  stop?: Stop
  prompt?: PendingPrompt
  readonly controller: AbortController
  readonly done: Deferred.Deferred<ProviderAuthSessionSnapshot>
}

interface SessionDependencies {
  signal: AbortSignal
  prepare(input: StartProviderAuthInput): Promise<void>
  login(provider: string, method: StartProviderAuthInput['method'], interaction: AuthInteraction): Promise<unknown>
  onLogin(provider: string, signal: AbortSignal): Effect.Effect<ProviderModelRef | null, unknown>
}

export const makeProviderAuthSessions = (dependencies: SessionDependencies) => Effect.gen(function* () {
  const clock = yield* Clock.clockWith(Effect.succeed)
  const scope = yield* Scope.Scope
  const gate = yield* Semaphore.make(1)
  const sessions = new Map<string, Session>()
  const active = new Map<string, Session>()
  let oauth: Session | undefined
  const now = () => clock.currentTimeMillisUnsafe()
  const update = (session: Session, patch: Partial<ProviderAuthSessionSnapshot>) => {
    session.snapshot = { ...session.snapshot, ...patch, revision: session.snapshot.revision + 1 }
  }
  const touch = (session: Session) => {
    if (session.snapshot.method === 'oauth') {
      session.deadline = Math.min(now() + 16 * minute, session.created + 20 * minute)
    }
    return iso(session.deadline)
  }
  const find = (id: string) => {
    const session = sessions.get(id)
    if (!session) throw new NotFoundError({ message: '未找到登录会话。' })
    return session
  }
  const requestStop = (session: Session, stop: Stop) => {
    if (session.stop || session.snapshot.finishedAt !== null) return
    session.stop = stop
    session.controller.abort(new Error(stop))
    if (session.snapshot.status !== 'verifying') update(session, { status: 'verifying' })
  }
  const expireIfDue = (session: Session) => {
    if (now() >= session.deadline) requestStop(session, 'expired')
  }
  const assertActive = (session: Session) => {
    expireIfDue(session)
    session.controller.signal.throwIfAborted()
    if (session.snapshot.finishedAt !== null) throw new Error('Login session ended')
  }

  const interaction = (session: Session): AuthInteraction => ({
    signal: session.controller.signal,
    notify(event) {
      expireIfDue(session)
      if (session.stop || session.snapshot.finishedAt !== null) return
      const notice = projectNotice(event, iso(now()))
      if (!notice) return
      const external = notice.type === 'device_code' || notice.type === 'auth_url'
      update(session, {
        notices: [...session.snapshot.notices.slice(-31), notice],
        status: external && !session.prompt ? 'awaiting_external' : session.snapshot.status,
        expiresAt: touch(session),
      })
    },
    async prompt(input) {
      assertActive(session)
      if (input.signal?.aborted) {
        if (!session.prompt) update(session, { status: 'awaiting_external' })
        input.signal.throwIfAborted()
      }
      if (session.prompt) throw new Error('Overlapping login prompts')
      const prompt = projectPrompt(input, `${session.snapshot.sessionId}:${session.snapshot.revision + 1}`)
      return new Promise<string>((resolve, reject) => {
        const signal = session.controller.signal
        const stopped = () => pending.settle(undefined, signal.reason)
        const outOfBand = () => pending.settle(undefined, input.signal?.reason, 'awaiting_external')
        const pending: PendingPrompt = {
          settle(answer, reason, next) {
            if (session.prompt !== pending) return
            session.prompt = undefined
            signal.removeEventListener('abort', stopped)
            input.signal?.removeEventListener('abort', outOfBand)
            update(session, {
              activePrompt: null,
              ...(answer !== undefined ? { status: 'verifying', expiresAt: touch(session) } : next ? { status: next } : {}),
            })
            if (answer !== undefined) resolve(answer)
            else reject(reason ?? new Error('Login prompt ended'))
          },
        }
        session.prompt = pending
        update(session, { activePrompt: prompt, status: 'awaiting_input' })
        signal.addEventListener('abort', stopped, { once: true })
        input.signal?.addEventListener('abort', outOfBand, { once: true })
      })
    },
  })

  const finish = (session: Session, status: Terminal, fields?: Partial<ProviderAuthSessionSnapshot>) => {
    if (session.snapshot.finishedAt !== null) return
    session.prompt?.settle()
    update(session, { status, activePrompt: null, notices: [], finishedAt: iso(now()), ...fields })
    active.delete(session.snapshot.providerId)
    if (oauth === session) oauth = undefined
    Deferred.doneUnsafe(session.done, Effect.succeed(session.snapshot))
  }
  const run = (session: Session) => Effect.scoped(Effect.gen(function* () {
    const input = session.snapshot
    const onLockLoss = () => requestStop(session, 'cancelled')
    const login = yield* Effect.acquireRelease(Effect.sync(() => {
      if (dependencies.signal.aborted) onLockLoss()
      else dependencies.signal.addEventListener('abort', onLockLoss, { once: true })
      return {
        result: Promise.resolve().then(() => {
          assertActive(session)
          return dependencies.login(input.providerId, input.method, interaction(session))
        }).then(() => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, error })),
      }
    }), ({ result }) => Effect.promise(async () => {
      dependencies.signal.removeEventListener('abort', onLockLoss)
      if (session.snapshot.finishedAt !== null) return
      requestStop(session, 'cancelled')
      const outcome = await result
      finish(session, 'cancelled', { warning: outcome.ok || outcome.error instanceof CredentialSynchronizationError ? cancelledWarning : null })
    }))
    const timer = Effect.gen(function* () {
      while (!session.stop && session.snapshot.finishedAt === null) {
        yield* Effect.sleep(Math.max(0, session.deadline - now()))
        expireIfDue(session)
      }
    })
    yield* Effect.forkScoped(timer)
    const outcome = yield* Effect.promise(() => login.result)
    expireIfDue(session)
    if (!outcome.ok && outcome.error instanceof CredentialSynchronizationError) {
      if (session.controller.signal.aborted) finish(session, 'cancelled', { warning: cancelledWarning })
      else finish(session, 'synced_with_warning', { warning: syncWarning })
    } else if (session.stop) {
      finish(session, session.stop, { warning: outcome.ok ? cancelledWarning : null })
    } else if (!outcome.ok) {
      const portTaken = outcome.error instanceof Error && /EADDRINUSE/.test(outcome.error.message)
      finish(session, 'failed', { error: portTaken ? '本地登录回调端口已被占用，请关闭其他登录进程后重试。' : 'Provider 登录失败，请重试。' })
    } else {
      update(session, { status: 'verifying', activePrompt: null })
      const result = yield* Effect.exit(gate.withPermit(Effect.suspend(() => {
        if (session.stop) return Effect.succeed(null)
        return dependencies.onLogin(input.providerId, session.controller.signal)
      })))
      expireIfDue(session)
      if (session.stop) finish(session, session.stop, { warning: cancelledWarning })
      else if (Exit.isFailure(result)) finish(session, 'synced_with_warning', { warning: syncWarning })
      else finish(session, 'succeeded', { autoSelectedModel: result.value })
    }
  })).pipe(Effect.andThen(Effect.suspend(() =>
    Effect.sleep(Math.max(0, Date.parse(session.snapshot.finishedAt!) + retention - now())))), Effect.ensuring(Effect.sync(() => {
    sessions.delete(session.snapshot.sessionId)
  })))

  return {
    exclusive: gate.withPermit.bind(gate),
    assertInactive(providerId: string) {
      if (active.has(providerId)) throw conflict('此 Provider 仍有活跃的登录会话，请先取消。')
    },
    start: (input: StartProviderAuthInput) => gate.withPermit(Effect.gen(function* () {
      const existing = active.get(input.providerId)
      if (existing) {
        expireIfDue(existing)
        if (existing.stop) return yield* stopping()
        if (existing.snapshot.method === input.method) return { snapshot: existing.snapshot, created: false }
        return yield* conflict('此 Provider 已有其他登录方式正在运行。')
      }
      if (input.method === 'oauth' && oauth) {
        expireIfDue(oauth)
        if (oauth.stop) return yield* stopping()
        return yield* conflict(`已有 ${oauth.snapshot.providerId} 登录会话，请先取消。`)
      }
      yield* Effect.tryPromise({ try: () => dependencies.prepare(input), catch: (error) => error })
      let sessionId: string
      do {
        const bytes = yield* Effect.forEach(Array.from({ length: 16 }), () => Random.nextIntBetween(0, 256))
        bytes[6] = (bytes[6]! & 15) | 64
        bytes[8] = (bytes[8]! & 63) | 128
        const hex = Buffer.from(bytes).toString('hex')
        sessionId = `pauth_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
      } while (sessions.has(sessionId))
      return yield* Effect.uninterruptible(Effect.gen(function* () {
        const created = now()
        const deadline = created + (input.method === 'oauth' ? 16 : 10) * minute
        const session: Session = {
          created, deadline, controller: new AbortController(), done: Deferred.makeUnsafe(),
          snapshot: {
            sessionId, providerId: input.providerId, method: input.method, status: 'starting', revision: 1,
            createdAt: iso(created), expiresAt: iso(deadline), finishedAt: null, activePrompt: null,
            notices: [], error: null, warning: null, autoSelectedModel: null,
          },
        }
        sessions.set(sessionId, session)
        active.set(input.providerId, session)
        if (input.method === 'oauth') oauth = session
        const snapshot = session.snapshot
        yield* Effect.forkIn(Effect.interruptible(run(session)), scope, { startImmediately: true })
        return { snapshot, created: true }
      }))
    })),
    list: () => Array.from(active.values(), (session) => session.snapshot),
    get: (id: string) => find(id).snapshot,
    respond(id: string, input: RespondProviderAuthInput) {
      const session = find(id)
      expireIfDue(session)
      const prompt = session.snapshot.activePrompt
      if (session.stop || !session.prompt || prompt?.promptId !== input.promptId) throw conflict('登录提示已失效。')
      const value = input.value
      switch (prompt.type) {
        case 'secret': session.prompt.settle(validateAndEscapeLiteralSecret(value)); break
        case 'text': session.prompt.settle(validatePromptText(value, true)); break
        case 'manual_code': session.prompt.settle(validatePromptText(value, false)); break
        case 'select':
          if (!prompt.options.some(({ id }) => id === value)) throw new ValidationError({ message: '请选择提示中提供的选项。' })
          session.prompt.settle(value)
      }
      return session.snapshot
    },
    cancel: (id: string) => Effect.suspend(() => {
      const session = sessions.get(id)
      if (!session) return Effect.fail(new NotFoundError({ message: '未找到登录会话。' }))
      expireIfDue(session)
      requestStop(session, 'cancelled')
      return Deferred.await(session.done)
    }),
  }
})

export class ProviderAuthSessions extends Context.Service<ProviderAuthSessions, Effect.Success<ReturnType<typeof makeProviderAuthSessions>>>()(
  '@damiao/daemon/ProviderAuthSessions',
) {
  static readonly layer = Layer.effect(this, Effect.gen(function* () {
    const models = yield* PiModelRuntime
    const config = yield* ModelsJsonStore
    const brain = yield* BrainModelUpdates
    return yield* makeProviderAuthSessions({
      signal: models.signal,
      async prepare({ providerId, method, confirmOverwrite }) {
        config.assertWritable()
        const runtime = await models.getRuntime()
        const provider = runtime.getProvider(providerId)
        if (!provider) throw new NotFoundError({ message: '未找到 Provider。' })
        const login = method === 'oauth' ? provider.auth.oauth?.login : provider.auth.apiKey?.login
        if (!login) throw new ValidationError({ message: '此 Provider 不支持该登录方式。' })
        if (Object.hasOwn(config.readAuth().data, providerId) && !confirmOverwrite) {
          throw conflict('请确认替换与 Pi CLI 共享的现有凭据。')
        }
      },
      login: models.login,
      onLogin: brain.afterLogin,
    })
  }))
}
