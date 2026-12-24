import { SuggestCapabilitySetupInput, type CapabilitySuggestionRef, type DeclinableCapability, type SourceId } from '@damiao/contracts'
import { isObviousCapabilityGap, type CapabilityGapSnapshot } from '@damiao/prompts'
import { Effect, Schema } from 'effect'
import type { Connection, SqliteStore } from '../../platform/sqlite-store.js'
import type { AmbientContextService } from '../connectors/domain.js'
import type { CapabilitySettings } from './capabilities.js'
import type { BrainTool } from './domain.js'
import { readDeclinedCapabilities } from './onboarding-store.js'

export const capabilitySuggestionsEnabled = () => process.env.DAMIAO_CAPABILITY_SUGGESTIONS !== '0'
const decodeInput = Schema.decodeUnknownOption(SuggestCapabilitySetupInput, { onExcessProperty: 'error' })

export async function readCapabilityReadiness(
  ambient: AmbientContextService['Service'] | undefined,
  capabilities: CapabilitySettings,
  herdrState: CapabilityGapSnapshot['herdrState'],
) {
  const [connectors, enabledSensorsCount] = await Promise.all([
    ambient?.connectorRegistry.setupAvailability(),
    ambient?.sensorRuntime.enabledCount(),
  ])
  const disabledConnectorIds = connectors?.disabledIds ?? new Set<SourceId>()
  return {
    enabledConnectorsCount: connectors?.enabledCount ?? 0,
    disabledConnectorsCount: disabledConnectorIds.size,
    enabledSensorsCount: enabledSensorsCount ?? 0,
    herdrState,
    discoveredSkillsCount: capabilities.discoveredSkillsCount(),
    disabledConnectorIds,
  }
}

type Readiness = Awaited<ReturnType<typeof readCapabilityReadiness>>

function hasGap(snapshot: Readiness, suggestion: CapabilitySuggestionRef) {
  return suggestion.focusConnectorId !== undefined
    ? suggestion.category === 'connectors' && snapshot.disabledConnectorIds.has(suggestion.focusConnectorId)
    : isObviousCapabilityGap(snapshot, suggestion.category)
}

function hasMatchingTarget(suggestion: CapabilitySuggestionRef) {
  return suggestion.targetTab === suggestion.category && (suggestion.focusConnectorId === undefined || suggestion.category === 'connectors')
}

export function canPersistCapabilitySuggestion(db: Connection, suggestion: CapabilitySuggestionRef) {
  return capabilitySuggestionsEnabled() && hasMatchingTarget(suggestion)
    && !readDeclinedCapabilities(db).includes(suggestion.category)
}

export function createCapabilitySuggestionSlot(
  store: SqliteStore['Service'],
  readReadiness: () => Promise<Readiness>,
  isAccepting: () => boolean,
) {
  let candidate: CapabilitySuggestionRef | undefined
  const isDeclined = (category: DeclinableCapability) =>
    Effect.runSync(store.read((db) => readDeclinedCapabilities(db).includes(category)))
  const read = () => readReadiness().catch(() => null)
  const tool: BrainTool = {
    name: 'suggest_capability_setup',
    description: 'Offer one setup card only for a missing capability that blocks the current task. Does not change settings.',
    parameters: SuggestCapabilitySetupInput,
    async execute(input, signal) {
      if (!capabilitySuggestionsEnabled()) return { status: 'disabled' }
      if (signal?.aborted || !isAccepting()) return { status: 'not_accepting' }
      const decoded = decodeInput(input)
      if (decoded._tag === 'None') return { status: 'invalid_target' }
      const ref: CapabilitySuggestionRef = { kind: 'capability_suggestion', ...decoded.value }
      if (isDeclined(ref.category)) return { status: 'suppressed_declined' }
      if (!hasMatchingTarget(ref)) return { status: 'invalid_target' }
      if (candidate) return { status: 'already_suggested' }
      const live = await read()
      if (!capabilitySuggestionsEnabled()) return { status: 'disabled' }
      if (signal?.aborted || !isAccepting()) return { status: 'not_accepting' }
      if (isDeclined(ref.category)) return { status: 'suppressed_declined' }
      if (candidate) return { status: 'already_suggested' }
      if (!live || !hasGap(live, ref)) return { status: 'not_a_gap' }
      candidate = ref
      return { status: 'accepted' }
    },
  }
  return {
    tool,
    async forReply() {
      if (!candidate || !capabilitySuggestionsEnabled()) return undefined
      const live = await read()
      return live && hasGap(live, candidate) ? candidate : undefined
    },
  }
}
