import { createHash } from 'node:crypto'
import {
  ValidationError,
  type EvidenceLevel, type EvidenceVerdict, type LoopClosedBy, type LoopCloseBy, type LoopCourt,
  type LoopLane, type LoopState, type LoopTrust, type ProbeKind, type ProbeStatus, type ReasonCode, type WorkLane,
} from '@damiao/contracts'
import { validateReadOnlyRecheckCommand } from '../brain/command-guards.js'
import { calendarProbeKind, jiraProbeKind, silentProbeKinds } from './probes/kinds.js'

export { safeHttpUrl } from '../../platform/safe-http-url.js'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
export const MIN_VERIFY_MS = 5 * MINUTE
export const MAX_VERIFY_MS = DAY
export const PROBE_BROKEN_AFTER_FAILURES = 3
export const UNDO_WINDOW_MS = 7 * DAY
export const DEFAULT_DAILY_TOKEN_CAP = 1_000_000
export const DEFAULT_ARRIVAL_HOUR = 10
export const DEFAULT_WRAP_HOUR = 18
/** Proactive Prep: per-run ceiling, default daily sub-bucket, and the share of the total cap where prep stops. */
export const PREP_MAX_TOKENS = 8_000
export const DEFAULT_PREP_DAILY_CAP = 20_000
export const PREP_STOP_RATIO = 0.7
export const DEFAULT_CONTINUATION_DAILY_CAP = 500_000
export const CONTINUATION_MAX_TOKENS = 200_000
export const CONTINUATION_MAX_HOP_MS = 10 * 60_000
export const LOGICAL_DAY_ANCHOR_MINUTES = 240

export const digestOf = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16)

// --- Closed probe set ---------------------------------------------------------------------------------------------

export const PROBE_MAX_LEVEL: Record<ProbeKind, EvidenceLevel> = {
  gh_pr: 3, gh_ci: 3, jira: 3, git_ref: 3, calendar: 3, file: 3, slack_thread: 2, shell_ro: 2,
}
/** Flapping states only count as E3 `done` after two consecutive identical observations. */
const VOLATILE_PROBES: ReadonlySet<ProbeKind> = new Set(['gh_ci'])

export type ProbeArgs =
  | { readonly kind: 'gh_pr' | 'gh_ci'; readonly repo: string; readonly number: number }
  | { readonly kind: typeof jiraProbeKind; readonly key: string }
  | {
    readonly kind: 'git_ref'; readonly repo: string; readonly ref: string; readonly into: string
    /** The commit seen integrated (written back by the probe), so a branch that moves on or is deleted keeps its identity. */
    readonly pinned?: string
  }
  | { readonly kind: typeof calendarProbeKind; readonly endsAt: string }
  | { readonly kind: 'file'; readonly path: string; readonly contains?: string }
  | { readonly kind: 'slack_thread'; readonly channel: string; readonly threadTs: string }
  | { readonly kind: 'shell_ro'; readonly command: string; readonly cwd?: string; readonly expect?: string }

const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9_.-]{1,100}$/
const JIRA_KEY = /^[A-Z][A-Z0-9_]{0,31}-\d{1,10}$/
const GIT_REF = /^(?!-)[A-Za-z0-9._/-]{1,200}$/
const GIT_OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/

function text(raw: Record<string, unknown>, key: string, pattern?: RegExp): string {
  const value = raw[key]
  if (typeof value !== 'string' || !value.trim() || (pattern && !pattern.test(value.trim()))) {
    throw new ValidationError({ message: `探针参数 ${key} 无效` })
  }
  return value.trim()
}

