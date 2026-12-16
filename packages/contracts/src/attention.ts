import { Schema } from 'effect'
import { LoopCourt, ProbeKind } from './attention-primitives.js'
import { HttpUrl, NonBlank, Timestamp } from './ids.js'
import { FocusGoal } from './protocol.js'

export { LoopCourt, ProbeKind } from './attention-primitives.js'

export const LoopId = NonBlank.pipe(Schema.brand('LoopId'))
export type LoopId = typeof LoopId.Type

export const LoopCloseBy = Schema.Literals(['evidence', 'you'])
export type LoopCloseBy = typeof LoopCloseBy.Type
export const LoopLane = Schema.Literals(['work', 'personal', 'any'])
export type LoopLane = typeof LoopLane.Type
export const LoopTrust = Schema.Literals(['explicit', 'inferred'])
export type LoopTrust = typeof LoopTrust.Type
export const LoopState = Schema.Literals(['open', 'presumed_done', 'someday', 'soft_closed', 'closed', 'dropped'])
export type LoopState = typeof LoopState.Type
export const LoopClosedBy = Schema.Literals(['evidence', 'self', 'you', 'import'])
export type LoopClosedBy = typeof LoopClosedBy.Type

export const LoopContinuationInput = Schema.Struct({
  prompt: NonBlank.check(Schema.isMaxLength(1000)),
  maxHops: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 }))),
  maxDurationMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 360 }))),
})
export type LoopContinuationInput = typeof LoopContinuationInput.Type

export const LoopContinuationStatus = Schema.Literals(['armed', 'running', 'waiting', 'done', 'escalated', 'cancelled'])
export type LoopContinuationStatus = typeof LoopContinuationStatus.Type
export const LoopContinuation = Schema.Struct({
  status: LoopContinuationStatus,
  hopsUsed: Schema.Int,
  maxHops: Schema.Int,
  stageNote: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(Timestamp),
  nextCheckAt: Schema.NullOr(Timestamp),
  canExtend: Schema.Boolean,
  extendKind: Schema.optionalKey(Schema.Literal('daily_budget_waiver')),
})
export type LoopContinuation = typeof LoopContinuation.Type

export const CONTINUATION_DAILY_WAIVER_LABEL = '豁免今日上限并继续盯 5 轮'

export const WorldFactImpact = Schema.Literals(['normal', 'global'])
export type WorldFactImpact = typeof WorldFactImpact.Type
/** Superseded means evicted for capacity. Corrections update the same fact in place. */
export const WorldFactStatus = Schema.Literals(['active', 'superseded', 'expired', 'dismissed'])
export type WorldFactStatus = typeof WorldFactStatus.Type
const WorldFactKey = NonBlank.check(Schema.isMaxLength(80))
const WorldFactScopeTags = Schema.Array(NonBlank.check(Schema.isMaxLength(40))).check(Schema.isMaxLength(8))
const WorldFactTime = Timestamp.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/))

export const WorldFactInput = Schema.Struct({
  factKey: WorldFactKey,
  summary: NonBlank,
  impact: WorldFactImpact,
  scopeTags: Schema.optionalKey(WorldFactScopeTags),
  deadlineAt: Schema.optionalKey(WorldFactTime),
  /** A known end time. Without one, estimated lifetimes default to three days. */
  expiresAt: Schema.optionalKey(WorldFactTime),
  ttlDays: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 3, maximum: 7 }))),
}).check(Schema.makeFilter(({ deadlineAt, expiresAt }) => !deadlineAt || !expiresAt || Date.parse(deadlineAt) <= Date.parse(expiresAt)))
export type WorldFactInput = typeof WorldFactInput.Type

export const UpdateWorldFactInput = Schema.Struct({
  summary: Schema.optionalKey(NonBlank.check(Schema.makeFilter((value) => Array.from(value.trim()).length <= 50))),
  expiresAt: Schema.optionalKey(WorldFactTime),
}).check(Schema.makeFilter(({ summary, expiresAt }) => summary !== undefined || expiresAt !== undefined))
export type UpdateWorldFactInput = typeof UpdateWorldFactInput.Type

