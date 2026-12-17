import { createHash } from 'node:crypto'
import { type JsonValue } from '@damiao/contracts'
import { safeHttpUrl } from '../../platform/safe-http-url.js'
import {
  type ConnectorChange,
  type ConnectorPollResult,
  type NewAmbientFragmentInput,
} from './domain.js'

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function strField(obj: Record<string, unknown>, key: string): string | null {
  const val = obj[key]
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null
}

/**
 * Extracts plain text from either Jira v2 plain/wiki strings or Jira Cloud v3 Atlassian Document Format (ADF).
 */
export function extractJiraText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  const obj = asRecord(value)
  if (!obj) return ''
  if (typeof obj.text === 'string') return obj.text
  if (!Array.isArray(obj.content)) return ''

  const chunks: string[] = []
  for (const child of obj.content) {
    const childText = extractJiraText(child)
    if (childText) chunks.push(childText)
  }
  const nodeType = strField(obj, 'type')
  const separator = nodeType === 'paragraph' || nodeType === 'heading' || nodeType === 'listItem' ? '\n' : ' '
  return chunks.join(separator).replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
}

function clipExcerpt(text: string, maxChars = 240): string | null {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (!cleaned) return null
  return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars)}…`
}

function normalizeIsoTimestamp(raw: string | null | undefined, fallbackNow: Date): string {
  if (!raw) return fallbackNow.toISOString()
  const ms = Date.parse(raw)
  return Number.isNaN(ms) ? fallbackNow.toISOString() : new Date(ms).toISOString()
}

export function buildJiraAuthHeader(config: {
  readonly email?: string | null
  readonly apiToken?: string | null
}): string | null {
  const token = config.apiToken?.trim()
  if (!token) return null
  const email = config.email?.trim()
  if (email) {
    return `Basic ${Buffer.from(`${email}:${token}`, 'utf8').toString('base64')}`
  }
  return `Bearer ${token}`
}

export class JiraHttpError extends Error {
  constructor(readonly status: number) {
    super(`Jira HTTP ${status}`)
  }
}

export function jiraHttpStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status
  if (typeof status === 'number') return status
  const match = error instanceof Error && /\bHTTP (\d{3})\b/.exec(error.message)
  return match ? Number(match[1]) : undefined
}

export function isJiraVersionUnavailable(status: number | undefined): boolean {
  return status === 404 || status === 410
}

export function isJiraDone(status: string, category?: string | null): boolean {
  return category?.toLowerCase() === 'done'
    || /^(?:done|closed|resolved|cancelled|canceled|已关闭|已完成|已解决)$/i.test(status.trim())
}

export const DEFAULT_JIRA_JQL = 'assignee = currentUser() AND resolution = Unresolved ORDER BY priority DESC, updated DESC'
export const JIRA_ISSUE_KEY = /^[A-Z][A-Z0-9_]*-\d+$/

export function jiraIssueObservation(raw: unknown) {
  const issue = asRecord(raw)
  const key = issue && strField(issue, 'key')?.toUpperCase()
  if (!issue || !key || !JIRA_ISSUE_KEY.test(key)) return null
  const fields = asRecord(issue.fields) ?? issue
  const statusObj = asRecord(fields.status)
  const status = statusObj ? strField(statusObj, 'name') : strField(fields, 'status')
  const category = strField(asRecord(statusObj?.statusCategory) ?? {}, 'key')
  const date = Date.parse(strField(fields, 'updated') ?? '')
  if (!status || !Number.isFinite(date)) return null
  const summary = strField(fields, 'summary') ?? key
  const priority = strField(asRecord(fields.priority) ?? fields, asRecord(fields.priority) ? 'name' : 'priority') ?? 'Medium'
  const user = asRecord(fields.assignee)
  const assignee = user
    ? strField(user, 'displayName') ?? strField(user, 'name') ?? strField(user, 'accountId')
    : strField(fields, 'assignee')
  const assigneeId = user && (strField(user, 'accountId') ?? strField(user, 'name') ?? strField(user, 'key'))
  const resolution = strField(asRecord(fields.resolution) ?? {}, 'name') ?? strField(fields, 'resolution')
  const dueAt = strField(fields, 'duedate')
  const description = clipExcerpt(extractJiraText(fields.description), 400)
  const materialKey = createHash('sha256').update(JSON.stringify([
    summary, status, category, priority, assignee, assigneeId, dueAt, description, resolution,
  ])).digest('hex')
  return {
    summary, status, category, priority, assignee, dueAt, resolution,
    observation: {
      objectKey: `jira:${key.toLowerCase()}`,
      materialKey,
      revision: `${new Date(date).toISOString()}:${materialKey}`,
      locator: { kind: 'jira_issue', version: 1, args: { key } },
    },
  }
}

export async function fetchJiraIssuesJson(
  fetchImpl: typeof fetch,
  baseUrl: string,
  jql: string,
  authHeader: string | null,
  options?: { readonly maxResults?: number; readonly limit?: number; readonly fields?: string; readonly signal?: AbortSignal },
): Promise<unknown[]> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  }
  if (authHeader) headers.Authorization = authHeader

  const effectiveLimit =
    options?.limit !== undefined && Number.isFinite(options.limit)
      ? Math.max(1, Math.floor(options.limit))
      : null
  const rawPageSize = Math.max(1, Math.min(100, Math.floor(options?.maxResults ?? 50)))
  const pageSize = effectiveLimit !== null ? Math.min(rawPageSize, effectiveLimit) : rawPageSize
  const params = new URLSearchParams({
    jql,
    maxResults: String(pageSize),
    fields: options?.fields ?? 'summary,status,priority,assignee,reporter,description,comment,updated,duedate,resolution',
  })

  const timeout = AbortSignal.timeout(60_000)
  for (const path of ['/rest/api/3/search/jql', '/rest/api/3/search', '/rest/api/2/search']) {
    const issues: unknown[] = []
    const seenTokens = new Set<string>()
    const pageParams = new URLSearchParams(params)
    let startAt = 0
    for (let page = 0; ; page++) {
      const signals = options?.signal
        ? [timeout, AbortSignal.timeout(15_000), options.signal]
        : [timeout, AbortSignal.timeout(15_000)]
      const response = await fetchImpl(`${baseUrl}${path}?${pageParams}`, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: AbortSignal.any(signals),
      })
      if (page === 0 && [404, 405, 410, 501].includes(response.status)) break
      if (!response.ok) throw new JiraHttpError(response.status)
      const data = asRecord(await response.json())
      if (!data || !Array.isArray(data.issues)) throw new Error('Jira search returned invalid issues')
      issues.push(...data.issues)
      if (effectiveLimit !== null && issues.length >= effectiveLimit) {
        return issues.slice(0, effectiveLimit)
      }

      const token = strField(data, 'nextPageToken')
      if (token) {
        if (seenTokens.has(token)) throw new Error('Jira pagination repeated a page token')
        seenTokens.add(token)
        pageParams.set('nextPageToken', token)
        continue
      }
      if (data.isLast === true) return issues
      if (typeof data.total === 'number') {
        if (data.startAt !== undefined && data.startAt !== startAt) throw new Error('Jira returned an unexpected offset')
        startAt += data.issues.length
        if (startAt >= data.total) return issues
        if (data.issues.length === 0) throw new Error('Jira pagination ended before the reported total')
        pageParams.set('startAt', String(startAt))
        continue
      }
      if (!pageParams.has('nextPageToken') && typeof data.startAt === 'number' && typeof data.maxResults === 'number') {
        if (data.startAt !== startAt || data.maxResults < 1) throw new Error('Jira returned an invalid offset')
        if (data.issues.length === 0 && data.isLast === false) throw new Error('Jira pagination returned an empty non-final page')
        if (data.isLast === false || data.issues.length >= data.maxResults) {
          startAt += data.issues.length
          pageParams.set('startAt', String(startAt))
          continue
        }
      }
      if (data.isLast === false || (!pageParams.has('nextPageToken') && data.issues.length >= 50 && data.maxResults === undefined)) {
        throw new Error('Jira pagination ended without a continuation')
      }
      return issues
    }
  }
  throw new Error('Jira search endpoint unavailable')
}

interface StoredJiraIssueState {
  readonly summary: string
  readonly status: string
  readonly priority: string
  readonly assignee: string | null
  readonly assigneeId: string | null
  readonly updatedAt: string
}

export interface ProcessJiraIssuesPollOptions {
  readonly baseUrl: string
  readonly rawIssues: readonly unknown[]
  readonly projectAllowlist: readonly string[]
  readonly previousCursor: Readonly<Record<string, JsonValue>>
  readonly initialized: boolean
  readonly missingKeys?: readonly string[]
  readonly missingIssues?: readonly unknown[]
  readonly inaccessibleKeys?: readonly string[]
  readonly selfName?: string | null
  readonly now?: Date
}

export function disappearedJiraKeys(options: {
  rawIssues: readonly unknown[]
  previousCursor: Readonly<Record<string, JsonValue>>
  projectAllowlist: readonly string[]
  initialized: boolean
  isCompletePage: boolean
}): string[] {
  if (!options.initialized || !options.isCompletePage) return []
  const seen = new Set(options.rawIssues.map((issue) => strField(asRecord(issue) ?? {}, 'key')?.toUpperCase()))
  const projects = new Set(options.projectAllowlist.map((project) => project.trim().toUpperCase()).filter(Boolean))
  return Object.entries(asRecord(options.previousCursor.issues) ?? {})
    .filter(([key, raw]) => /^[A-Z][A-Z0-9_]*-\d+$/.test(key) && !seen.has(key) && asRecord(raw)?.isOpen !== false
      && (projects.size === 0 || projects.has(key.split('-')[0]!)))
    .sort(([, a], [, b]) => (strField(asRecord(b) ?? {}, 'updatedAt') ?? '').localeCompare(strField(asRecord(a) ?? {}, 'updatedAt') ?? ''))
    .slice(0, 20).map(([key]) => key)
}

export async function pollJiraWithClient(
  options: Omit<ProcessJiraIssuesPollOptions, 'missingKeys' | 'missingIssues' | 'inaccessibleKeys'>
    & { isCompletePage: boolean; signal?: AbortSignal },
  lookup: (jql: string, count: number, signal: AbortSignal) => Promise<readonly unknown[]>,
): Promise<ConnectorPollResult> {
  const missingKeys = disappearedJiraKeys(options)
  const missingIssues: unknown[] = []
  const inaccessibleKeys: string[] = []
  const timeout = AbortSignal.timeout(15_000)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  async function supplement(keys: readonly string[]): Promise<void> {
    if (!keys.length || signal.aborted) return
    try {
      const issues = await lookup(`key in (${keys.join(', ')})`, keys.length, signal)
      const returned = issues.map((issue) => strField(asRecord(issue) ?? {}, 'key')?.toUpperCase())
      missingIssues.push(...issues)
      if (returned.every((key) => key && keys.includes(key))) {
        inaccessibleKeys.push(...keys.filter((key) => !returned.includes(key)))
      }
    } catch (error) {
      const status = jiraHttpStatus(error)
      // One invalid key can reject the whole JQL. Split only that failure, not rate limits or outages.
      if (status === 400 && keys.length > 1) {
        const mid = Math.floor(keys.length / 2)
        await supplement(keys.slice(0, mid))
        await supplement(keys.slice(mid))
      } else if (keys.length === 1 && (status === 400 || status === 403 || isJiraVersionUnavailable(status))) {
        inaccessibleKeys.push(keys[0]!)
      }
    }
  }
  await supplement(missingKeys)
  return processJiraIssuesPoll({ ...options, missingKeys, missingIssues, inaccessibleKeys })
}

/**
 * Pure incremental diffing and baseline construction for Jira issues + comments.
 * Converts Jira reads into cursor updates, events and cold-index fragments.
 */
export function processJiraIssuesPoll(options: ProcessJiraIssuesPollOptions): ConnectorPollResult {
  const { baseUrl, rawIssues, projectAllowlist, previousCursor, initialized, now = new Date() } = options

  const prevIssuesObj = asRecord(previousCursor.issues)
  const prevIssues: Record<string, StoredJiraIssueState> = {}
  if (prevIssuesObj) {
    for (const [k, raw] of Object.entries(prevIssuesObj)) {
      const rec = asRecord(raw)
      if (!rec) continue
      prevIssues[k] = {
        summary: strField(rec, 'summary') ?? k,
        status: strField(rec, 'status') ?? 'Open',
        priority: strField(rec, 'priority') ?? 'Medium',
        assignee: strField(rec, 'assignee'),
        assigneeId: strField(rec, 'assigneeId'),
        updatedAt: strField(rec, 'updatedAt') ?? '',
      }
    }
  }

  const prevCommentWatermarksObj = asRecord(previousCursor.commentWatermarks)
  const nextCommentWatermarks: Record<string, string> = {}
  if (prevCommentWatermarksObj) {
    for (const [k, v] of Object.entries(prevCommentWatermarksObj)) {
      if (typeof v === 'string') nextCommentWatermarks[k] = v
    }
  }

  const rawPrevIssues =
    typeof previousCursor.issues === 'object'
    && previousCursor.issues !== null
    && !Array.isArray(previousCursor.issues)
      ? (previousCursor.issues as Readonly<Record<string, JsonValue>>)
      : null
  const nextIssues: Record<string, JsonValue> = { ...(rawPrevIssues ?? {}) }
  const projectFilter = new Set(
    projectAllowlist.map((p) => p.trim().toUpperCase()).filter(Boolean),
  )

  const changes: ConnectorChange[] = []
  const fragments: NewAmbientFragmentInput[] = []

  const missing = new Set(options.missingKeys)
  const sourceDetails = (key: string) => ({
    url: safeHttpUrl(`${baseUrl}/browse/${encodeURIComponent(key)}`),
  })

  const supplemental = (options.missingIssues ?? []).filter((raw) => missing.has(strField(asRecord(raw) ?? {}, 'key')?.toUpperCase() ?? ''))
  for (const rawIssue of [...rawIssues, ...supplemental]) {
    const issue = asRecord(rawIssue)
    if (!issue) continue
    const key = strField(issue, 'key')?.toUpperCase()
    if (!key) continue

    if (projectFilter.size > 0) {
      const projectPrefix = key.split('-')[0] ?? ''
      if (!projectFilter.has(projectPrefix)) continue
    }

    const fields = asRecord(issue.fields) ?? issue
    const summary = strField(fields, 'summary') ?? key
    const statusObj = asRecord(fields.status)
    const rawStatus = statusObj ? strField(statusObj, 'name') : strField(fields, 'status')
    if (missing.has(key) && !rawStatus) continue
    const statusName = rawStatus ?? 'Open'
    const statusCategoryObj = statusObj ? asRecord(statusObj.statusCategory) : null
    const statusCategoryKey = statusCategoryObj ? strField(statusCategoryObj, 'key') : null
    const isOpen = !isJiraDone(statusName, statusCategoryKey)
    const priorityObj = asRecord(fields.priority)
    const priorityName = (priorityObj ? strField(priorityObj, 'name') : strField(fields, 'priority')) ?? 'Medium'
    const assigneeObj = asRecord(fields.assignee)
    const assignee = assigneeObj
      ? (strField(assigneeObj, 'displayName') ?? strField(assigneeObj, 'name') ?? strField(assigneeObj, 'accountId'))
      : strField(fields, 'assignee')
    const reporterObj = asRecord(fields.reporter)
    const reporter = reporterObj
      ? (strField(reporterObj, 'displayName') ?? strField(reporterObj, 'name'))
      : strField(fields, 'reporter')
    const descriptionText = clipExcerpt(extractJiraText(fields.description), 400)
    const updatedIso = normalizeIsoTimestamp(strField(fields, 'updated'), now)
    const observed = jiraIssueObservation(issue)?.observation ?? {
      objectKey: `jira:${key.toLowerCase()}`, materialKey: 'incomplete', revision: updatedIso,
    }

    const commentContainer = asRecord(fields.comment)
    const rawComments = Array.isArray(commentContainer?.comments)
      ? commentContainer.comments
      : (Array.isArray(fields.comments) ? fields.comments : [])

    const prevWatermark = nextCommentWatermarks[key] ?? null
    let maxCommentIso = prevWatermark
    const newComments: Array<{ author: string; text: string; iso: string }> = []

    const assigneeId = assigneeObj && (strField(assigneeObj, 'accountId') ?? strField(assigneeObj, 'name') ?? strField(assigneeObj, 'key'))
    const prev = prevIssues[key]
    const reassigned = prev?.assigneeId && assigneeId ? prev.assigneeId !== assigneeId : prev?.assignee !== assignee
    const isSelf = options.selfName ? [assignee, assigneeId, assigneeObj?.emailAddress].some((value) =>
      typeof value === 'string' && value.toLowerCase() === options.selfName?.toLowerCase()) : undefined
    if (missing.has(key) && isOpen) {
      if (!Object.hasOwn(fields, 'assignee')) continue
      if (isSelf !== true && (reassigned || assignee === null)) {
        const changeSummary = `负责人从 ${prev?.assignee ?? '未分配'} 变为 ${assignee ?? '未分配'}`
        fragments.push({
          source: 'jira', threadId: `jira:${key}`, threadTitle: `${key} ${summary}`, sender: assignee ?? 'Jira',
          timestamp: updatedIso, content: `${key} ${changeSummary}`,
          metadata: { ...sourceDetails(key), issueKey: key, isOpen, assignee, changeSummary, observation: observed },
        })
      }
      delete nextIssues[key]
      delete nextCommentWatermarks[key]
      continue
    }

    for (const rawComment of rawComments) {
      const cObj = asRecord(rawComment)
      if (!cObj) continue
      const bodyText = extractJiraText(cObj.body ?? cObj.text)
      if (!bodyText) continue
      const authorObj = asRecord(cObj.author)
      const author = authorObj
        ? (strField(authorObj, 'displayName') ?? strField(authorObj, 'name') ?? 'Jira')
        : (strField(cObj, 'author') ?? 'Jira')
      const commentIso = normalizeIsoTimestamp(
        strField(cObj, 'updated') ?? strField(cObj, 'created'),
        now,
      )
      if (!prevWatermark || commentIso > prevWatermark) {
        const clipped = clipExcerpt(bodyText, 240) ?? bodyText
        const materialKey = createHash('sha256').update(JSON.stringify([author, clipped])).digest('hex')
        newComments.push({ author, text: clipped, iso: commentIso })
        fragments.push({
          source: 'jira',
          threadId: `jira:${key}`,
          threadTitle: `${key} ${summary}`,
          sender: author,
          timestamp: commentIso,
          content: `${key} 评论（${author}）：${clipped}`,
          metadata: { ...sourceDetails(key), issueKey: key, kind: 'comment', changeSummary: clipped.slice(0, 240),
            observation: { objectKey: `jira:${key.toLowerCase()}`, materialKey, revision: `${commentIso}:${materialKey}` } },
        })
      }
      if (!maxCommentIso || commentIso > maxCommentIso) {
        maxCommentIso = commentIso
      }
    }
    if (maxCommentIso) {
      nextCommentWatermarks[key] = maxCommentIso
    }

    const prevIssue = prevIssues[key]
    const issueChanged =
      !prevIssue
      || prevIssue.status !== statusName
      || prevIssue.priority !== priorityName
      || reassigned
      || prevIssue.summary !== summary
      || prevIssue.updatedAt !== updatedIso

    nextIssues[key] = {
      summary,
      status: statusName,
      isOpen,
      priority: priorityName,
      assignee,
      assigneeId,
      updatedAt: updatedIso,
    }

    const diffParts: string[] = []
    let changeObservedAt = updatedIso
    let changeSender = assignee ?? reporter ?? 'Jira'

    const fieldDiffs: string[] = []
    if (!prevIssue) {
      diffParts.push(`新增工单 ${key}「${summary}」（状态 ${statusName}，优先级 ${priorityName}）`)
    } else {
      if (prevIssue.status !== statusName) {
        fieldDiffs.push(`状态从 ${prevIssue.status} 变为 ${statusName}`)
      }
      if (prevIssue.priority !== priorityName) {
        fieldDiffs.push(`优先级从 ${prevIssue.priority} 变为 ${priorityName}`)
      }
      if (reassigned) {
        fieldDiffs.push(`负责人从 ${prevIssue.assignee ?? '未分配'} 变为 ${assignee ?? '未分配'}`)
      }
      if (prevIssue.summary !== summary) {
        fieldDiffs.push(`标题更新为「${summary}」`)
      }
      if (fieldDiffs.length > 0) {
        diffParts.push(`${key}「${summary}」${fieldDiffs.join('，')}`)
      }
    }

    if (issueChanged || missing.has(key) && !isOpen) {
      fragments.push({
        source: 'jira', threadId: `jira:${key}`, threadTitle: `${key} ${summary}`, sender: assignee ?? reporter ?? 'Jira',
        timestamp: updatedIso, content: `${key} [${statusName} · ${priorityName}] ${summary}${descriptionText ? ` — ${descriptionText}` : ''}`,
        metadata: { ...sourceDetails(key), issueKey: key, status: statusName, priority: priorityName, isOpen, assignee,
          assigned: reassigned === true, dueAt: strField(fields, 'duedate'), observation: observed,
          changeSummary: (fieldDiffs.join('，') || (isOpen ? `状态为 ${statusName}` : `状态变为 ${statusName}`)).slice(0, 240),
        },
      })
    }

    // First connection establishes baseline only: return zero proactive changes.
    if (!initialized || missing.has(key)) continue

    if (newComments.length > 0) {
      const latestComment = newComments.at(-1)!
      changeSender = latestComment.author
      if (latestComment.iso > changeObservedAt) changeObservedAt = latestComment.iso
      diffParts.push(
        newComments.length === 1
          ? `${latestComment.author} 评论：${latestComment.text}`
          : `新增 ${newComments.length} 条评论，最新（${latestComment.author}）：${latestComment.text}`,
      )
    }

    if (diffParts.length > 0) {
      changes.push({
        objectId: `jira:${key}`,
        observation: diffParts.join('；'),
        observedAt: changeObservedAt,
        sender: changeSender,
        title: `${key} ${summary}`,
        metadata: {
          issueKey: key,
          status: statusName,
          priority: priorityName,
          url: `${baseUrl}/browse/${encodeURIComponent(key)}`,
        },
      })
    }
  }

  for (const key of options.inaccessibleKeys ?? []) {
    const summary = prevIssues[key]?.summary ?? key
    const changeSummary = '工单已不可访问或已移除'
    fragments.push({
      source: 'jira', threadId: `jira:${key}`, threadTitle: `${key} ${summary}`, sender: 'Jira',
      timestamp: now.toISOString(), content: `${key} ${changeSummary}`,
      metadata: { ...sourceDetails(key), issueKey: key, isOpen: false, changeSummary,
        observation: { objectKey: `jira:${key.toLowerCase()}`, materialKey: 'inaccessible', revision: now.toISOString() } },
    })
    delete nextIssues[key]
    delete nextCommentWatermarks[key]
  }

  return {
    changes: initialized ? changes : [],
    fragments,
    baselineEstablished: !initialized,
    nextCursor: {
      issues: nextIssues,
      commentWatermarks: nextCommentWatermarks,
      lastSyncedIso: now.toISOString(),
    },
  }
}
