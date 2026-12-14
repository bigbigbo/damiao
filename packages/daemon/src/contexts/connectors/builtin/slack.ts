import {
  ValidationError,
  type JsonValue,
  type SensorEvent,
  type SensorFragmentInput,
  type SensorPollResult,
} from '@damiao/contracts'
import { LEGACY_MIGRATED_SENSOR_IDS } from '../migration.js'
import type { ConnectorPlugin, ConnectorTool } from '../registry.js'
import type { SensorPlugin } from '../sensor-runtime.js'
import {
  fetchSlackJson,
  pollSlackWithClient,
  slackTsToIso,
  type SlackReadOnlyApi,
} from '../slack-connector.js'
import { asString, asStringList, validateHttpBaseUrl } from './shared.js'

const DEFAULT_SLACK_API_BASE = 'https://slack.com/api'

export interface SlackBuiltinOptions {
  readonly fetchImpl?: typeof fetch
  readonly getChannelAllowlist?: () => Promise<readonly string[]>
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function normalizeChannelEntry(raw: string): string {
  return raw.replace(/^#/, '').trim().toLowerCase()
}

export function createSlackBuiltinConnectorPlugin(options: SlackBuiltinOptions = {}): ConnectorPlugin {
  const fetchImpl = options.fetchImpl ?? fetch

  const resolveEndpointAndToken = (config: Readonly<Record<string, JsonValue>>) => {
    const rawEndpoint = asString(config.endpointUrl) ?? DEFAULT_SLACK_API_BASE
    const baseUrl = validateHttpBaseUrl(rawEndpoint, 'Slack endpointUrl')
    const token = asString(config.token)
    return { baseUrl, token }
  }

  const buildApi = (config: Readonly<Record<string, JsonValue>>, signal?: AbortSignal): SlackReadOnlyApi => {
    const { baseUrl, token } = resolveEndpointAndToken(config)
    return {
      listChannels: () =>
        fetchSlackJson(
          fetchImpl,
          `${baseUrl}/conversations.list?types=public_channel,private_channel&limit=200`,
          token,
          signal,
        ),
      readChannelHistory: ({ channel, limit = 50, oldest }) => {
        const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)))
        const params = new URLSearchParams({
          channel: channel.trim(),
          limit: String(safeLimit),
        })
        if (oldest?.trim()) params.set('oldest', oldest.trim())
        return fetchSlackJson(
          fetchImpl,
          `${baseUrl}/conversations.history?${params.toString()}`,
          token,
          signal,
        )
      },
      searchMessages: ({ query, count = 50 }) => {
        const safeCount = Math.max(1, Math.min(100, Math.floor(count)))
        const params = new URLSearchParams({
          query: query.trim(),
          sort: 'timestamp',
          sort_dir: 'desc',
          count: String(safeCount),
        })
        return fetchSlackJson(
          fetchImpl,
          `${baseUrl}/search.messages?${params.toString()}`,
          token,
          signal,
        )
      },
    }
  }

  return {
    id: 'slack',
    kind: 'local-plugin',
    name: 'Slack',
    description: '只读连接 Slack API，按频道白名单拉取历史消息与提及动态。',
    builtIn: true,
    configSchema: [
      {
        key: 'endpointUrl',
        label: 'API 端点（留空默认官方）',
        type: 'string',
        placeholder: DEFAULT_SLACK_API_BASE,
      },
      {
        key: 'token',
        label: '只读 Bot/User Token',
        type: 'secret',
        required: true,
        placeholder: 'Slack token',
      },
    ],
    readOnlyNativeMethods: ['listChannels', 'readChannelHistory', 'searchMessages'],

    async probe(ctx) {
      const token = asString(ctx.config.token)
      if (!token) {
        return { status: 'unconfigured', detail: '请先配置 Slack Bot/User Token。' }
      }
      let baseUrl: string
      try {
        baseUrl = validateHttpBaseUrl(asString(ctx.config.endpointUrl) ?? DEFAULT_SLACK_API_BASE, 'Slack endpointUrl')
      } catch (error) {
        return {
          status: 'error',
          detail: error instanceof Error ? error.message : String(error),
        }
      }
      try {
        const signals = ctx.signal ? [AbortSignal.timeout(5_000), ctx.signal] : [AbortSignal.timeout(5_000)]
        const response = await fetchImpl(`${baseUrl}/auth.test`, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${token}`,
          },
          redirect: 'error',
          signal: AbortSignal.any(signals),
        })
        if (response.status === 403) {
          return { status: 'error', detail: 'HTTP 403：请检查 Slack Token 权限范围。' }
        }
        if (response.status === 401) {
          return { status: 'error', detail: 'HTTP 401：Slack 身份验证未通过，请检查 Token。' }
        }
        if (!response.ok) {
          return { status: 'error', detail: `Slack HTTP ${response.status}` }
        }
        const json = (await response.json()) as { ok?: boolean; team?: string; user?: string; error?: string } | null
        if (json?.ok === true) {
          const who = [json.team, json.user].filter(Boolean).join(' / ')
          return {
            status: 'ready',
            detail: who ? `Slack 身份验证通过（${who}）。` : 'Slack 身份验证通过。',
          }
        }
        return {
          status: 'error',
          detail: `Slack 身份验证未通过：${json?.error ?? 'invalid_auth'}`,
        }
      } catch (error) {
        return {
          status: 'error',
          detail: `Slack 探测失败：${error instanceof Error ? error.message : String(error)}`,
        }
      }
    },

    createReadOnlyClient(ctx): Readonly<Record<string, unknown>> {
      const api = buildApi(ctx.config, ctx.signal)
      return {
        listChannels: () => api.listChannels(),
        readChannelHistory: (params: { readonly channel: string; readonly limit?: number; readonly oldest?: string }) =>
          api.readChannelHistory(params),
        searchMessages: (params: { readonly query: string; readonly count?: number }) =>
          api.searchMessages(params),
      }
    },

    getTools(ctx): readonly ConnectorTool[] {
      if (!ctx.enabled) return []
      return [
        {
          name: 'connector_slack_read_channel',
          description:
            'Read recent messages from an allowlisted Slack channel using the configured read-only Slack Bot token. Strictly enforces the configured Slack channel allowlist.',
          readOnly: true,
          inputSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['channel'],
            properties: {
              channel: {
                type: 'string',
                description: 'Allowlisted Slack channel ID (e.g. C01DEMO) or name (e.g. #demo-sync).',
              },
              limit: {
                type: 'integer',
                minimum: 1,
                maximum: 50,
                description: 'Maximum number of recent messages to fetch (default 20).',
              },
              oldest: {
                type: 'string',
                description: 'Optional Slack timestamp cursor to read messages strictly after.',
              },
            },
          },
          async execute(args, signal) {
            const rawChannel = asString(args.channel)
            if (!rawChannel) {
              throw new ValidationError({ message: 'channel is required.' })
            }
            const allowlist = options.getChannelAllowlist ? await options.getChannelAllowlist() : []
            if (allowlist.length === 0) {
              throw new ValidationError({
                message: 'Slack channel allowlist is empty. Add allowed channels to slack-mentions sensor before reading Slack channels.',
              })
            }

            const allowSet = new Set(allowlist.map(normalizeChannelEntry))
            const normalizedRequested = normalizeChannelEntry(rawChannel)
            const effectiveSignal =
              signal && ctx.signal ? AbortSignal.any([signal, ctx.signal]) : (signal ?? ctx.signal)
            const api = buildApi(ctx.config, effectiveSignal)

            let resolvedChannelId = rawChannel.replace(/^#/, '').trim()
            let resolvedChannelName: string | null = null
            let permitted = allowSet.has(normalizedRequested)

            // Resolve channel ID/name via conversations.list when needed for allowlist check or name lookup.
            if (!permitted || !/^[CGD][A-Z0-9]{6,}$/.test(resolvedChannelId)) {
              try {
                const listJson = await api.listChannels()
                if (Array.isArray(listJson.channels)) {
                  for (const rawCh of listJson.channels) {
                    const ch = asRecord(rawCh)
                    const id = ch && typeof ch.id === 'string' ? ch.id.trim() : null
                    const name = ch && typeof ch.name === 'string' ? ch.name.trim() : null
                    if (!id || !name) continue
                    if (id.toLowerCase() === normalizedRequested || name.toLowerCase() === normalizedRequested) {
                      resolvedChannelId = id
                      resolvedChannelName = name
                      if (allowSet.has(id.toLowerCase()) || allowSet.has(name.toLowerCase())) {
                        permitted = true
                      }
                      break
                    }
                  }
                }
              } catch {
                // Fall back to direct allowlist match if conversations.list is unavailable.
              }
            }

            if (!permitted) {
              throw new ValidationError({
                message: `Slack channel "${rawChannel}" is not in the configured channel allowlist.`,
              })
            }

            const limit =
              typeof args.limit === 'number' && Number.isFinite(args.limit)
                ? Math.max(1, Math.min(50, Math.floor(args.limit)))
                : 20
            const oldest = asString(args.oldest) ?? undefined
            const history = await api.readChannelHistory({
              channel: resolvedChannelId,
              limit,
              ...(oldest ? { oldest } : {}),
            })
            const now = new Date()
            const rawMessages = Array.isArray(history.messages) ? history.messages : []
            const messages = rawMessages
              .map((raw) => {
                const msg = asRecord(raw)
                if (!msg) return null
                const text = typeof msg.text === 'string' ? msg.text.trim() : ''
                if (!text) return null
                const ts = typeof msg.ts === 'string' ? msg.ts : null
                const profile = asRecord(msg.user_profile)
                const sender =
                  (profile
                    ? ((typeof profile.display_name === 'string' && profile.display_name.trim())
                      || (typeof profile.real_name === 'string' && profile.real_name.trim())
                      || null)
                    : null)
                  ?? (typeof msg.username === 'string' && msg.username.trim() ? msg.username.trim() : null)
                  ?? (typeof msg.user === 'string' && msg.user.trim() ? msg.user.trim() : null)
                  ?? 'slack-user'
                return {
                  ts,
                  timestamp: slackTsToIso(ts, now),
                  sender,
                  text,
                  ...(typeof msg.thread_ts === 'string' ? { threadTs: msg.thread_ts } : {}),
                }
              })
              .filter((item): item is NonNullable<typeof item> => item !== null)

            return {
              channelId: resolvedChannelId,
              channelName: resolvedChannelName ? `#${resolvedChannelName}` : rawChannel,
              count: messages.length,
              messages,
            }
          },
        },
      ]
    },
  }
}