export const WorldFact = Schema.Struct({
  id: NonBlank,
  factKey: WorldFactKey,
  summary: NonBlank.check(Schema.makeFilter((value) => Array.from(value).length <= 50)),
  impact: WorldFactImpact,
  scopeTags: WorldFactScopeTags,
  deadlineAt: Schema.NullOr(Timestamp),
  expiresAt: Timestamp,
  sourceRef: Schema.NullOr(NonBlank),
  observedAt: Timestamp,
  status: WorldFactStatus,
  createdAt: Timestamp,
  updatedAt: Timestamp,
})
export type WorldFact = typeof WorldFact.Type

/** The closed probe set; `slack_thread` and `shell_ro` can never produce more than E2. */
export const ProbeStatus = Schema.Literals(['none', 'pending', 'ok', 'broken'])
export type ProbeStatus = typeof ProbeStatus.Type

export const EvidenceLevel = Schema.Literals([0, 1, 2, 3])
export type EvidenceLevel = typeof EvidenceLevel.Type
export const EvidenceVerdict = Schema.Literals(['open', 'progressed', 'done', 'reopened', 'unknown'])
export type EvidenceVerdict = typeof EvidenceVerdict.Type

export const AttentionMoment = Schema.Literals(['arrival', 'shift', 'ps', 'wrap', 'fire'])
export type AttentionMoment = typeof AttentionMoment.Type
export const WorkLane = Schema.Literals(['work', 'personal'])
export type WorkLane = typeof WorkLane.Type
export const TouchPosture = Schema.Literals(['card', 'tray', 'silent_close', 'quiet'])
export type TouchPosture = typeof TouchPosture.Type
export const RenderedBy = Schema.Literals(['draft', 'template', 'llm'])
export type RenderedBy = typeof RenderedBy.Type

export const ReasonCode = Schema.Literals([
  'tier0_fulfillment', 'tier1_deadline', 'tier2_blocking', 'tier3_your_court', 'nudge_them', 'starvation_boost',
  'same_project', 'jit_verified', 'rendered_from_draft', 'rendered_from_template',
  'not_open', 'not_your_court', 'nothing_new', 'snoozed', 'just_touched', 'other_lane', 'unclaimed_inference',
  'progress_only', 'outranked', 'not_urgent', 'budget_shift_tray', 'budget_exhausted_tray', 'budget_prep_stopped',
  'silent_closed', 'self_closed', 'presumed_done', 'progressed', 'noted', 'reopened', 'circuit_open', 'probe_broken',
  'probe_dry_run_failed', 'jit_closed', 'jit_unverified', 'jit_court_moved',
  'rendered_by_llm', 'quota_tray', 'render_failed_tray', 'on_demand', 'defer_escalated', 'silent_scope',
  'foreground_busy', 'shift_tray',
  'shift_whisper', 'ps_attached', 'moment_off_tray', 'muted_tray', 'cooldown_tray', 'source_quiet_tray', 'prep_ready', 'prep_failed',
  'arrival_aligned', 'wrap_prompted', 'stale_return_reminded', 'llm_skipped_in_turn',
  'tray_pull', 'missed_mention', 'auto_quieted', 'louder_proposed',
  'continuation_running', 'continuation_waiting', 'continuation_done', 'continuation_escalated', 'continuation_limit', 'continuation_budget_stopped',
])
export type ReasonCode = typeof ReasonCode.Type

export const AttentionLoop = Schema.Struct({
  id: LoopId,
  sourceKey: Schema.NullOr(Schema.String),
  sourceUrl: Schema.optionalKey(Schema.NullOr(HttpUrl)),
  title: NonBlank,
  court: LoopCourt,
  closeBy: LoopCloseBy,
  probeKind: Schema.NullOr(ProbeKind),
  probeStatus: ProbeStatus,
  lane: LoopLane,
  projectKey: Schema.NullOr(Schema.String),
  trust: LoopTrust,
  fulfillment: Schema.Boolean,
  blocking: Schema.Boolean,
  state: LoopState,
  dueAt: Schema.NullOr(Timestamp),
  lastTouchedAt: Schema.NullOr(Timestamp),
  waitedWorkUnits: Schema.Number,
  deferCount: Schema.Int,
  surfaceAfter: Schema.NullOr(Timestamp),
  nextVerifyAt: Schema.NullOr(Timestamp),
  closedBy: Schema.NullOr(LoopClosedBy),
  closedAt: Schema.NullOr(Timestamp),
  closeNote: Schema.NullOr(Schema.String),
  objectKeys: Schema.Array(Schema.String),
  continuation: Schema.optionalKey(LoopContinuation),
})
export type AttentionLoop = typeof AttentionLoop.Type

