import { isDeepStrictEqual } from 'node:util'
import {
  AuthorizedIcebreakerTarget, ConflictError, MessageId, type BrainDeltaFrame, type IcebreakerErrorCode,
  type DeclineCapabilityInput, type InlineWidgetRef, type OnboardingModelPreviewQuery, type OnboardingStatus, type SkipIcebreakerInput, type StartOrRetryIcebreakerInput,
} from '@damiao/contracts'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import { Clock, Context, Deferred, Effect, Layer, Option, PubSub, Random, Schema, Scope } from 'effect'
import { DaemonConfig } from '../../platform/config.js'
import { HerdrGateway } from '../../platform/herdr-gateway.js'
import { SqliteStore } from '../../platform/sqlite-store.js'
import { installedCodingCliIds } from '../connectors/cli-probes.js'
import { CapabilitySettings } from './capabilities.js'
import { capabilitySuggestionsEnabled } from './capability-suggestions.js'
import { describeModelFailure, modelHttpStatus } from './model-request-errors.js'
import {
  buildDisclosedIcebreakerPayload, FETCH_BINDABLE_APIS, icebreakerConfig, icebreakerSelectionRevision, icebreakerTokenLimits,
  openBoundIcebreakerStream, previewIcebreakerTarget, readIcebreakerAuth,
} from './onboarding-icebreaker.js'
import {
  claimIcebreaker, commitIcebreaker, failIcebreaker, markRequestDispatched, onboardingSummary,
  declineCapability, readOnboardingState, recoverStaleIcebreakerOnBoot, skipIcebreaker, updateOnboardingRail, type IcebreakerLease,
} from './onboarding-store.js'
import { PiModelRuntime } from './pi-model-runtime.js'
import { defaultSoul, readSoul } from './soul.js'

const firstTextTimeout = 10_000
const deadlineMs = 20_000
const cleanupMs = 5_000
const disabledPreview = { authorizedTarget: null, fetchBindable: false, effectiveMaxTokens: null }
const isTarget = Schema.is(AuthorizedIcebreakerTarget)
const newId = Effect.forEach(Array.from({ length: 16 }), () => Random.nextIntBetween(0, 255))
  .pipe(Effect.map((bytes) => Buffer.from(bytes).toString('hex')))

function stopFailure(message: AssistantMessage | undefined, transportError: IcebreakerErrorCode | undefined): IcebreakerErrorCode {
  switch (message?.stopReason) {
    case 'length': return 'truncated'
    case 'toolUse': return 'tool_use'
    case 'deferred': return 'deferred'
    case 'aborted': return 'interrupted'
    case 'stop': return 'empty'
    default: return transportError ?? (message?.errorMessage?.startsWith('OAuth refresh failed for ') ? 'auth_invalid' : 'model_error')
  }
}

function waitForAbort(signal: AbortSignal) {
  return Effect.callback<void>((resume) => {
    const onAbort = () => resume(Effect.void)
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    return Effect.sync(() => signal.removeEventListener('abort', onAbort))
  })
}

