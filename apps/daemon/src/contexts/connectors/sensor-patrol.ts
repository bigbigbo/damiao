import { NotFoundError, ValidationError, type SensorInstanceConfig, type SourceId, type SensorEvent } from '@damiao/contracts'
import { agentPatrolUserPrompt } from '@damiao/prompts'
import { Option } from 'effect'
import type { AgentPatrolExecutionResult, AgentPatrolExecutor } from './agent-patrol.js'
import type { ConnectorReadOnlyClient } from './registry.js'
import { decodeSensorEvent } from './sensor-ingest.js'
import type { SensorRunContext } from './sensor-run-context.js'
import type { BuildPatrolPromptOptions, SensorPatrolPlan, SensorPlugin } from './sensor-runtime.js'
import { readSensorState, type SensorPersistedState } from './sensor-storage.js'

export function startAgentPatrol(
  executor: AgentPatrolExecutor,
  sensorId: SourceId,
  plugin: SensorPlugin,
  cfg: SensorInstanceConfig,
  prevState: SensorPersistedState,
  effectiveConnectorId: SourceId | null,
  connector: ConnectorReadOnlyClient | null,
  controller: AbortController,
) {
  const readOnlyToolNames = connector?.readOnlyToolNames ?? []
  const rawPreviousSummary = prevState.cursor.lastSummary
  const previousSummary =
    typeof rawPreviousSummary === 'string' && rawPreviousSummary.trim().length > 0
      ? rawPreviousSummary.trim()
      : null
  const patrolPromise = Promise.resolve().then(async (): Promise<AgentPatrolExecutionResult> => {
    const rawPromptResult = await Promise.resolve(
      plugin.patrolPrompt!({
        sensorId,
        config: cfg.config,
        connectorId: effectiveConnectorId,
        readOnlyToolNames,
        cursor: prevState.cursor,
      }),
    )
    const rawPrompt = typeof rawPromptResult === 'string' ? rawPromptResult.trim() : ''
    if (!rawPrompt) {
      throw new ValidationError({
        message: `Agent-patrol sensor "${sensorId}" produced an empty prompt.`,
      })
    }
    return await executor({
      sensorId,
      prompt: agentPatrolUserPrompt.render({ rawPrompt, readOnlyToolNames }),
      connectorId: effectiveConnectorId,
      readOnlyToolNames,
      cursor: prevState.cursor,
      previousSummary,
      signal: controller.signal,
    })
  })
  return { patrolPromise, previousSummary }
}

export function normalizePatrolResult(
  patrolResult: AgentPatrolExecutionResult,
  sensorId: SourceId,
  plugin: SensorPlugin,
  prevState: SensorPersistedState,
  previousSummary: string | null,
  nowIso: string,
) {
  if (!patrolResult || typeof patrolResult.hasSignal !== 'boolean') {
    throw new ValidationError({
      message: `Agent-patrol executor returned an invalid result for sensor "${sensorId}".`,
    })
  }

  const trimmedSummary = typeof patrolResult.summary === 'string' ? patrolResult.summary.trim() : ''
  const hasValidSignal = patrolResult.hasSignal && trimmedSummary.length > 0
  const baseCursor = patrolResult.nextCursor
    ? { ...patrolResult.nextCursor }
    : { ...prevState.cursor }
  const preservedSummary =
    hasValidSignal
      ? trimmedSummary
      : typeof baseCursor.lastSummary === 'string' && baseCursor.lastSummary.trim().length > 0
        ? baseCursor.lastSummary.trim()
        : previousSummary
  const nextCursor = {
    ...baseCursor,
    lastPatrolAt: nowIso,
    ...(preservedSummary !== null ? { lastSummary: preservedSummary } : {}),
  }

  let events: readonly SensorEvent[]
  if (hasValidSignal) {
    const observedAt =
      typeof patrolResult.observedAt === 'string' && !Number.isNaN(Date.parse(patrolResult.observedAt))
        ? patrolResult.observedAt
        : nowIso
    const objectId =
      typeof patrolResult.objectId === 'string' && patrolResult.objectId.trim().length > 0
        ? patrolResult.objectId.trim()
        : `patrol:${sensorId}`
    const rawEvent: SensorEvent = {
      objectId,
      observation: trimmedSummary,
      observedAt,
      title: patrolResult.title !== undefined ? patrolResult.title : plugin.name,
      // Model-produced patrol results can provide leads, never executable locators.
      ...(patrolResult.metadata && typeof patrolResult.metadata === 'object' && !Array.isArray(patrolResult.metadata) ? {
        metadata: Object.fromEntries(Object.entries(patrolResult.metadata).filter(([key]) => key !== 'observation')),
      } : {}),
    }
    const decodedEvent = decodeSensorEvent(rawEvent)
    if (Option.isNone(decodedEvent)) {
      throw new ValidationError({
        message: `Agent-patrol sensor "${sensorId}" produced an invalid SensorEvent payload.`,
      })
    }
    events = [decodedEvent.value]
  } else {
    events = []
  }
  return { nextCursor, events }
}

export async function buildPatrolPrompt(
  { directory, getPlugin, getRawConfig, resolveBoundConnectorClient }: Pick<SensorRunContext, 'directory' | 'getPlugin' | 'getRawConfig' | 'resolveBoundConnectorClient'>,
  sensorId: SourceId,
  options: BuildPatrolPromptOptions = {},
): Promise<SensorPatrolPlan> {
  const plugin = getPlugin(sensorId)
  if (!plugin) {
    throw new NotFoundError({ message: `Sensor "${sensorId}" is not registered.` })
  }
  if (plugin.mode !== 'agent-patrol' || !plugin.patrolPrompt) {
    throw new ValidationError({
      message: `Sensor "${sensorId}" is mode "${plugin.mode}" and does not provide an agent-patrol prompt.`,
    })
  }
  const cfg = await getRawConfig(sensorId)
  // M7: Require enabled unless force=true.
  if (!cfg.enabled && !options.force) {
    throw new ValidationError({
      message: `Agent-patrol sensor "${sensorId}" is disabled.`,
    })
  }
  const effectiveConnectorId = cfg.connectorId ?? plugin.connectorId ?? null
  let readOnlyToolNames: readonly string[] = []
  if (effectiveConnectorId) {
    const bound = await resolveBoundConnectorClient(effectiveConnectorId)
    if (!bound.ok) {
      throw new ValidationError({ message: bound.error })
    }
    readOnlyToolNames = bound.client?.readOnlyToolNames ?? []
  }
  const state = await readSensorState(directory, sensorId)
  const rawPrompt = plugin.patrolPrompt({
    sensorId,
    config: cfg.config,
    connectorId: effectiveConnectorId,
    readOnlyToolNames,
    cursor: state.cursor,
  }).trim()
  if (!rawPrompt) {
    throw new ValidationError({ message: `Agent-patrol sensor "${sensorId}" produced an empty prompt.` })
  }
  return {
    sensorId,
    connectorId: effectiveConnectorId,
    intervalSec: cfg.intervalSec ?? plugin.defaultIntervalSec ?? 1800,
    readOnlyToolNames,
    prompt: agentPatrolUserPrompt.render({ rawPrompt, readOnlyToolNames }),
  }
}