/** Spontaneous cards per logical day; fulfillment, fire and cards the user asked for do not count. */
export const AttentionDailyQuota = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 6 }))
export const AttentionTokenCap = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2_000_000 }))

/** Proactive Prep's daily sub-bucket; counted inside `dailyTokenCap`, never on top of it. */
export const AttentionPrepCap = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 24_000 }))
export const AttentionContinuationCap = AttentionTokenCap
export const AttentionHour = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 23 }))
export const AttentionStaleReturnMinutes = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_080 }))

/** The moments the user can switch per lane; `fire` (urgent) and fulfillment are never switchable. */
export const SwitchableMoment = Schema.Literals(['arrival', 'shift', 'ps', 'wrap'])
export type SwitchableMoment = typeof SwitchableMoment.Type
export const LaneSwitches = Schema.Struct({ work: Schema.Boolean, personal: Schema.Boolean })
export type LaneSwitches = typeof LaneSwitches.Type
export const AttentionMomentSwitches = Schema.Struct({
  arrival: LaneSwitches, shift: LaneSwitches, ps: LaneSwitches, wrap: LaneSwitches,
})
export type AttentionMomentSwitches = typeof AttentionMomentSwitches.Type

/** Probes allowed to cross a loop off silently (E3 + equivalent evidence + circuit closed). */
export const SilentProbe = Schema.Literals(['gh_pr', 'jira', 'git_ref', 'calendar'])
export type SilentProbe = typeof SilentProbe.Type
export const AttentionSilentProbes = Schema.Struct({
  gh_pr: Schema.Boolean, jira: Schema.Boolean, git_ref: Schema.Boolean, calendar: Schema.Boolean,
})
export type AttentionSilentProbes = typeof AttentionSilentProbes.Type

