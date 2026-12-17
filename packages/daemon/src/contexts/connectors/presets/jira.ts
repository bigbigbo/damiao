import {
  ValidationError,
  type JsonValue,
  type SensorEvent,
  type SensorFragmentInput,
  type SensorPollResult,
} from '@damiao/contracts'
import {
  buildJiraAuthHeader,
  DEFAULT_JIRA_JQL,
  extractJiraText,
  fetchJiraIssuesJson,
  jiraIssueObservation,
  JIRA_ISSUE_KEY,
  pollJiraWithClient,
} from '../jira-connector.js'
import { LEGACY_MIGRATED_SENSOR_IDS } from '../migration.js'
import type { ConnectorPlugin, ConnectorTool } from '../registry.js'
import type { SensorPlugin } from '../sensor-runtime.js'
import type { ConnectorVerification } from '../verification.js'
import { sanitizeProofSegment } from './proof-segment.js'
import { asString, asStringList, validateHttpBaseUrl } from '../connector-utils.js'

export interface JiraReadOnlyNativeClient {
  readonly searchIssues: (
    jql: string,
    opts?: { readonly maxResults?: number; readonly missingLookup?: boolean; readonly signal?: AbortSignal },
  ) => Promise<{ readonly baseUrl: string; readonly issues: readonly unknown[]; readonly complete?: boolean }>
  readonly getIssue: (issueKey: string, signal?: AbortSignal) => Promise<Record<string, JsonValue>>
}

