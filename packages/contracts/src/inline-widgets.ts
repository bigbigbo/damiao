import { Schema } from 'effect'
import { SourceId } from './connectors-sensors.js'
import { NonBlank, Timestamp } from './ids.js'

const text = (max: number) => NonBlank.check(Schema.isMaxLength(max))
export const DeclinableCapability = Schema.Literals(['connectors', 'sensors', 'herdr', 'skills'])
export type DeclinableCapability = typeof DeclinableCapability.Type

export const SuggestCapabilitySetupInput = Schema.Struct({
  category: DeclinableCapability,
  targetTab: DeclinableCapability,
  focusConnectorId: Schema.optionalKey(SourceId),
  reasonSummary: text(200),
})
export const CapabilitySuggestionRef = Schema.Struct({
  kind: Schema.Literal('capability_suggestion'),
  ...SuggestCapabilitySetupInput.fields,
})
export type CapabilitySuggestionRef = typeof CapabilitySuggestionRef.Type

// Read only. Do not use this schema to accept refs on message write endpoints.
export const InlineWidgetRef = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('onboarding_radar'),
    snapshotAt: Timestamp,
    modelLabel: text(80),
    clis: Schema.Array(Schema.Struct({
      id: text(40), state: Schema.Literals(['ready_verified', 'installed_unverified', 'needs_login']),
    })).check(Schema.isMaxLength(16)),
    herdrState: Schema.Literals(['ready', 'stopped', 'incompatible', 'absent']),
    skillsCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  Schema.Struct({
    kind: Schema.Literal('onboarding_branches'),
    items: Schema.Array(Schema.Struct({
      id: Schema.Literals(['first_task', 'tune_persona', 'setup_orchestration']),
      label: text(60), prompt: text(240),
    })).check(Schema.isBetweenLength(1, 4)),
  }),
  Schema.Struct({ kind: Schema.Literal('action_receipt'), receiptId: text(128) }),
  CapabilitySuggestionRef,
])
export type InlineWidgetRef = typeof InlineWidgetRef.Type