export const AttentionConfig = Schema.Struct({
  judgeDailyCostCapUsd: Schema.optionalKey(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
  interruptLevel: Schema.optionalKey(Schema.Literals(['eager', 'normal', 'quiet'])),
  dailyQuota: AttentionDailyQuota,
  dailyTokenCap: AttentionTokenCap,
  /** Effective hours: a habit row (git-log bootstrap or the user's word) wins over the default. */
  arrivalHour: AttentionHour,
  wrapHour: AttentionHour,
  prepDailyCap: AttentionPrepCap,
  continuationDailyCap: Schema.optionalKey(Schema.NullOr(AttentionContinuationCap)),
  staleReturnMinutes: Schema.optionalKey(AttentionStaleReturnMinutes),
  moments: AttentionMomentSwitches,
  /** One-click mute: every switchable moment holds back until then; fulfillment and fire still come. */
  mutedUntil: Schema.NullOr(Timestamp),
  silentProbes: AttentionSilentProbes,
})
export type AttentionConfig = typeof AttentionConfig.Type

const LaneSwitchesPatch = Schema.Struct({ work: Schema.optionalKey(Schema.Boolean), personal: Schema.optionalKey(Schema.Boolean) })

export const UpdateAttentionConfigInput = Schema.Struct({
  judgeDailyCostCapUsd: Schema.optionalKey(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
  interruptLevel: Schema.optionalKey(Schema.Literals(['eager', 'normal', 'quiet'])),
  arrivalHour: Schema.optionalKey(AttentionHour),
  wrapHour: Schema.optionalKey(AttentionHour),
  dailyQuota: Schema.optionalKey(AttentionDailyQuota),
  dailyTokenCap: Schema.optionalKey(AttentionTokenCap),
  prepDailyCap: Schema.optionalKey(AttentionPrepCap),
  continuationDailyCap: Schema.optionalKey(Schema.NullOr(AttentionContinuationCap)),
  staleReturnMinutes: Schema.optionalKey(AttentionStaleReturnMinutes),
  moments: Schema.optionalKey(Schema.Struct({
    arrival: Schema.optionalKey(LaneSwitchesPatch),
    shift: Schema.optionalKey(LaneSwitchesPatch),
    ps: Schema.optionalKey(LaneSwitchesPatch),
    wrap: Schema.optionalKey(LaneSwitchesPatch),
  })),
  mutedUntil: Schema.optionalKey(Schema.NullOr(Timestamp)),
  silentProbes: Schema.optionalKey(Schema.Struct({
    gh_pr: Schema.optionalKey(Schema.Boolean),
    jira: Schema.optionalKey(Schema.Boolean),
    git_ref: Schema.optionalKey(Schema.Boolean),
    calendar: Schema.optionalKey(Schema.Boolean),
  })),
})
export type UpdateAttentionConfigInput = typeof UpdateAttentionConfigInput.Type

/** What the user (or Damiao on their word) can do to one loop. */
export const LoopFeedbackAction = Schema.Literals([
  'done', 'defer', 'snooze', 'someday', 'drop', 'undo_close', 'update_due', 'claim', 'reopen', 'this_week', 'not_urgent',
  'extend_continuation',
])
export type LoopFeedbackAction = typeof LoopFeedbackAction.Type

export const UpdateAttentionLoopInput = Schema.Struct({
  action: LoopFeedbackAction,
  /** `snooze` / `defer` target; without it the loop resurfaces at the next arrival. */
  until: Schema.optionalKey(Timestamp),
  /** `update_due` target; `null` clears the deadline. */
  dueAt: Schema.optionalKey(Schema.NullOr(Timestamp)),
  note: Schema.optionalKey(NonBlank.check(Schema.isMaxLength(200))),
  /** Tray pulls inform habit learning. Candidate feedback applies only while a loop is awaiting a claim. */
  from: Schema.optionalKey(Schema.Literals(['tray', 'candidate'])),
}).check(Schema.makeFilter(({ from, action }) => from !== 'candidate' || action === 'claim' || action === 'drop'))
export type UpdateAttentionLoopInput = typeof UpdateAttentionLoopInput.Type

export const LoopProbeBinding = Schema.Struct({ kind: ProbeKind, args: Schema.Record(Schema.String, Schema.Unknown) })
export type LoopProbeBinding = typeof LoopProbeBinding.Type
const LoopOptions = Schema.Array(Schema.Struct({
  label: NonBlank.check(Schema.isMaxLength(16)),
  replyText: Schema.optionalKey(NonBlank.check(Schema.isMaxLength(400))),
})).check(Schema.isMaxLength(2))
const ContinuationStageNote = NonBlank.check(Schema.isMaxLength(160), Schema.isPattern(/^[^\r\n]+$/u))
const ContinuationReport = NonBlank.check(Schema.isMaxLength(2400))
export const LoopContinuationSettlement = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal('done'), report: ContinuationReport }),
  Schema.Struct({
    outcome: Schema.Literal('wait'), stageNote: ContinuationStageNote,
    summary: NonBlank.check(Schema.isMaxLength(1200)),
    probe: Schema.optionalKey(LoopProbeBinding),
    recheckAfterSeconds: Schema.optionalKey(Schema.Int),
  }).check(Schema.makeFilter(({ probe, recheckAfterSeconds }) => probe !== undefined || recheckAfterSeconds !== undefined)),
  Schema.Struct({
    outcome: Schema.Literal('escalate'), report: ContinuationReport,
    stageNote: Schema.optionalKey(ContinuationStageNote), options: Schema.optionalKey(LoopOptions),
  }),
])
export type LoopContinuationSettlement = typeof LoopContinuationSettlement.Type

/** Flat object tool schema for LLM providers (which require a top-level `type: "object"`). */
export const LoopContinuationToolParameters = Schema.Struct({
  outcome: Schema.Literals(['done', 'wait', 'escalate']).annotate({
    description: 'done = verified complete; wait = park silently for the next hop; escalate = report blocker or request user decision.',
  }),
  report: Schema.optionalKey(ContinuationReport.annotate({
    description: 'Required for done and escalate: concise Chinese final report or blocker explanation.',
  })),
  stageNote: Schema.optionalKey(ContinuationStageNote.annotate({
    description: 'Required for wait, optional for escalate: one-line Chinese progress note (no newlines).',
  })),
  summary: Schema.optionalKey(NonBlank.check(Schema.isMaxLength(1200)).annotate({
    description: 'Required for wait: brief factual handoff summary passed to the next hop.',
  })),
  probe: Schema.optionalKey(LoopProbeBinding.annotate({
    description: 'Optional for wait: replacement read-only probe binding (kind + args).',
  })),
  recheckAfterSeconds: Schema.optionalKey(Schema.Int.annotate({
    description: 'Optional for wait: timed recheck interval in seconds (clamped to 120..3600). Wait requires probe and/or recheckAfterSeconds.',
  })),
  options: Schema.optionalKey(LoopOptions.annotate({
    description: 'Optional for escalate: up to 2 user decision options.',
  })),
})