/** Typed validation of a probe's arguments; anything outside the closed shapes is rejected. */
export function parseProbeArgs(kind: ProbeKind, input: unknown): ProbeArgs {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  switch (kind) {
    case 'gh_pr':
    case 'gh_ci': {
      const number = raw.number
      if (!Number.isSafeInteger(number) || (number as number) <= 0) throw new ValidationError({ message: '探针参数 number 无效' })
      return { kind, repo: text(raw, 'repo', REPO), number: number as number }
    }
    case jiraProbeKind:
      return { kind, key: text(raw, 'key', JIRA_KEY) }
    case 'git_ref':
      return {
        kind, repo: text(raw, 'repo', /^\//), ref: text(raw, 'ref', GIT_REF), into: text(raw, 'into', GIT_REF),
        ...(typeof raw.pinned === 'string' && GIT_OID.test(raw.pinned) ? { pinned: raw.pinned } : {}),
      }
    case calendarProbeKind: {
      const endsAt = text(raw, 'endsAt')
      if (Number.isNaN(Date.parse(endsAt))) throw new ValidationError({ message: '探针参数 endsAt 无效' })
      return { kind, endsAt: new Date(endsAt).toISOString() }
    }
    case 'file':
      return { kind, path: text(raw, 'path', /^\//), ...(typeof raw.contains === 'string' && raw.contains ? { contains: raw.contains } : {}) }
    case 'slack_thread':
      return { kind, channel: text(raw, 'channel'), threadTs: text(raw, 'threadTs', /^\d+(?:\.\d+)?$/) }
    case 'shell_ro': {
      const command = validateReadOnlyRecheckCommand(typeof raw.command === 'string' ? raw.command : '')
      const expect = typeof raw.expect === 'string' && raw.expect ? raw.expect : undefined
      if (expect) {
        try { new RegExp(expect) } catch { throw new ValidationError({ message: '探针参数 expect 不是有效的正则' }) }
      }
      return { kind, command, ...(typeof raw.cwd === 'string' && raw.cwd.startsWith('/') ? { cwd: raw.cwd } : {}), ...(expect ? { expect } : {}) }
    }
  }
}

/** The one object a probe observes; evidence only means "done" for a loop when it is about this exact key. */
export function probeTargetKey(args: ProbeArgs): string {
  switch (args.kind) {
    case 'gh_pr': return `gh:pr:${args.repo}#${args.number}`.toLowerCase()
    case 'gh_ci': return `gh:ci:${args.repo}#${args.number}`.toLowerCase()
    case jiraProbeKind: return `${jiraProbeKind}:${args.key}`.toLowerCase()
    case 'git_ref': return `git:ref:${args.repo}@${args.ref}`.toLowerCase()
    case calendarProbeKind: return `${calendarProbeKind}:${args.endsAt}`.toLowerCase()
    case 'file': return `file:${args.path}`.toLowerCase()
    case 'slack_thread': return `slack:${args.channel}:${args.threadTs}`.toLowerCase()
    case 'shell_ro': return `shell:${digestOf(args.command)}`
  }
}

export interface Observation {
  readonly objectKey: string
  readonly probe: string
  readonly level: EvidenceLevel
  readonly verdict: EvidenceVerdict
  readonly actorIsSelf: boolean
  readonly summary: string
  /** Digest of the raw external state, so two identical reads compare equal. */
  readonly digest: string
  readonly observedAt: string
  readonly court?: LoopCourt
  /** The source says the current waiting state may correct an initial role mistake, not an actual handoff. */
  readonly initialMisclassification?: boolean
  readonly url?: string | null
  /** git_ref only: the commit seen integrated, kept on the probe as its durable identity. */
  readonly pin?: string
}

/**
 * Caps a probe's claim to its kind's ceiling, holds a first flapping `done` back as progress until it repeats at a
 * later time, turns
 * a previously done object that reads open again into counter-evidence, and a changed but still open state into
 * progress.
 */
export function confirmObservation(
  kind: ProbeKind,
  previous: { readonly verdict: EvidenceVerdict; readonly digest: string; readonly observedAt?: string } | null,
  next: Observation,
): Observation {
  const level = Math.min(next.level, PROBE_MAX_LEVEL[kind]) as EvidenceLevel
  if (previous?.verdict === 'done' && (next.verdict === 'open' || next.verdict === 'progressed')) return { ...next, level, verdict: 'reopened' }
  const later = previous?.observedAt === undefined || Date.parse(next.observedAt) > Date.parse(previous.observedAt)
  if (VOLATILE_PROBES.has(kind) && next.verdict === 'done' && (previous?.digest !== next.digest || !later)) {
    return { ...next, level, verdict: 'progressed', summary: `${next.summary}（待再次确认）` }
  }
  if (previous && next.verdict === 'open' && previous.digest !== next.digest) return { ...next, level, verdict: 'progressed' }
  return { ...next, level }
}

// --- E0-E3 closing matrix -----------------------------------------------------------------------------------------

export interface ClosureLoop {
  readonly title: string
  readonly state: LoopState
  readonly closeBy: LoopCloseBy
  readonly probeKind: ProbeKind | null
  readonly probeTargetKey: string | null
  /** The user asked to be told: the result is delivered first and only then crossed off. */
  readonly fulfillment: boolean
}

export interface ClosureOutcome {
  readonly state: LoopState
  readonly closedBy: LoopClosedBy | null
  readonly note: string | null
  readonly reason: ReasonCode
  /** A self-made E3 close is a shift breakpoint, never something to report back. */
  readonly shift: boolean
}

/** Probe kinds that may automatically close a loop when their settings allow it. */
export const P3_SILENT_PROBES = silentProbeKinds

const defaultSilentProbes: ReadonlySet<ProbeKind> = new Set(P3_SILENT_PROBES)

export function applyClosureMatrix(
  loop: ClosureLoop,
  evidence: Observation,
  circuitOpen: boolean,
  silentProbes = defaultSilentProbes,
): ClosureOutcome {
  const keep = (reason: ReasonCode): ClosureOutcome => ({ state: loop.state, closedBy: null, note: null, reason, shift: false })
  if (evidence.verdict === 'reopened' && evidence.level >= 2) {
    if (loop.state !== 'soft_closed' && loop.state !== 'presumed_done') return keep('progressed')
    return {
      state: 'open', closedBy: null, reason: 'reopened', shift: false,
      note: `「${loop.title}」之前标为已完成，现在有新变化（${evidence.summary}），已恢复跟进。`,
    }
  }
  if (evidence.level <= 1) return keep('noted')
  if (loop.state !== 'open' && loop.state !== 'presumed_done') return keep('noted')
  if (evidence.verdict !== 'done') return keep(evidence.verdict === 'progressed' ? 'progressed' : 'noted')
  const equivalent = (evidence.probe === loop.probeKind || evidence.probe === 'sensor_fact') && evidence.objectKey === loop.probeTargetKey
  if (!equivalent) return keep('progressed')
  if (evidence.level === 3 && evidence.actorIsSelf) {
    return circuitOpen
      ? { state: 'presumed_done', closedBy: null, note: null, reason: 'circuit_open', shift: true }
      : { state: 'soft_closed', closedBy: 'self', note: evidence.summary, reason: 'self_closed', shift: true }
  }
  if (evidence.level === 3 && loop.fulfillment) return { state: 'open', closedBy: null, note: null, reason: 'tier0_fulfillment', shift: false }
  if (evidence.level === 3 && loop.closeBy === 'evidence') {
    if (circuitOpen) return { state: 'presumed_done', closedBy: null, note: null, reason: 'circuit_open', shift: false }
    if (!loop.probeKind || !silentProbes.has(loop.probeKind)) {
      return { state: 'presumed_done', closedBy: null, note: evidence.summary, reason: 'silent_scope', shift: false }
    }
    return { state: 'soft_closed', closedBy: 'evidence', note: evidence.summary, reason: 'silent_closed', shift: false }
  }
  if (loop.state === 'presumed_done') return keep('presumed_done')
  return { state: 'presumed_done', closedBy: null, note: null, reason: 'presumed_done', shift: false }
}

// --- The single clock ---------------------------------------------------------------------------------------------

export const verifyDelayMs = (baseMs: number, runs: number) =>
  Math.min(MAX_VERIFY_MS, Math.max(MIN_VERIFY_MS, baseMs * 2 ** Math.min(runs, 32)))

export interface ProbeSchedule {
  readonly unchangedRuns: number
  readonly failures: number
  readonly status: ProbeStatus
  readonly nextVerifyAt: string | null
}

export function afterProbeRun(
  previous: { readonly unchangedRuns: number; readonly failures: number },
  result: { readonly ok: true; readonly changed: boolean } | { readonly ok: false },
  now: Date,
  baseMs = MIN_VERIFY_MS,
): ProbeSchedule {
  if (!result.ok) {
    const failures = previous.failures + 1
    if (failures >= PROBE_BROKEN_AFTER_FAILURES) return { unchangedRuns: previous.unchangedRuns, failures, status: 'broken', nextVerifyAt: null }
    return { unchangedRuns: previous.unchangedRuns, failures, status: 'ok', nextVerifyAt: new Date(now.getTime() + verifyDelayMs(baseMs, failures)).toISOString() }
  }
  const unchangedRuns = result.changed ? 0 : previous.unchangedRuns + 1
  return { unchangedRuns, failures: 0, status: 'ok', nextVerifyAt: new Date(now.getTime() + verifyDelayMs(baseMs, unchangedRuns)).toISOString() }
}
const isWeekend = (at: Date) => at.getDay() === 0 || at.getDay() === 6
export const rhythmLane = (lane: LoopLane): WorkLane => lane === 'personal' ? 'personal' : 'work'

/** Local calendar date of the logical day, which turns over at 04:00. */
export function logicalDay(at: Date): string {
  const beforeAnchor = at.getHours() * 60 + at.getMinutes() < LOGICAL_DAY_ANCHOR_MINUTES
  const shifted = new Date(at.getFullYear(), at.getMonth(), at.getDate() - Number(beforeAnchor), 12)
  return `${shifted.getFullYear()}-${String(shifted.getMonth() + 1).padStart(2, '0')}-${String(shifted.getDate()).padStart(2, '0')}`
}

/** Local wall-clock boundaries, so the day still turns over at 04:00 when the UTC offset changes. */
export function logicalDayBounds(now: Date): [string, string] {
  const [year, month, day] = logicalDay(now).split('-').map(Number)
  const boundary = (offset: number) => new Date(year!, month! - 1, day! + offset, 0, LOGICAL_DAY_ANCHOR_MINUTES).toISOString()
  return [boundary(0), boundary(1)]
}

/** Rest time pauses routine polling: nights for everyone, weekends for work items. */
export function inRestWindow(now: Date, lane: LoopLane): boolean {
  return now.getHours() >= 23 || now.getHours() < 7 || (rhythmLane(lane) === 'work' && isWeekend(now))
}

/** The next time the user shows up in this lane: work only on weekdays. */
export function nextArrival(now: Date, lane: LoopLane, arrivalHour = DEFAULT_ARRIVAL_HOUR): Date {
  for (let offset = 0; offset < 8; offset++) {
    const candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, arrivalHour)
    if (candidate > now && (rhythmLane(lane) === 'personal' || !isWeekend(candidate))) return candidate
  }
  return new Date(now.getTime() + DAY)
}

/** The wrap window: weekdays, the two hours from the learned (or default) wrap hour. */
export function inWrapWindow(now: Date, wrapHour = DEFAULT_WRAP_HOUR): boolean {
  if (isWeekend(now)) return false
  const hour = now.getHours()
  return hour >= wrapHour && hour < wrapHour + 2
}

const GOODBYE = /(下班|收工|撤了|先撤|明天见|明儿见|今天就到这|今天先这样|拜拜|good ?night|signing off|calling it a day)/i
/** The user signalled the day is over. */
export const saidGoodbye = (text: string) => GOODBYE.test(text)

/** A completed phase can free the user's hands without ending the day. */
export const saidPhaseDone = (text: string) => /^(?:这(?:一)?(?:轮|步|段|个阶段)(?:先)?(?:完成了|结束了|到这(?:里|儿)?|告一段落)|先到这(?:里|儿)?|that(?:'s| is) (?:it|done) for this (?:step|phase))[。.!！\s]*$/iu.test(text.trim())

export interface Rhythm {
  readonly arrivalHour: number
  readonly wrapHour: number
  readonly days: number
}

const median = (values: readonly number[]) => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor((sorted.length - 1) / 2)]!
}

/**
 * Day-1 rhythm from 60 days of local commit times: the median first and last commit hour over weekday logical days.
 * Fewer than five working days says nothing, so nothing is guessed.
 */
export function bootstrapRhythm(commits: readonly Date[]): Rhythm | null {
  const days = new Map<string, { first: number; last: number }>()
  for (const at of commits) {
    if (Number.isNaN(at.getTime())) continue
    const day = logicalDay(at)
    if (isWeekend(new Date(`${day}T12:00:00`))) continue
    // Hours of the logical day: 04:00 is 4, 01:30 the next morning is 25.5.
    const minutes = at.getHours() * 60 + at.getMinutes()
    const hour = minutes / 60 + (minutes < LOGICAL_DAY_ANCHOR_MINUTES ? 24 : 0)
    const entry = days.get(day)
    days.set(day, entry ? { first: Math.min(entry.first, hour), last: Math.max(entry.last, hour) } : { first: hour, last: hour })
  }
  if (days.size < 5) return null
  const entries = [...days.values()]
  return {
    arrivalHour: Math.floor(median(entries.map((d) => d.first))) % 24,
    wrapHour: Math.floor(median(entries.map((d) => d.last))) % 24,
    days: days.size,
  }
}

export interface WrapFacts {
  readonly captured: number
  readonly autoClosed: number
  readonly tomorrowFirst: string | null
  /** Friday only: the open work items promised back on Monday. */
  readonly fridayCount: number | null
}

/** The 0-token wrap receipt; on Friday it promises the open work items back on Monday. */
export function wrapLine(facts: WrapFacts): string {
  const head = `今天新增 ${facts.captured} 件、自动完成 ${facts.autoClosed} 件`
  const tomorrow = facts.tomorrowFirst ? `；明早优先看「${facts.tomorrowFirst}」` : '；明早暂时没有急着处理的事'
  const friday = facts.fridayCount ? `。工作上的这 ${facts.fridayCount} 件周一再提醒你` : ''
  return `${head}${tomorrow}${friday}。`
}

export const sensorKey = (source: string) => `sensor:${encodeURIComponent(source)}`.toLowerCase()
export const senderKey = (source: string, sender: string) => `sender:${encodeURIComponent(source)}:${encodeURIComponent(sender)}`.toLowerCase()
export const threadKey = (source: string, threadId: string) => `${sensorKey(source)}:${encodeURIComponent(threadId)}`

const LEDGER_METADATA_KEY = /^(?:sensor|sender|thread):/i
const VALID_ENTITY_KEY = /^[a-z][\w-]*:.*[^:\s]$/i
/** Pure ledger-internal metadata keys (`sensor:*`, `sender:*`, `thread:*`) and empty-id keys are not business entities. */
export const isEntityObjectKey = (key: string): boolean => {
  const value = key.trim()
  return VALID_ENTITY_KEY.test(value) && !LEDGER_METADATA_KEY.test(value)
}

export interface LoopView {
  readonly id: string
  readonly sourceKey?: string | null
  readonly title: string
  readonly court: LoopCourt
  readonly lane: LoopLane
  readonly projectKey: string | null
  readonly trust: LoopTrust
  readonly engagedAt: string | null
  readonly fulfillment: boolean
  readonly blocking: boolean
  readonly state: LoopState
  readonly dueAt: string | null
  readonly leadHours: number
  readonly askLine: string | null
  /** Evidence digest the draft was written against; a draft only stands while the evidence is unchanged. */
  readonly askDigest?: string | null
  readonly lastTouchedAt: string | null
  readonly surfaceAfter: string | null
  readonly createdAt: string
  /** Newest evidence about the loop and newest first-hand, non-self evidence of a real change. */
  readonly evidenceDigest: string | null
  readonly externalDeltaAt: string | null
  /** Newest first-hand E3 `done` by someone else: the only thing that counts as a promised result. */
  readonly resultAt: string | null
  /** What the assistant last shared with the user. */
  readonly toldDigest: string | null
  readonly toldAt: string | null
  /** True when the last live reminder card has neither a button reaction nor a subsequent reply/touch. */
  readonly toldUnanswered?: boolean
  /** Activity-aware waiting from the ledger; without it waiting falls back to the lane's calendar days. */
  readonly waitedWorkUnits?: number | null
}

/** Waiting restarts whenever the loop is created, touched or told. */
export const waitingSince = (loop: Pick<LoopView, 'createdAt' | 'toldAt' | 'lastTouchedAt'>) => [loop.createdAt, loop.toldAt, loop.lastTouchedAt]
  .filter((value): value is string => value !== null).reduce((a, b) => (Date.parse(a) > Date.parse(b) ? a : b))

// --- One decision per breakpoint ----------------------------------------------------------------------------------

export interface CandidateTrace {
  readonly loopId: string
  readonly tier: number | null
  readonly score: number
  readonly excluded: ReasonCode | null
}

// --- 0-token explanations -----------------------------------------------------------------------------------------

const SENTENCES: Record<ReasonCode, string> = {
  continuation_running: '只读探针已唤醒后台核实。',
  continuation_waiting: '已记录本轮进度，等待下一次核实。',
  continuation_done: '后台已核实完成。',
  continuation_escalated: '后台核实已暂停，需要你查看。',
  continuation_limit: '后台核实已达到轮数或时长上限。',
  continuation_budget_stopped: '后台核实已达到用量上限。',
  tier0_fulfillment: '你之前让我盯着这件事，现在有结果了。',
  tier1_deadline: '快到截止时间了，提前提醒你一下。',
  tier2_blocking: '这件事卡着后续进度，越早确认越省事。',
  tier3_your_court: '这件事搁置了一阵，怕你忙忘顺手提醒一下。',
  nudge_them: '等对方已经超过 2 个工作日，看看要不要催一下。',
  starvation_boost: '这件事等了超过 3 个工作日，所以优先提上来给你看。',
  same_project: '和你刚在忙的是同一个项目，顺手一起看。',
  jit_verified: '刚查过最新状态，这件事还没结束。',
  rendered_from_draft: '沿用之前记下的提醒说明。',
  rendered_from_template: '按默认提醒文案整理。',
  not_open: '这件事已经不在跟进中了。',
  not_your_court: '这件事目前在等对方或等时间，暂时不需要你动手。',
  nothing_new: '和上次一样，暂时还没有新进展。',
  snoozed: '你之前让我晚点再提，还没到时间。',
  just_touched: '12 小时内刚聊过这件事，之后也没有新进展。',
  other_lane: '这件事不属于你当前所处的时段（工作或生活）。',
  unclaimed_inference: '这是顺手识别出来的事项，还没经过你确认。',
  progress_only: '有新进展，但暂时不需要你处理，先放在稍后列表里。',
  outranked: '有更要紧的事排在前面，一次只提醒一件。',
  not_urgent: '现在这个时段只提醒紧急或快到期的事，这条先不打扰。',
  budget_shift_tray: '当前额度偏紧，这条先放进稍后列表，不主动打扰。',
  budget_exhausted_tray: '今天的智能额度已用完，非紧急事项先放进稍后列表。',
  budget_prep_stopped: '当前额度偏紧，已暂停提前整理要点。',
  silent_closed: '查到已经完成了，帮你自动标为已完成（7 天内可撤销）。',
  self_closed: '查到是你自己刚完成的，已自动标为已完成，不再打扰。',
  presumed_done: '看起来大概率已完成，先暂停提醒，等你抽空确认。',
  progressed: '有新进展，但还没彻底结束，继续留着跟进。',
  noted: '已记录最新进展，状态保持不变。',
  reopened: '之前标为完成的事出现了新变化，已自动恢复跟进。',
  circuit_open: '你之前撤销过这类自动完成，所以这次先暂停提醒，等你手动确认。',
  probe_broken: '自动查状态连续失败了 3 次，先暂停检查，方便时看一眼。',
  probe_dry_run_failed: '目前没法自动核实结果，之后由你确认是否完成。',
  jit_closed: '刚查过发现已经完成了，直接帮你标为已完成。',
  jit_court_moved: '最新状态显示这件事暂时不需要你处理。',
  jit_unverified: '刚才没查到最新状态，先放在稍后列表里，不贸然打扰。',
  rendered_by_llm: '根据最新进展重新整理了提醒文案。',
  quota_tray: '今天主动提醒的次数已用完，这件事先放在稍后列表。',
  render_failed_tray: '提醒文案暂时未能生成，这条先放进稍后列表。',
  on_demand: '你点了继续看下一条，不占今天的提醒次数。',
  defer_escalated: '已经延后过两次了，方便直接选「这周办」「以后再说」或「不再跟进」。',
  silent_scope: '查到可能已完成，但这类型暂不自动关闭，先暂停提醒等你确认。',
  foreground_busy: '刚才你正在忙着聊天，等这一轮说完再提醒你。',
  shift_tray: '先放在稍后列表里，不打断当前对话。',
  shift_whisper: '趁你刚告一段落，发在对话里顺手提醒一下，不会弹窗打扰。',
  ps_attached: '聊完顺手在回复下面加了一句 P.S.，不额外发提醒。',
  arrival_aligned: '在你回来时，随主对话的回复交代了需要留意的事。',
  wrap_prompted: '在收口时，随主对话的回复提了需要确认的事。',
  stale_return_reminded: '这件事有新进展后一直没顾上看，已发过一条提醒。',
  llm_skipped_in_turn: '这件事和刚聊的内容或正在推进的工作重合，本轮先不重复提醒。',
  moment_off_tray: '你关掉了这个时段的提醒，先放在稍后列表。',
  muted_tray: '目前处于静音时段，只提醒你明确交代的事和紧急到期项。',
  cooldown_tray: '半小时内刚提醒过一条，这条先放稍后列表。',
  source_quiet_tray: '你最近几次都关掉了这类来源的提醒，先不再主动弹出。',
  prep_ready: '快到处理时间了，已提前把相关要点整理在手边。',
  prep_failed: '这次没能提前整理出要点，不影响正常提醒。',
  tray_pull: '你主动从稍后列表点开了它，以后这类事会更早提醒你。',
  missed_mention: '你主动问起了这件事，以后这类事会更早提醒你。',
  auto_quieted: '这个时段的提醒连续几次都没被点开，已自动调安静。',
  louder_proposed: '看你几次想更早收到提醒，建议每天多开放一次主动提醒（点确认才生效）。',
}

/** Pure internal rendering/budget mechanics hidden from user-facing explanation lists whenever meaningful reasons exist. */
const INTERNAL_EXPLANATION_CODES: ReadonlySet<ReasonCode> = new Set([
  'rendered_from_draft',
  'rendered_from_template',
  'rendered_by_llm',
  'budget_shift_tray',
  'budget_exhausted_tray',
  'budget_prep_stopped',
  'prep_failed',
  'render_failed_tray',
])

export const explainReason = (code: ReasonCode) => SENTENCES[code]
export const explainReasons = (codes: readonly ReasonCode[]) => {
  const unique = [...new Set(codes)]
  const visible = unique.filter((code) => !INTERNAL_EXPLANATION_CODES.has(code))
  return (visible.length > 0 ? visible : unique).map(explainReason)
}
