import {
  defaultConnectorsConfig,
  ValidationError,
  type JsonValue,
  type SensorEvent,
  type SensorFact,
  type SensorFragmentInput,
  type SensorPollResult,
} from '@damiao/contracts'
import { safeHttpUrl } from '../../../platform/safe-http-url.js'
import {
  buildJiraAuthHeader,
  extractJiraText,
  fetchJiraIssuesJson,
  pollJiraWithClient,
} from '../jira-connector.js'
import { LEGACY_MIGRATED_SENSOR_IDS } from '../migration.js'
import type { ConnectorPlugin, ConnectorTool } from '../registry.js'
import type { SensorPlugin } from '../sensor-runtime.js'
import { asString, asStringList, validateHttpBaseUrl } from './shared.js'

export interface JiraReadOnlyNativeClient {
  readonly searchIssues: (
    jql: string,
    opts?: { readonly maxResults?: number; readonly missingLookup?: boolean; readonly signal?: AbortSignal },
  ) => Promise<{ readonly baseUrl: string; readonly issues: readonly unknown[]; readonly complete?: boolean }>
  readonly getIssue: (issueKey: string) => Promise<Record<string, JsonValue>>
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
          const cleanJql = jql.trim() || defaultConnectorsConfig.jira.jql
          const issues = await fetchJiraIssuesJson(fetchImpl, baseUrl, cleanJql, authHeader, {
            maxResults: opts?.maxResults,
            ...(opts?.missingLookup ? { limit: opts.maxResults, fields: 'summary,status,priority,assignee,updated' } : {}),
            signal: ctx.signal && opts?.signal ? AbortSignal.any([ctx.signal, opts.signal]) : (opts?.signal ?? ctx.signal),
          })
          return { baseUrl, issues, complete: !opts?.missingLookup }
        },
        async getIssue(issueKey: string) {
          const cleanKey = issueKey.trim().toUpperCase()
          if (!/^[A-Z][A-Z0-9_]+-\d+$/.test(cleanKey)) {
            throw new ValidationError({ message: `Invalid Jira issue key "${issueKey}".` })
          }
          const { baseUrl, authHeader } = resolveCredentials(ctx.config)
          const headers: Record<string, string> = {
            Accept: 'application/json',
            ...(authHeader ? { Authorization: authHeader } : {}),
          }
          for (const path of [`/rest/api/3/issue/${encodeURIComponent(cleanKey)}`, `/rest/api/2/issue/${encodeURIComponent(cleanKey)}`]) {
            const signals = ctx.signal ? [AbortSignal.timeout(12_000), ctx.signal] : [AbortSignal.timeout(12_000)]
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
              ?? (options.getDefaultJql ? await options.getDefaultJql() : null)
              ?? defaultConnectorsConfig.jira.jql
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

export function jiraFragmentFacts(threadId: string, content: string, sender: string, meta: Record<string, unknown>, self?: string | null): SensorFact[] {
  const key = /^jira:([A-Z][A-Z0-9_]*-\d+)$/i.exec(threadId)?.[1]?.toUpperCase()
  if (!key) return []
  const comment = meta.kind === 'comment'
  const courtHint = meta.courtHint === 'them' || meta.courtHint === 'you' ? meta.courtHint : undefined
  const directed = !!self && (comment ? content.toLowerCase().includes(`@${self}`)
    : meta.assigned === true && courtHint !== 'them' && asString(meta.assignee)?.toLowerCase() === self)
  const dueAt = typeof meta.dueAt === 'string' ? Date.parse(meta.dueAt) : NaN
  const url = safeHttpUrl(meta.url)
  const changeSummary = asString(meta.changeSummary)?.slice(0, 240)
  return [{
    object: threadId.toLowerCase(), state: meta.isOpen === false ? 'done' : comment || courtHint === 'them' ? 'progressed' : 'open',
    firsthand: !comment, summary: content.slice(0, 240), actor: sender,
    probe: { kind: 'jira', args: { key } },
    ...(url ? { url } : {}),
    ...(comment ? {} : { actorRole: meta.actorRole === 'observer' ? 'observer' : 'assignee' }),
    ...(courtHint ? { courtHint } : {}),
    ...(changeSummary ? { changeSummary } : {}),
    ...(directed ? { request: { toSelf: true, what: comment ? '查看点名评论' : '处理分配的事项' } } : {}),
    ...(Number.isFinite(dueAt) ? { dueAt: new Date(dueAt).toISOString() } : {}),
  }]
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
        defaultValue: defaultConnectorsConfig.jira.jql,
        placeholder: defaultConnectorsConfig.jira.jql,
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
      const jql = asString(ctx.config.jql) ?? defaultConnectorsConfig.jira.jql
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
        assignedToSelf: jql === defaultConnectorsConfig.jira.jql,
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

      const fragments: SensorFragmentInput[] = (polled.fragments ?? []).map((f) => {
        const meta = asRecord(f.metadata) ?? {}
        const facts = jiraFragmentFacts(f.threadId, f.content, f.sender, meta, self)
        return {
        source: f.source,
        threadId: f.threadId,
        threadTitle: f.threadTitle ?? null,
        sender: f.sender,
        timestamp: f.timestamp,
        content: f.content,
        workspaceHint: f.workspaceHint ?? null,
        metadata: f.metadata ?? {},
        directed: facts.some((fact) => fact.request?.toSelf),
        facts,
      } })

      return {
        nextCursor: polled.nextCursor,
        events,
        fragments,
        baselineEstablished: true,
      }
    },
  }
}