export const CaptureLoopInput = Schema.Struct({
  /** Update an existing loop by id or FOCUS-style ref (`F-12`) instead of creating one. */
  loopId: Schema.optionalKey(NonBlank),
  title: NonBlank.check(Schema.isMaxLength(120)),
  court: Schema.optionalKey(LoopCourt),
  lane: Schema.optionalKey(LoopLane),
  fulfillment: Schema.optionalKey(Schema.Boolean),
  blocking: Schema.optionalKey(Schema.Boolean),
  irreversible: Schema.optionalKey(Schema.Boolean),
  dueAt: Schema.optionalKey(Schema.NullOr(Timestamp)),
  objects: Schema.optionalKey(Schema.Array(NonBlank).check(Schema.isMaxLength(10))),
  probe: Schema.optionalKey(LoopProbeBinding),
  continuation: Schema.optionalKey(LoopContinuationInput),
  /** The line to say when the result lands, written while the context is fresh, so delivery costs 0 tokens. */
  askLine: Schema.optionalKey(NonBlank.check(Schema.isMaxLength(160))),
  options: Schema.optionalKey(LoopOptions),
})
export type CaptureLoopInput = typeof CaptureLoopInput.Type

export const CaptureLoopReceipt = Schema.Struct({
  loop: AttentionLoop,
  created: Schema.Boolean,
  /** `F-12` style handle shown in FOCUS.md and accepted by `loop_feedback`. */
  ref: Schema.NullOr(Schema.String),
  /** One line for the capsule: `已记下：<echo>`. */
  echo: NonBlank,
  probe: Schema.Struct({ status: Schema.Literals(['none', 'ok', 'failed']), summary: Schema.NullOr(Schema.String) }),
})
export type CaptureLoopReceipt = typeof CaptureLoopReceipt.Type

export const AttentionCardAction = Schema.Literals([...LoopFeedbackAction.literals, 'ack', 'reply'])
export type AttentionCardAction = typeof AttentionCardAction.Type

