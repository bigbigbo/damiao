import type { LoopCloseBy, LoopCourt, LoopLane, LoopTrust, ProbeKind } from '@damiao/contracts'
import type { ParsedFocusDocument, ParsedFocusItem } from '../brain/focus-store.js'
import { digestOf, parseProbeArgs, probeTargetKey, type ProbeArgs } from './domain.js'

export interface LoopDraft {
  readonly sourceKey: string
  readonly title: string
  readonly court: LoopCourt
  readonly closeBy: LoopCloseBy
  readonly probe: ProbeArgs | null
  readonly lane: LoopLane
  readonly projectKey: string | null
  readonly trust: LoopTrust
  readonly fulfillment: boolean
  readonly blocking: boolean
  readonly state: 'open' | 'closed'
  readonly dueAt: string | null
  readonly surfaceAfter: string | null
  readonly deferCount: number
  readonly preAuthorized: string | null
  readonly closeNote: string | null
  readonly objectKeys: readonly string[]
}

/** Exactly one PR URL and nothing after it but its own path, query or fragment; never a run of several URLs. */
const GH_PR_URL = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:[/?#][\w\-.~/?#=&%+]*)?\.?$/i
const GH_PR_REF = /^(?:(?:gh|github):)?(?:pr:)?([\w.-]+\/[\w.-]+)#(\d+)$/i
const JIRA = /^(?:jira:)?(?:https?:\/\/\S+\/browse\/)?([A-Z][A-Z0-9]{0,9}-\d{1,7})$/i

/** Canonical lower-case object key: `gh:pr:org/repo#91`, `jira:demo-101`, `repo:/path`, `branch:feat`... */
export function normalizeObjectKey(raw: string): string | null {
  const value = raw.trim().replace(/^`|`$/g, '').replace(/\s+/g, '')
  if (!value) return null
  const url = GH_PR_URL.exec(value)
  if (url) return `gh:pr:${url[1]}#${url[2]}`.toLowerCase()
  const ci = /^gh:ci:([\w.-]+\/[\w.-]+)#(\d+)$/i.exec(value)
  if (ci) return `gh:ci:${ci[1]}#${ci[2]}`.toLowerCase()
  const pr = GH_PR_REF.exec(value)
  if (pr) return `gh:pr:${pr[1]}#${pr[2]}`.toLowerCase()
  const jira = JIRA.exec(value)
  if (jira) return `jira:${jira[1]}`.toLowerCase()
  return /^[a-z][\w-]*:.*[^:\s]$/i.test(value) ? value.toLowerCase() : null
}

/** Object references a done-when may name: PR URLs (ending at any separator or the next URL), `owner/repo#N`, bare `#N` and Jira keys. */
const DONE_WHEN_REF = /https?:\/\/(?:(?!https?:\/\/)[\w\-.~/?#=&%+:@])+|[\w.-]+\/[\w.-]+#\d+|#\d+|\b[a-z][a-z0-9]{0,9}-\d{1,7}\b/gi
/** Filler words; what remains of a done-when without its references must be nothing but the probe's own terminal state. */
const DONE_WHEN_FILLER = new RegExp([
  String.raw`\b(?:the|pr|pull\s*request|ci|checks?|ticket|issue|is|gets?|all)\b`,
  '这个', '该', '对应的?', '工单', '状态[为是]?', '全部', '都', '已经?', '被', '了', '即可', '就算', '就行', '算完成?',
  String.raw`[\s,，。.!！:：、()（）\x60'"]`,
].join('|'), 'gi')
const MERGED_ONLY = new Set(['合并', '合入', '合并完成', '合入完成', 'merge', 'merged'])
const CI_GREEN_ONLY = new Set(['过', '通过', '绿', '变绿', '全绿', 'green', 'pass', 'passed', 'passes', 'passing'])
const TICKET_DONE_ONLY = new Set(['完成', '关闭', '关单', '解决', 'done', 'closed', 'resolved'])
const literally = (doneWhen: string, terminal: ReadonlySet<string>) =>
  terminal.has(doneWhen.toLowerCase().replace(DONE_WHEN_REF, '').replace(DONE_WHEN_FILLER, ''))
const FULFILLMENT = /叫我|告诉我|通知我|提醒我|好了.{0,6}说/
const BLOCKING = /卡着|阻塞|blocking|blocked|等我(?:确认|拍板|回复|决定)/i
const PERSONAL = /个人|家里|生活|personal/i

function objectsOf(item: ParsedFocusItem): string[] {
  const keys = new Set(item.objects.map(normalizeObjectKey).filter((key): key is string => key !== null))
  const repo = [...keys].find((key) => key.startsWith('repo:'))
  const branch = [...keys].find((key) => key.startsWith('branch:'))
  if (repo && branch) keys.add(`git:ref:${repo.slice(5)}@${branch.slice(7)}`)
  return [...keys].sort()
}

const ghTarget = (key: string) => /^gh:(?:pr|ci):([^#]+)#(\d+)$/.exec(key)
/** Linked GitHub targets as `owner/repo#N`, from PR keys and optionally CI keys. */
const ghTargets = (keys: readonly string[], withCi: boolean) => [...new Set(keys.flatMap((key) => {
  const match = /^gh:(pr|ci):(.+#\d+)$/.exec(key)
  return match && (match[1] === 'pr' || withCi) ? [match[2]!] : []
}))]

/** The linked target one done-when reference names; a bare `#N` must name exactly one linked PR. */
function resolveRef(ref: string, keys: readonly string[]): string | null {
  const linked = ghTargets(keys, true)
  if (ref.startsWith('#')) {
    const matches = linked.filter((target) => target.endsWith(ref))
    return matches.length === 1 ? matches[0]! : null
  }
  const key = normalizeObjectKey(ref)
  if (key?.startsWith('jira:')) return keys.includes(key) ? key : null
  const gh = key ? /^gh:(?:pr|ci):(.+#\d+)$/.exec(key) : null
  return gh && linked.includes(gh[1]!) ? gh[1]! : null
}

/**
 * A probe defines how the loop closes only when the done-when is literally that probe's terminal state and nothing
 * after it ("PR 合并后发布到生产" is not), on one unambiguous target: the single object it names, or the only linked
 * object of that kind. Anything else keeps the objects linked for progress and the user closes it. A legacy recheck
 * command never becomes an unattended probe.
 */
function definingProbe(item: ParsedFocusItem, keys: readonly string[]): { probe: ProbeArgs | null; closeBy: LoopCloseBy } {
  const make = (kind: ProbeKind, args: unknown) => {
    try { return parseProbeArgs(kind, args) } catch { return null }
  }
  const evidence = (probe: ProbeArgs | null) => ({ probe, closeBy: probe ? 'evidence' as const : 'you' as const })
  const named = new Set((item.doneWhen.match(DONE_WHEN_REF) ?? []).map((ref) => resolveRef(ref, keys)))
  if (named.has(null) || named.size > 1) return evidence(null)
  const [target] = named as Set<string>
  const only = (candidates: readonly string[]) => (target !== undefined
    ? (candidates.includes(target) ? target : null)
    : (candidates.length === 1 ? candidates[0]! : null))
  const gh = (kind: 'gh_pr' | 'gh_ci', found: string | null) => {
    if (!found) return null
    const [repo, number] = found.split('#')
    return make(kind, { repo, number: Number(number) })
  }
  if (literally(item.doneWhen, MERGED_ONLY)) return evidence(gh('gh_pr', only(ghTargets(keys, false))))
  if (literally(item.doneWhen, CI_GREEN_ONLY)) return evidence(gh('gh_ci', only(ghTargets(keys, true))))
  if (literally(item.doneWhen, TICKET_DONE_ONLY)) {
    const jira = only(keys.filter((key) => key.startsWith('jira:')))
    return evidence(jira ? make(jiraProbeKind, { key: jira.slice(5).toUpperCase() }) : null)
  }
  return evidence(null)
}

export function projectOf(keys: readonly string[]): string | null {
  for (const key of keys) {
    const gh = ghTarget(key)
    if (gh) return gh[1]!
    if (key.startsWith('repo:')) return key.slice(5).split('/').filter(Boolean).at(-1) ?? null
    if (key.startsWith('jira:')) return key.slice(5).split('-')[0]!
  }
  return null
}

const isoOrNull = (value: string | null) => (value && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null)
const sourceKeyOf = (id: string | null, title: string) => (id ? `focus:${id}` : `focus:title:${digestOf(title)}`)

function openDraft(item: ParsedFocusItem): LoopDraft {
  const objectKeys = objectsOf(item)
  const { probe, closeBy } = definingProbe(item, objectKeys)
  const prose = `${item.title} ${item.origin} ${item.doneWhen}`
  return {
    sourceKey: sourceKeyOf(item.id, item.title),
    title: item.title,
    court: item.waitingOn === 'user' ? 'you' : item.waitingOn === 'self' ? 'me' : item.remindAt ? 'time' : 'them',
    closeBy,
    probe,
    lane: objectKeys.some((key) => /^(?:gh|jira|repo|branch|git):/.test(key)) ? 'work' : PERSONAL.test(prose) ? 'personal' : 'any',
    projectKey: projectOf(objectKeys),
    trust: item.inferred ? 'inferred' : 'explicit',
    fulfillment: FULFILLMENT.test(prose),
    blocking: BLOCKING.test(`${item.title} ${item.origin}`),
    state: 'open',
    dueAt: isoOrNull(item.deadlineAt),
    surfaceAfter: isoOrNull(item.snoozedUntil),
    deferCount: item.snoozeCount,
    preAuthorized: item.preAuthorized.trim() || null,
    closeNote: null,
    objectKeys: probe ? [...new Set([...objectKeys, probeTargetKey(probe)])].sort() : objectKeys,
  }
}

const CLOSED_ID = /^(?:#{3,4}|[-*])\s+(?:\d{4}-\d{2}-\d{2}\s+)?(?:\[#?([A-Za-z0-9_-]{1,36})\]|#?([A-Za-z]{1,6}-\d{1,6})\s*[·:：-])\s*(.+)$/u
const CLOSED_OUTCOME = /^[-*]\s+关闭结论[^：:]*[：:]\s*(.+)$/u

function closedDrafts(lines: readonly string[]): LoopDraft[] {
  const drafts = new Map<string, { title: string; note: string | null }>()
  let current: string | null = null
  for (const line of lines) {
    const heading = CLOSED_ID.exec(line)
    if (heading) {
      current = (heading[1] ?? heading[2])!
      drafts.set(current, { title: heading[3]!.trim(), note: null })
      continue
    }
    const outcome = CLOSED_OUTCOME.exec(line)
    if (outcome && current) drafts.get(current)!.note = outcome[1]!.trim()
  }
  return [...drafts].map(([id, { title, note }]) => ({
    sourceKey: `focus:${id}`, title, court: 'you', closeBy: 'you', probe: null, lane: 'any', projectKey: null,
    trust: 'explicit', fulfillment: false, blocking: false, state: 'closed', dueAt: null, surfaceAfter: null,
    deferCount: 0, preAuthorized: null, closeNote: note, objectKeys: [],
  }))
}

/** Read-only mapping of the legacy FOCUS document; open items win over a stale closed entry with the same id. */
export function planFocusImport(doc: ParsedFocusDocument): LoopDraft[] {
  const drafts = new Map<string, LoopDraft>()
  for (const draft of closedDrafts(doc.closedLines)) drafts.set(draft.sourceKey, draft)
  for (const item of doc.openItems) drafts.set(sourceKeyOf(item.id, item.title), openDraft(item))
  return [...drafts.values()]
}
import { jiraProbeKind } from './probes/kinds.js'