const make = Effect.gen(function* () {
  const config = yield* DaemonConfig
  const store = yield* SqliteStore
  const models = yield* PiModelRuntime
  const herdr = yield* HerdrGateway
  const scope = yield* Scope.Scope
  const deltas = yield* PubSub.sliding<BrainDeltaFrame>(128)
  const capabilities = new CapabilitySettings(config.directory, config.home, config.piAgentDir)
  const enabled = () => process.env.DAMIAO_ONBOARDING_ICEBREAKER !== '0'
  yield* store.write(recoverStaleIcebreakerOnBoot)

  const localDisclosure = async () => {
    const [soul, installedClis] = await Promise.all([
      readSoul(config.directory).catch(() => defaultSoul), installedCodingCliIds(),
    ])
    return { assistantName: soul.name, installedClis, enabledSkillsCount: capabilities.enabledSkills().length }
  }
  const relayDisclosure = Effect.gen(function* () {
    if (!enabled()) return null
    const now = yield* Clock.currentTimeMillis
    return yield* Effect.tryPromise(async () => buildDisclosedIcebreakerPayload({
      ...await localDisclosure(), now, overridden: true,
    })).pipe(Effect.orElseSucceed(() => null))
  })

  const resolvePreview = (now: number, candidate?: OnboardingModelPreviewQuery) => Effect.tryPromise(async () => {
    const selectionRevision = () => icebreakerSelectionRevision(models.agentDir, config.directory)
    const selectionBefore = candidate ? null : selectionRevision()
    const selection = candidate ?? await models.configStore.getEffectiveModel(config.directory)
    const { provider, modelId } = selection
    if (!provider || !modelId) return null
    const runtime = await models.getRuntime()
    const model = runtime.getPhysicalModel(provider, modelId)
    if (!model || !runtime.hasConfiguredAuth(provider)) return null
    const authorizedAuth = readIcebreakerAuth(models.agentDir, provider)
    const targetOriginAndPath = await previewIcebreakerTarget(runtime, model, authorizedAuth)
    if (!targetOriginAndPath) return null
    const liveConfig = (matchesRefresh?: (before: string, after: string) => boolean) => {
      const auth = readIcebreakerAuth(models.agentDir, provider)
      const refreshed = authorizedAuth.entry?.type === 'oauth' && matchesRefresh?.(authorizedAuth.revision, auth.revision)
      return icebreakerConfig(runtime, model, models.agentDir, targetOriginAndPath, auth, refreshed ? authorizedAuth : auth)
    }
    const revisionBefore = icebreakerConfig(runtime, model, models.agentDir, targetOriginAndPath, authorizedAuth).modelConfigRevision
    const disclosure = await localDisclosure()
    // Refresh the cached physical model after asynchronous discovery before issuing a preview.
    if (await models.getRuntime() !== runtime || !isDeepStrictEqual(runtime.getPhysicalModel(provider, modelId), model)
      || (selectionBefore !== null && selectionBefore !== selectionRevision())) return null
    const current = liveConfig()
    if (revisionBefore !== current.modelConfigRevision) return null
    const disclosedPayload = buildDisclosedIcebreakerPayload({
      ...disclosure, now, model, overridden: current.overridden,
    })
    const authorizedTarget = { provider, modelId, targetOriginAndPath, modelConfigRevision: current.modelConfigRevision, disclosedPayload }
    if (!isTarget(authorizedTarget)) return null
    const preview = {
      authorizedTarget, fetchBindable: enabled() && current.supportedAuth && FETCH_BINDABLE_APIS.has(model.api),
      effectiveMaxTokens: icebreakerTokenLimits(model, disclosedPayload, now).effectiveMaxTokens,
    }
    return { runtime, model, preview, liveConfig, selectionMatches: () =>
      selectionBefore === selectionRevision() && isDeepStrictEqual(runtime.getPhysicalModel(provider, modelId), model) }
  }).pipe(Effect.orElseSucceed(() => null))

  const previewFor = (candidate?: OnboardingModelPreviewQuery) => Effect.gen(function* () {
    return (yield* resolvePreview(yield* Clock.currentTimeMillis, candidate))?.preview ?? disabledPreview
  })
  const preview = previewFor()

  const status = Effect.gen(function* () {
    const details = yield* preview
    const state = yield* store.read(readOnboardingState)
    const summary = onboardingSummary(state)
    return {
      ...summary, preview: details, capabilitySuggestionsEnabled: capabilitySuggestionsEnabled(),
      railSteps: { ...summary.railSteps, brainConnected: summary.railSteps.brainConnected || details.authorizedTarget !== null },
      attempt: state.icebreaker_attempt, startedAt: state.icebreaker_started_at,
      requestDispatchedAt: state.icebreaker_request_dispatched_at, deadlineAt: state.icebreaker_deadline_at,
      sentAt: state.icebreaker_sent_at, piSyncedAt: state.icebreaker_pi_synced_at,
      firstModelReadyAt: state.first_model_ready_at, completedAt: state.completed_at, updatedAt: state.updated_at,
    } satisfies OnboardingStatus
  })

  function runGreeting(
    prepared: NonNullable<Effect.Success<ReturnType<typeof resolvePreview>>>, lease: IcebreakerLease,
    controller: AbortController, now: number, runSync: typeof Effect.runSync,
    herdrState: Extract<InlineWidgetRef, { kind: 'onboarding_radar' }>['herdrState'],
  ) {
    const signal = AbortSignal.any([controller.signal, models.signal])
    const target = prepared.preview.authorizedTarget
    const refresh = models.trackStreamAuthRefresh(target.provider)
    let publishClosed = false
    let transportError: IcebreakerErrorCode | undefined
    let stream: ReturnType<typeof openBoundIcebreakerStream> | undefined
    const run = Effect.gen(function* () {
      const firstText = yield* Deferred.make<void>()
      const consume = Effect.tryPromise(async () => {
        if (signal.aborted) return undefined
        stream = refresh.run(() => openBoundIcebreakerStream({
          ...prepared, target, liveRevision: () => prepared.selectionMatches() ? prepared.liveConfig(refresh.matches).modelConfigRevision : '',
          now, signal, fetch: models.fetch, onFailure: (code) => { transportError ??= code },
          dispatch: () => !publishClosed && !signal.aborted && enabled()
            && runSync(store.write((tx) => markRequestDispatched(tx, lease))),
        }))
        for await (const event of stream) {
          if (publishClosed || signal.aborted) return undefined
          if (event.type === 'text_delta' && event.delta) {
            const state = runSync(store.read(readOnboardingState))
            if (state.status !== 'icebreaker_generating' || state.icebreaker_owner_id !== lease.ownerId) return undefined
            if (event.delta.trim()) Effect.runSync(Deferred.succeed(firstText, undefined))
            PubSub.publishUnsafe(deltas, {
              messageId: lease.claimId, threadId: null, text: event.delta,
              purpose: 'onboarding_icebreaker', onboardingStateVersion: state.state_version,
            })
          }
        }
        const message = await stream.result()
        const code = stopFailure(message, transportError)
        const detail = message.stopReason === 'error' && (code === 'model_error' || modelHttpStatus(message))
          ? `${target.provider} / ${target.modelId}：${await describeModelFailure(message)}`
          : undefined
        return { message, code, detail }
      }).pipe(Effect.orElseSucceed(() => undefined))
      const timeout = Effect.raceFirst(
        Effect.sleep(firstTextTimeout).pipe(Effect.flatMap(() => Deferred.isDone(firstText)),
          Effect.flatMap((done) => done ? Effect.never : Effect.succeed('timeout' as const))),
        Clock.currentTimeMillis.pipe(Effect.flatMap((time) => Effect.sleep(Math.max(0, now + deadlineMs - time))),
          Effect.as('timeout' as const)),
      )
      const outcome = yield* Effect.raceFirst(Effect.raceFirst(consume, timeout), waitForAbort(signal).pipe(Effect.as('aborted' as const)))
      publishClosed = true
      if (outcome === 'aborted') return
      if (outcome === 'timeout') {
        yield* store.write((tx) => failIcebreaker(tx, lease, 'timeout'))
        return
      }
      const text = outcome?.message.content.flatMap((block) => block.type === 'text' ? [block.text] : []).join('').trim()
      if (outcome?.message.stopReason !== 'stop' || !text) {
        yield* store.write((tx) => failIcebreaker(tx, lease, outcome?.code ?? stopFailure(undefined, transportError), outcome?.detail))
        return
      }
      const widgets: readonly InlineWidgetRef[] = [{
        kind: 'onboarding_radar', snapshotAt: new Date(now).toISOString(),
        modelLabel: target.disclosedPayload.modelLabel, skillsCount: target.disclosedPayload.enabledSkillsCount,
        clis: target.disclosedPayload.installedClis.map((id) => ({ id, state: 'installed_unverified' })),
        herdrState,
      }, {
        kind: 'onboarding_branches',
        items: [
          { id: 'first_task', label: '记一件事', prompt: '帮我记一件事：' },
          { id: 'tune_persona', label: '聊聊称呼和习惯', prompt: '我们聊聊彼此的称呼和我的习惯。' },
          { id: 'setup_orchestration', label: '配置代理编排', prompt: '帮我看看怎么配置代理编排。' },
        ],
      }]
      yield* store.write((tx) => {
        const result = commitIcebreaker(tx, lease, text, widgets)
        if (result === 'deadline_elapsed') failIcebreaker(tx, lease, 'timeout')
        if (result === 'not_dispatched') failIcebreaker(tx, lease, transportError ?? 'model_error')
      })
    })
    return run.pipe(
      Effect.catch(() => store.write((tx) => failIcebreaker(tx, lease, 'interrupted')).pipe(Effect.ignore)),
      Effect.ensuring(Effect.gen(function* () {
        publishClosed = true
        controller.abort()
        store.icebreakerOwners.delete(lease.ownerId)
        yield* Effect.tryPromise(() => Promise.allSettled([
          ...(stream ? [stream.result()] : []), prepared.runtime.settleCredentialWrites(),
        ])).pipe(Effect.ignore, Effect.timeoutOption(cleanupMs), Effect.interruptible, Effect.forkIn(scope))
      })),
    )
  }

  const start = (input: StartOrRetryIcebreakerInput, retry: boolean) => Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const prepared = yield* resolvePreview(now)
    if (!prepared?.preview.fetchBindable || !isDeepStrictEqual(prepared.preview.authorizedTarget, input.authorizedTarget)) {
      return yield* new ConflictError({ message: '模型或外发摘要已变化，请查看最新摘要后再试。' })
    }
    const runSync = Effect.runSyncWith(yield* Effect.context())
    const lease = {
      claimId: MessageId.make(yield* newId), ownerId: yield* newId, revision: input.authorizedTarget.modelConfigRevision,
      deadline: new Date(now + deadlineMs).toISOString(),
    }
    const herdrStatus = yield* Effect.tryPromise(() => herdr.probeStatus()).pipe(
      Effect.timeoutOption(500), Effect.orElseSucceed(() => Option.none()),
    )
    const controller = new AbortController()
    return yield* Effect.uninterruptible(Effect.gen(function* () {
      store.icebreakerOwners.set(lease.ownerId, controller)
      const summary = yield* store.write((tx) => claimIcebreaker(tx, lease, input.expectedStateVersion, retry)).pipe(
        Effect.onError(() => Effect.sync(() => store.icebreakerOwners.delete(lease.ownerId))),
      )
      yield* runGreeting(prepared, lease, controller, now, runSync,
        Option.getOrUndefined(herdrStatus)?.state ?? 'absent')
        .pipe(Effect.interruptible, Effect.forkIn(scope))
      return summary
    }))
  })

  return {
    deltas, preview, previewFor, relayDisclosure, status, start,
    skip: (input: SkipIcebreakerInput) => store.write((tx) => skipIcebreaker(tx, input)),
    rail: (step: Parameters<typeof updateOnboardingRail>[1]) => store.write((tx) => updateOnboardingRail(tx, step)),
    decline: ({ capability }: DeclineCapabilityInput) => store.write((tx) => declineCapability(tx, capability)),
  }
})

export class OnboardingService extends Context.Service<OnboardingService, Effect.Success<typeof make>>()('@damiao/daemon/OnboardingService') {
  static readonly layer = Layer.effect(this, make)
}