export const AttentionCardOption = Schema.Struct({
  id: NonBlank,
  label: NonBlank,
  action: AttentionCardAction,
  replyText: Schema.NullOr(Schema.String),
  until: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
export type AttentionCardOption = typeof AttentionCardOption.Type

/** Carried in a delivered message's `refs`; the web renders it as the single decision card. */
export const AttentionCardRef = Schema.Struct({
  kind: Schema.Literal('attention_card'),
  touchId: NonBlank,
  loopId: LoopId,
  moment: AttentionMoment,
  options: Schema.Array(AttentionCardOption).check(Schema.isMaxLength(3)),
  /** One line on what was silently crossed off since the last card. */
  receipt: Schema.NullOr(Schema.String),
  /** Eligible but not urgent enough for a card: shown as `另有 N 件不急`. */
  calmCount: Schema.Int,
  chained: Schema.Boolean,
  /** Proactive Prep: talking points / draft gathered read-only in the background. */
  prep: Schema.optionalKey(Schema.String),
})
export type AttentionCardRef = typeof AttentionCardRef.Type

/** Carried in the assistant reply's `refs` after `loop_capture`; the web renders the "记下了" capsule. */
export const LoopCaptureRef = Schema.Struct({
  kind: Schema.Literal('loop_capture'),
  loopId: LoopId,
  title: NonBlank,
  echo: NonBlank,
  created: Schema.Boolean,
})
export type LoopCaptureRef = typeof LoopCaptureRef.Type

/** An independent quiet note; earlier actionable bars carry options and share the same rendering contract. */
export const AttentionPsRef = Schema.Struct({
  kind: Schema.Literal('attention_ps'),
  touchId: NonBlank,
  loopId: LoopId,
  line: NonBlank,
  options: Schema.Array(AttentionCardOption).check(Schema.isMaxLength(3)),
  prep: Schema.optionalKey(Schema.String),
})
export type AttentionPsRef = typeof AttentionPsRef.Type

export const AttentionReceiptRef = Schema.Struct({
  kind: Schema.Literal('attention_receipt'),
  loopId: LoopId,
  title: NonBlank,
  summary: Schema.String,
  undoUntil: Schema.String,
})
export type AttentionReceiptRef = typeof AttentionReceiptRef.Type

/**
 * Exactly one operation per request: answer with an option, ask for the next card ("还有 N 件，接着来？"), or close the
 * whisper / P.S. / card without touching the loop (lowers that source's score). Decoded with excess properties
 * rejected, so a combination or an empty body is a 400.
 */
export const ReactAttentionTouchInput = Schema.Union([
  Schema.Struct({ optionId: NonBlank }),
  Schema.Struct({ next: Schema.Literal(true) }),
  Schema.Struct({ dismiss: Schema.Literal(true) }),
])
export type ReactAttentionTouchInput = typeof ReactAttentionTouchInput.Type

export const AttentionReactResult = Schema.Struct({
  touchId: NonBlank,
  reaction: Schema.NullOr(Schema.String),
  loop: Schema.NullOr(AttentionLoop),
  /** Eligible loops still waiting after this one; > 0 offers on-demand chaining. */
  remaining: Schema.Int,
  nextTouchId: Schema.NullOr(Schema.String),
  /**
   * Only for `next`: `delivered` (the card is `nextTouchId`), `busy` (the user is mid-turn; nothing was used up, ask
   * again once the turn is over) or `empty` (nothing needs a decision now).
   */
  nextStatus: Schema.NullOr(Schema.Literals(['delivered', 'busy', 'empty'])),
})
export type AttentionReactResult = typeof AttentionReactResult.Type

export const AttentionExposeResult = Schema.Struct({ touchId: NonBlank, exposedAt: Timestamp })
export type AttentionExposeResult = typeof AttentionExposeResult.Type

export const AttentionTrayItem = Schema.Struct({ loop: AttentionLoop, reasonCode: ReasonCode, sentence: NonBlank })
export type AttentionTrayItem = typeof AttentionTrayItem.Type

export const AttentionReceipt = Schema.Struct({ loop: AttentionLoop, undoUntil: Timestamp })
export type AttentionReceipt = typeof AttentionReceipt.Type

/** Where a live card sits: the main timeline, the Whisper Bar above the composer, or a P.S. under a reply. */
export const AttentionSurface = Schema.Literals(['main', 'whisper', 'ps'])
export type AttentionSurface = typeof AttentionSurface.Type

export const AttentionActiveCard = Schema.Struct({
  touchId: NonBlank, loopId: LoopId, title: NonBlank, moment: AttentionMoment, at: Timestamp,
  messageId: Schema.NullOr(Schema.String), exposedAt: Schema.NullOr(Timestamp), surface: AttentionSurface,
})
export type AttentionActiveCard = typeof AttentionActiveCard.Type

/** One Whisper Bar line: a shift-moment card that never enters the main timeline and never notifies. */
export const AttentionWhisper = Schema.Struct({
  touchId: NonBlank,
  loopId: LoopId,
  title: NonBlank,
  line: NonBlank,
  options: Schema.Array(AttentionCardOption).check(Schema.isMaxLength(3)),
  at: Timestamp,
  exposedAt: Schema.NullOr(Timestamp),
  prep: Schema.NullOr(Schema.String),
})
export type AttentionWhisper = typeof AttentionWhisper.Type

export const AttentionBudget = Schema.Struct({
  spentTokens: Schema.Int, tokenCap: Schema.Int, cardsToday: Schema.Int, dailyQuota: Schema.Int,
  /** Proactive Prep's share of `spentTokens` today and its own cap. */
  prepTokens: Schema.Int, prepCap: Schema.Int,
  continuationTokens: Schema.optionalKey(Schema.Int), continuationCap: Schema.optionalKey(Schema.NullOr(Schema.Int)),
})
export type AttentionBudget = typeof AttentionBudget.Type

/** One sentence of the habits notebook (手账); at most 20 rows, a pinned row is never overwritten by statistics. */
export const AttentionHabit = Schema.Struct({
  key: NonBlank,
  sentence: NonBlank,
  pinned: Schema.Boolean,
  /** Damiao changed something on its own (auto-quiet): tell the user once. */
  notice: Schema.Boolean,
  /** "Louder" is only ever proposed: the change applies on `[对]`. */
  proposal: Schema.Boolean,
  /** Hour carried by `window:*` rows (`[改]` edits it). */
  hour: Schema.NullOr(AttentionHour),
  updatedAt: Timestamp,
})
export type AttentionHabit = typeof AttentionHabit.Type

export const UpdateAttentionHabitInput = Schema.Struct({
  action: Schema.Literals(['confirm', 'reject', 'edit']),
  sentence: Schema.optionalKey(NonBlank.check(Schema.isMaxLength(80))),
  hour: Schema.optionalKey(AttentionHour),
})
export type UpdateAttentionHabitInput = typeof UpdateAttentionHabitInput.Type

export const AttentionHabitsResult = Schema.Struct({
  habits: Schema.Array(AttentionHabit),
  config: AttentionConfig,
})
export type AttentionHabitsResult = typeof AttentionHabitsResult.Type

/** A rule the user stated in conversation ("周末别提工作"); effective in the same turn and pinned. */
export const AttentionRuleInput = Schema.Struct({
  sentence: NonBlank.check(Schema.isMaxLength(80)),
  interruptLevel: Schema.optionalKey(Schema.Literals(['eager', 'normal', 'quiet'])),
  block: Schema.optionalKey(Schema.Struct({
    source: NonBlank.check(Schema.isMaxLength(120)),
    sender: Schema.optionalKey(NonBlank.check(Schema.isMaxLength(120))),
  })),
  arrivalHour: Schema.optionalKey(AttentionHour),
  wrapHour: Schema.optionalKey(AttentionHour),
  muteHours: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 72 }))),
  unmute: Schema.optionalKey(Schema.Boolean),
})
export type AttentionRuleInput = typeof AttentionRuleInput.Type