export interface JiraBuiltinOptions {
  readonly fetchImpl?: typeof fetch
  readonly getDefaultJql?: () => Promise<string>
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function summarizeIssueForTool(rawIssue: unknown, baseUrl: string): Record<string, JsonValue> | null {
  const issue = asRecord(rawIssue)
  if (!issue) return null
  const key = typeof issue.key === 'string' && issue.key.trim() ? issue.key.trim().toUpperCase() : null
  if (!key) return null
  const fields = asRecord(issue.fields) ?? issue
  const summary = typeof fields.summary === 'string' ? fields.summary.trim() : key
  const statusObj = asRecord(fields.status)
  const status = (statusObj && typeof statusObj.name === 'string' ? statusObj.name : null) ?? 'Open'
  const priorityObj = asRecord(fields.priority)
  const priority = (priorityObj && typeof priorityObj.name === 'string' ? priorityObj.name : null) ?? 'Medium'
  const assigneeObj = asRecord(fields.assignee)
  const assignee = assigneeObj
    ? ((typeof assigneeObj.displayName === 'string' ? assigneeObj.displayName : null)
      ?? (typeof assigneeObj.name === 'string' ? assigneeObj.name : null))
    : (typeof fields.assignee === 'string' ? fields.assignee : null)
  const updated = typeof fields.updated === 'string' ? fields.updated : null
  const rawDescription = extractJiraText(fields.description)
  const descriptionExcerpt = rawDescription.length > 300 ? `${rawDescription.slice(0, 300)}…` : rawDescription
  return {
    key,
    summary,
    status,
    priority,
    assignee,
    updated,
    url: `${baseUrl}/browse/${encodeURIComponent(key)}`,
    ...(descriptionExcerpt ? { descriptionExcerpt } : {}),
  }
}

const jiraVerification: ConnectorVerification = {
  locatorKinds: ['jira_issue'],
  canProveCompletion: true,
  parseLocator(locator) {
    const key = asString(locator.args.key)?.toUpperCase()
    return locator.kind === 'jira_issue' && locator.version === 1 && key && key.length <= 100 && JIRA_ISSUE_KEY.test(key)
      ? { kind: 'jira_issue', version: 1, args: { key } } : null
  },
  async verify(target, client, signal) {
    const locator = this.parseLocator(target.locator)
    if (!locator) return { status: 'unknown', reason: 'invalid locator' }
    const key = String(locator.args.key)
    if (target.objectKey !== `jira:${key.toLowerCase()}`) return { status: 'unknown', reason: 'invalid object identity' }
    const native = client.native as Partial<JiraReadOnlyNativeClient> | undefined
    if (!native?.getIssue) return { status: 'unknown', reason: 'verification read unavailable' }
    signal.throwIfAborted()
    const current = jiraIssueObservation(await native.getIssue(key, signal))
    signal.throwIfAborted()
    if (!current || current.observation.objectKey !== target.objectKey) return { status: 'unknown' }
    const { status, category, priority, assignee, dueAt, summary, observation, resolution } = current
    const title = sanitizeProofSegment(summary, 140)
    const state = sanitizeProofSegment(status, 40)
    if (!state) return { status: 'unknown' }
    const assigned = assignee === null ? '未分配' : sanitizeProofSegment(assignee, 40)
    const rank = sanitizeProofSegment(priority, 30)
    const outcome = sanitizeProofSegment(resolution ?? '', 90)
    const deadline = sanitizeProofSegment(dueAt ?? '', 32)
    const proof = [
      `${key}${title ? `「${title}」` : ''}当前状态：${state}${rank ? `；优先级：${rank}` : ''}${assigned ? `；负责人：${assigned}` : ''}。`,
      ...(outcome ? [`${key} 解决结果：${outcome}。`] : []),
      ...(deadline ? [`${key} 截止：${deadline}。`] : []),
    ].join('\n')
    const done = category?.toLowerCase() === 'done'
    if (done && resolution && /^(?:fixed|done|resolved|completed?|已修复|已完成|已解决)$/i.test(resolution)) {
      return { status: 'resolved', revision: observation.revision, proof }
    }
    if (done && /^(?:cancelled|canceled|won['’]t (?:do|fix)|duplicate|已取消)$/i.test(resolution ?? status)) {
      return { status: 'withdrawn', revision: observation.revision, proof }
    }
    if (target.purpose === 'reopen') {
      return category && /^(?:new|indeterminate)$/i.test(category) && !resolution
        ? { status: 'confirmed', revision: observation.revision, proof } : { status: 'unknown' }
    }
    return {
      status: observation.revision === target.revision && observation.materialKey === target.materialKey ? 'confirmed' : 'changed',
      revision: observation.revision,
      proof,
    }
  },
}

export function createJiraBuiltinConnectorPlugin(options: JiraBuiltinOptions = {}): ConnectorPlugin {
  const fetchImpl = options.fetchImpl ?? fetch

  const resolveCredentials = (config: Readonly<Record<string, JsonValue>>) => {
    const rawBaseUrl = asString(config.baseUrl)
    if (!rawBaseUrl) {
      throw new ValidationError({ message: '请先配置 Jira HTTP 站点地址。' })
    }
    const baseUrl = validateHttpBaseUrl(rawBaseUrl, 'Jira baseUrl')
    const email = asString(config.email)
    const apiToken = asString(config.apiToken)
    const authHeader = buildJiraAuthHeader({ email, apiToken })
    return { baseUrl, authHeader }
  }

  return {
    id: 'jira',
    kind: 'local-plugin',
    name: 'Jira',
    description: '只读连接 Jira REST API，按 JQL 检索工单并驱动增量感知。',
    builtIn: true,
    configSchema: [
      {
        key: 'baseUrl',
        label: 'Jira 站点地址',
        type: 'string',
        required: true,
        placeholder: 'https://jira.example.test',
      },
      {
        key: 'email',
        label: '账号邮箱（Basic 鉴权可选）',
        type: 'string',
        placeholder: 'you@example.com',
      },
      {
        key: 'apiToken',
        label: 'API Token',
        type: 'secret',
        placeholder: 'Jira API token',
      },
    ],
    readOnlyNativeMethods: ['searchIssues', 'getIssue'],
    verification: jiraVerification,

    async probe(ctx) {
      const rawBaseUrl = asString(ctx.config.baseUrl)
      if (!rawBaseUrl) {
        return { status: 'unconfigured', detail: '请先配置 Jira 站点地址。' }
      }
      let baseUrl: string
      try {
        baseUrl = validateHttpBaseUrl(rawBaseUrl, 'Jira baseUrl')
      } catch (error) {
        return {
          status: 'error',
          detail: error instanceof Error ? error.message : String(error),
        }
      }
      const authHeader = buildJiraAuthHeader({
        email: asString(ctx.config.email),
        apiToken: asString(ctx.config.apiToken),
      })
      const headers: Record<string, string> = {
        Accept: 'application/json',
        ...(authHeader ? { Authorization: authHeader } : {}),
      }

      for (const path of ['/rest/api/3/myself', '/rest/api/2/myself']) {
        try {
          const signals = ctx.signal ? [AbortSignal.timeout(5_000), ctx.signal] : [AbortSignal.timeout(5_000)]
          const response = await fetchImpl(`${baseUrl}${path}`, {
            method: 'GET',
            headers,
            redirect: 'error',
            signal: AbortSignal.any(signals),
          })
          if (response.status === 404 || response.status === 410) continue
          if (response.status === 403) {
            return { status: 'error', detail: 'HTTP 403：请检查 Jira 账号权限。' }
          }
          if (response.status === 401) {
            return { status: 'error', detail: 'HTTP 401：Jira 身份验证未通过，请检查邮箱与 API Token。' }
          }
          if (!response.ok) {
            return { status: 'error', detail: `Jira HTTP ${response.status}` }
          }
          const data = (await response.json()) as {
            accountId?: string
            displayName?: string
            name?: string
            key?: string
          } | null
          if (data?.accountId || data?.name || data?.key) {
            const label = data.displayName ?? data.name ?? data.accountId ?? data.key
            return { status: 'ready', detail: `Jira 连通正常（${label}）。` }
          }
          return { status: 'error', detail: 'Jira 身份验证未返回有效账号信息。' }
        } catch (error) {
          return {
            status: 'error',
            detail: `Jira 探测失败：${error instanceof Error ? error.message : String(error)}`,
          }
        }
      }
      return { status: 'error', detail: 'Jira /myself 探测端点不可用。' }
    },

    createReadOnlyClient(ctx): Readonly<Record<string, unknown>> {
      const client: JiraReadOnlyNativeClient = {
        async searchIssues(jql, opts) {
          const { baseUrl, authHeader } = resolveCredentials(ctx.config)
          const cleanJql = jql.trim() || DEFAULT_JIRA_JQL
          const issues = await fetchJiraIssuesJson(fetchImpl, baseUrl, cleanJql, authHeader, {
            maxResults: opts?.maxResults,
            ...(opts?.missingLookup ? { limit: opts.maxResults, fields: 'summary,status,priority,assignee,updated,description,duedate,resolution' } : {}),
            signal: ctx.signal && opts?.signal ? AbortSignal.any([ctx.signal, opts.signal]) : (opts?.signal ?? ctx.signal),
          })
          return { baseUrl, issues, complete: !opts?.missingLookup }
        },
        async getIssue(issueKey, signal) {
          const cleanKey = issueKey.trim().toUpperCase()
          if (!JIRA_ISSUE_KEY.test(cleanKey)) {
            throw new ValidationError({ message: `Invalid Jira issue key "${issueKey}".` })
          }
          const { baseUrl, authHeader } = resolveCredentials(ctx.config)
          const headers: Record<string, string> = {
            Accept: 'application/json',
            ...(authHeader ? { Authorization: authHeader } : {}),
          }
          for (const path of [`/rest/api/3/issue/${encodeURIComponent(cleanKey)}`, `/rest/api/2/issue/${encodeURIComponent(cleanKey)}`]) {
            const signals = [AbortSignal.timeout(12_000), ...[ctx.signal, signal].filter((s): s is AbortSignal => s !== undefined)]
            const response = await fetchImpl(`${baseUrl}${path}`, {
              method: 'GET',
              headers,
              redirect: 'error',
              signal: AbortSignal.any(signals),
            })
            if (response.status === 404 || response.status === 410) continue
            if (!response.ok) throw new Error(`Jira HTTP ${response.status}`)
            const data = (await response.json()) as unknown
            if (!data || typeof data !== 'object' || Array.isArray(data)) {
              throw new Error('Jira issue endpoint returned invalid JSON')
            }
            return data as Record<string, JsonValue>
          }
          throw new Error(`Jira issue "${cleanKey}" not found`)
        },
      }
      return client as unknown as Readonly<Record<string, unknown>>
    },

    getTools(ctx): readonly ConnectorTool[] {
      if (!ctx.enabled) return []
      return [
        {
          name: 'connector_jira_search_issues',
          description:
            'Search Jira issues using a read-only JQL query via the configured Jira connector credentials. Returns key, summary, status, priority, assignee, updated timestamp, URL, and description excerpt.',
          readOnly: true,
          inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              jql: {
                type: 'string',
                description: 'Optional JQL expression. Defaults to the configured Jira sensor JQL.',
              },
              maxResults: {
                type: 'integer',
                minimum: 1,
                maximum: 50,
                description: 'Maximum number of issues to return (default 20).',
              },
            },
          },
          async execute(args, signal) {
            const { baseUrl, authHeader } = resolveCredentials(ctx.config)
            const requestedJql = asString(args.jql)
            const jql =
              requestedJql
              ?? (options.getDefaultJql ? asString(await options.getDefaultJql()) : null)
              ?? DEFAULT_JIRA_JQL
            const maxResults =
              typeof args.maxResults === 'number' && Number.isFinite(args.maxResults)
                ? Math.max(1, Math.min(50, Math.floor(args.maxResults)))
                : 20
            const effectiveSignal =
              signal && ctx.signal ? AbortSignal.any([signal, ctx.signal]) : (signal ?? ctx.signal)
            const rawIssues = await fetchJiraIssuesJson(fetchImpl, baseUrl, jql, authHeader, {
              maxResults,
              limit: maxResults,
              signal: effectiveSignal,
            })
            const issues = rawIssues
              .slice(0, maxResults)
              .map((raw) => summarizeIssueForTool(raw, baseUrl))
              .filter((item): item is Record<string, JsonValue> => item !== null)
            return {
              baseUrl,
              jql,
              count: issues.length,
              issues,
            }
          },
        },
      ]
    },
  }
}

export function createJiraAssignedSensorPlugin(): SensorPlugin {
  return {
    id: LEGACY_MIGRATED_SENSOR_IDS.jira,
    name: 'Jira 工单池感知',
    description: '按 JQL 定时只读拉取名下或关注工单的状态、优先级与最新评论增量。',
    mode: 'pull',
    connectorId: 'jira',
    defaultIntervalSec: 120,
    builtIn: true,
    configSchema: [
      {
        key: 'jql',
        label: 'JQL 过滤表达式',
        type: 'string',
        defaultValue: DEFAULT_JIRA_JQL,
        placeholder: DEFAULT_JIRA_JQL,
      },
      {
        key: 'projectAllowlist',
        label: '项目 Key 白名单',
        type: 'string_list',
        defaultValue: [],
        placeholder: 'DEMO',
        description: '留空则按 JQL 全部接纳。',
      },
      { key: 'selfName', label: '我的 Jira 用户名（可选）', type: 'string', defaultValue: '' },
    ],

    async poll(ctx): Promise<SensorPollResult> {
      const native = ctx.connector?.native as Partial<JiraReadOnlyNativeClient> | undefined
      if (!native?.searchIssues) {
        throw new Error('Jira read-only connector client is unavailable.')
      }
      const jql = asString(ctx.config.jql) ?? DEFAULT_JIRA_JQL
      const projectAllowlist = asStringList(ctx.config.projectAllowlist).map((p) => p.toUpperCase())
      const { baseUrl, issues, complete } = await native.searchIssues(jql)
      const self = asString(ctx.config.selfName)?.toLowerCase()

      const polled = await pollJiraWithClient({
        baseUrl,
        rawIssues: issues,
        projectAllowlist,
        previousCursor: ctx.cursor,
        initialized: ctx.baselineEstablished,
        isCompletePage: complete ?? issues.length < 50,
        selfName: self,
        now: ctx.now,
        signal: ctx.signal,
      }, async (query, count, signal) => (await native.searchIssues!(query, { maxResults: count, missingLookup: true, signal })).issues)

      const events: SensorEvent[] = polled.changes.map((c) => ({
        objectId: c.objectId,
        observation: c.observation,
        observedAt: c.observedAt,
        source: 'jira',
        ...(c.sender ? { sender: c.sender } : {}),
        ...(c.title !== undefined ? { title: c.title } : {}),
        ...(c.workspaceHint !== undefined ? { workspaceHint: c.workspaceHint } : {}),
        ...(c.metadata !== undefined ? { metadata: c.metadata } : {}),
      }))

      const fragments: SensorFragmentInput[] = (polled.fragments ?? []).map((f) => ({
        ...f, threadTitle: f.threadTitle ?? null, workspaceHint: f.workspaceHint ?? null, metadata: f.metadata ?? {},
      }))

      return {
        nextCursor: polled.nextCursor,
        events,
        fragments,
        baselineEstablished: true,
      }
    },
  }
}