export function createSlackMentionsSensorPlugin(): SensorPlugin {
  return {
    id: LEGACY_MIGRATED_SENSOR_IDS.slack,
    name: 'Slack 频道与提及感知',
    description: '按游标定时只读拉取白名单频道与提及消息，绝不调用写接口。',
    mode: 'pull',
    connectorId: 'slack',
    defaultIntervalSec: 60,
    builtIn: true,
    configSchema: [
      {
        key: 'channelAllowlist',
        label: '订阅频道白名单',
        type: 'string_list',
        defaultValue: [],
        placeholder: '#demo-sync',
      },
      {
        key: 'mentionHandles',
        label: '提及标识（可选）',
        type: 'string_list',
        defaultValue: [],
        placeholder: '@casey',
      },
    ],

    async poll(ctx): Promise<SensorPollResult> {
      const native = ctx.connector?.native as Partial<SlackReadOnlyApi> | undefined
      if (!native?.listChannels || !native?.readChannelHistory || !native?.searchMessages) {
        throw new Error('Slack read-only connector client is unavailable.')
      }
      const channelAllowlist = asStringList(ctx.config.channelAllowlist)
      const mentionHandles = asStringList(ctx.config.mentionHandles)
      const polled = await pollSlackWithClient({
        channelAllowlist,
        mentionHandles,
        previousCursor: ctx.cursor,
        initialized: ctx.baselineEstablished,
        client: {
          listChannels: () => native.listChannels!(),
          readChannelHistory: (params) => native.readChannelHistory!(params),
          searchMessages: (params) => native.searchMessages!(params),
        },
        now: ctx.now,
      })

      const events: SensorEvent[] = polled.changes.map((c) => ({
        objectId: c.objectId,
        observation: c.observation,
        observedAt: c.observedAt,
        source: 'slack',
        ...(c.sender ? { sender: c.sender } : {}),
        ...(c.title !== undefined ? { title: c.title } : {}),
        ...(c.channel !== undefined ? { channel: c.channel } : {}),
        ...(c.workspaceHint !== undefined ? { workspaceHint: c.workspaceHint } : {}),
        ...(c.metadata !== undefined ? { metadata: c.metadata } : {}),
      }))

      const fragments: SensorFragmentInput[] = (polled.fragments ?? []).map((f) => ({
        source: f.source,
        threadId: f.threadId,
        threadTitle: f.threadTitle ?? null,
        sender: f.sender,
        timestamp: f.timestamp,
        content: f.content,
        workspaceHint: f.workspaceHint ?? null,
        metadata: f.metadata ?? {},
        directed: asRecord(f.metadata)?.mentioned === true || /^slack:D[A-Z0-9]+(?:$|:)/i.test(f.threadId),
        facts: [{ object: f.threadId, state: 'progressed', firsthand: false,
          summary: f.content.slice(0, 240), actor: f.sender }],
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