export const OnboardingCandidate = Schema.Struct({
  id: NonBlank,
  kind: Schema.Literals(['branch', 'review', 'calendar']),
  title: NonBlank,
  detail: Schema.String,
  at: Timestamp,
})
export type OnboardingCandidate = typeof OnboardingCandidate.Type

/** Day-1 invite; nothing local is scanned before `scanned` (the user said yes). */
export const AttentionOnboarding = Schema.Struct({
  /** `scanning`: the user said yes and the one local scan is running (or was cut short and is being settled). */
  status: Schema.Literals(['pending', 'declined', 'scanning', 'scanned', 'empty', 'confirmed']),
  candidates: Schema.Array(OnboardingCandidate).check(Schema.isMaxLength(3)),
  /** One silent line for the Live Desk (empty scan, no repos). */
  hint: Schema.NullOr(Schema.String),
})
export type AttentionOnboarding = typeof AttentionOnboarding.Type

export const AttentionOnboardingConsent = Schema.Struct({ consent: Schema.Boolean })
export type AttentionOnboardingConsent = typeof AttentionOnboardingConsent.Type

export const ConfirmOnboardingInput = Schema.Struct({
  candidateIds: Schema.Array(NonBlank).check(Schema.isMaxLength(3)),
})
export type ConfirmOnboardingInput = typeof ConfirmOnboardingInput.Type

/** The wrap receipt (0 tokens): what was captured and crossed off today, and tomorrow's first item. */
export const AttentionWrap = Schema.Struct({
  active: Schema.Boolean,
  captured: Schema.Int,
  autoClosed: Schema.Int,
  tomorrowFirst: Schema.NullOr(Schema.String),
  /** Friday only: "工作上的这 N 件我周一再提". */
  fridayPromise: Schema.NullOr(Schema.Struct({ count: Schema.Int, titles: Schema.Array(Schema.String) })),
  line: NonBlank,
})
export type AttentionWrap = typeof AttentionWrap.Type

export const AttentionPrep = Schema.Struct({ loopId: LoopId, text: NonBlank, at: Timestamp })
export type AttentionPrep = typeof AttentionPrep.Type

export const AttentionSilentCloseStatus = Schema.Struct({
  probe: SilentProbe,
  enabled: Schema.Boolean,
  /** Undone too often: the per-probe circuit breaker holds its silent closes back until the user resets it. */
  circuitOpen: Schema.Boolean,
})
export type AttentionSilentCloseStatus = typeof AttentionSilentCloseStatus.Type

export const AttentionInboundItem = Schema.Struct({
  loopId: LoopId,
  source: Schema.String,
  sourceUrl: Schema.optionalKey(Schema.NullOr(HttpUrl)),
  sourceLabel: Schema.String,
  sender: Schema.String,
  title: Schema.String,
  summary: Schema.String,
  askLine: Schema.String,
  urgent: Schema.Boolean,
  updatedAt: Schema.String,
  touchId: Schema.NullOr(Schema.String),
})
export type AttentionInboundItem = typeof AttentionInboundItem.Type

export const AttentionFilteredItem = Schema.Struct({
  touchId: NonBlank,
  id: NonBlank,
  source: Schema.String,
  threadId: Schema.String,
  threadTitle: Schema.NullOr(Schema.String),
  sender: Schema.String,
  summary: Schema.String,
  timestamp: Schema.String,
})
export type AttentionFilteredItem = typeof AttentionFilteredItem.Type

export const RescueAttentionInboundInput = Schema.Struct({ touchId: NonBlank, itemId: NonBlank })
export type RescueAttentionInboundInput = typeof RescueAttentionInboundInput.Type

export const DeskActivity = Schema.Struct({
  id: NonBlank,
  kind: Schema.Literals(['attached', 'receipt']),
  at: Timestamp,
  title: NonBlank,
  summary: Schema.String,
})
export type DeskActivity = typeof DeskActivity.Type

export const AttentionLedger = Schema.Struct({
  desk: Schema.optionalKey(Schema.Struct({
    worldFacts: Schema.Array(WorldFact),
    candidates: Schema.Array(AttentionInboundItem),
    activity: Schema.Array(DeskActivity),
    filtered: Schema.Array(AttentionFilteredItem),
    dayStart: Timestamp,
  })),
  unjudged: Schema.optionalKey(Schema.Array(Schema.Struct({
    unitId: Schema.String, source: Schema.String, sender: Schema.String,
    quote: Schema.String, directed: Schema.Boolean, timestamp: Schema.String,
  }))),
  inbound: Schema.Array(AttentionInboundItem),
  filteredLowNoise: Schema.Array(AttentionFilteredItem),
  items: Schema.Array(AttentionLoop),
  goals: Schema.Array(FocusGoal),
  /** Open loops, most recently changed first. */
  active: Schema.Array(AttentionLoop),
  /** Calm Tray: eligible or progressing, but not worth an interruption now. */
  tray: Schema.Array(AttentionTrayItem),
  presumedDone: Schema.Array(AttentionLoop),
  /** Silently crossed off within the 7-day undo window. */
  receipts: Schema.Array(AttentionReceipt),
  cards: Schema.Array(AttentionActiveCard),
  budget: AttentionBudget,
  today: Schema.Struct({ captured: Schema.Int, closed: Schema.Int, nextUp: Schema.NullOr(Schema.String) }),
  whisper: Schema.Array(AttentionWhisper),
  habits: Schema.Array(AttentionHabit),
  onboarding: AttentionOnboarding,
  wrap: AttentionWrap,
  preps: Schema.Array(AttentionPrep),
  silentClose: Schema.Array(AttentionSilentCloseStatus),
})
export type AttentionLedger = typeof AttentionLedger.Type

export const AttentionExplanation = Schema.Struct({
  loopId: LoopId,
  title: NonBlank,
  state: LoopState,
  reasonCodes: Schema.Array(ReasonCode),
  sentences: Schema.Array(NonBlank),
  lastTouchAt: Schema.NullOr(Timestamp),
})
export type AttentionExplanation = typeof AttentionExplanation.Type

export const AttentionLogLimit = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))

export const AttentionLogEntry = Schema.Struct({
  id: NonBlank,
  createdAt: Timestamp,
  kind: Schema.Literals(['reminded', 'later', 'completed', 'reviewed', 'prepared', 'held']),
  sourceLabel: Schema.optionalKey(NonBlank),
  title: Schema.NullOr(NonBlank),
  reason: NonBlank,
})
export type AttentionLogEntry = typeof AttentionLogEntry.Type

export const AttentionLogs = Schema.Struct({ items: Schema.Array(AttentionLogEntry) })
export type AttentionLogs = typeof AttentionLogs.Type
