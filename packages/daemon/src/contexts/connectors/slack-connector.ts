import type { JsonValue, SlackConnectorConfig } from '@damiao/contracts'
import { Effect } from 'effect'
import {
  AmbientConnectorError,
  type ConnectorChange,
  type ConnectorPollResult,
  type NewAmbientFragmentInput,
} from './domain.js'

const SLACK_CHANNEL_ID_REGEX = /^[CGD][A-Z0-9]{6,}$/

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function strField(obj: Record<string, unknown>, key: string): string | null {
  const val = obj[key]
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null
}

export function slackTsToIso(ts: string | null | undefined, fallbackNow: Date): string {
  if (!ts) return fallbackNow.toISOString()
  const numeric = Number(ts)
  if (Number.isFinite(numeric) && numeric > 0) {
    return new Date(Math.round(numeric * 1000)).toISOString()
  }
  const parsed = Date.parse(ts)
  return Number.isNaN(parsed) ? fallbackNow.toISOString() : new Date(parsed).toISOString()
}

function compareSlackTs(left: string, right: string): number {
  const leftNum = Number(left)
  const rightNum = Number(right)
  if (Number.isFinite(leftNum) && Number.isFinite(rightNum) && leftNum !== rightNum) {
    return leftNum < rightNum ? -1 : 1
  }
  return left.localeCompare(right)
}

export async function fetchSlackJson(
  fetchImpl: typeof fetch,
  url: string,
  token: string | null,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  }
  if (token && token.trim().length > 0) {
    headers.Authorization = `Bearer ${token.trim()}`
  }
  const signals = signal ? [AbortSignal.timeout(12_000), signal] : [AbortSignal.timeout(12_000)]
  const response = await fetchImpl(url, {
    method: 'GET',
    headers,
    redirect: 'error',
    signal: AbortSignal.any(signals),
  })
  if (!response.ok) {
    throw new Error(`Slack HTTP ${response.status} ${response.statusText}`.trim())
  }
  const json = (await response.json()) as unknown
  const obj = asRecord(json)
  if (!obj) {
    throw new Error('Slack endpoint returned invalid JSON object')
  }
  if (obj.ok === false) {
    throw new Error(`Slack API error: ${strField(obj, 'error') ?? 'unknown_error'}`)
  }
  return obj
}

function containsMentionHandle(text: string, handles: readonly string[]): boolean {
  if (handles.length === 0) return false
  const lower = text.toLowerCase()
  return handles.some((raw) => {
    const clean = raw.trim().toLowerCase()
    if (!clean) return false
    const bare = clean.startsWith('@') ? clean.slice(1) : clean
    return lower.includes(clean) || (bare.length > 0 && (lower.includes(`@${bare}`) || lower.includes(`<@${bare}>`)))
  })
}

export interface PollSlackOptions {
  readonly config: SlackConnectorConfig
  readonly previousCursor: Readonly<Record<string, JsonValue>>
  readonly initialized: boolean
  readonly fetchImpl?: typeof fetch
  readonly now?: Date
}

export interface SlackReadOnlyApi {
  listChannels(): Promise<Record<string, unknown>>
  readChannelHistory(params: {
    readonly channel: string
    readonly limit?: number
    readonly oldest?: string
  }): Promise<Record<string, unknown>>
  searchMessages(params: {
    readonly query: string
    readonly count?: number
  }): Promise<Record<string, unknown>>
}

export async function pollSlackWithClient(options: {
  readonly channelAllowlist: readonly string[]
  readonly mentionHandles: readonly string[]
  readonly previousCursor: Readonly<Record<string, JsonValue>>
  readonly initialized: boolean
  readonly client: SlackReadOnlyApi
  readonly now?: Date
}): Promise<ConnectorPollResult> {
  const { channelAllowlist, mentionHandles, previousCursor, initialized, client, now = new Date() } = options
  if (channelAllowlist.length === 0 && mentionHandles.length === 0) {
    return { changes: [], baselineEstablished: false, nextCursor: { ...previousCursor } }
  }

  const prevCursorsObj = asRecord(previousCursor.channelCursors)
  const nextChannelCursors: Record<string, string> = {}
  if (prevCursorsObj) {
    for (const [k, v] of Object.entries(prevCursorsObj)) {
      if (typeof v === 'string' && v.trim()) nextChannelCursors[k] = v.trim()
    }
  }

  const nameToChannelMap = new Map<string, { id: string; name: string }>()
  const needsDirectoryLookup = channelAllowlist.some(
    (entry) => !SLACK_CHANNEL_ID_REGEX.test(entry.replace(/^#/, '').trim()),
  )
  if (needsDirectoryLookup) {
    try {
      const listJson = await client.listChannels()
      if (Array.isArray(listJson.channels)) {
        for (const rawCh of listJson.channels) {
          const ch = asRecord(rawCh)
          const id = ch ? strField(ch, 'id') : null
          const name = ch ? strField(ch, 'name') : null
          if (id && name) {
            nameToChannelMap.set(name.toLowerCase(), { id, name })
            nameToChannelMap.set(id.toLowerCase(), { id, name })
          }
        }
      }
    } catch {
      // Allow direct channel parameter fallback when custom local proxy serves conversations.history directly.
    }
  }

  const changes: ConnectorChange[] = []
  const fragments: NewAmbientFragmentInput[] = []

  for (const rawEntry of channelAllowlist) {
    const cleanEntry = rawEntry.replace(/^#/, '').trim()
    if (!cleanEntry) continue
    const resolved = nameToChannelMap.get(cleanEntry.toLowerCase())
    const channelId = resolved?.id ?? cleanEntry
    const channelTitle = resolved?.name ? `#${resolved.name}` : (rawEntry.startsWith('#') ? rawEntry.trim() : `#${cleanEntry}`)

    const prevOldest = nextChannelCursors[channelId]
    const historyJson = await client.readChannelHistory({
      channel: channelId,
      limit: 100,
      ...(prevOldest ? { oldest: prevOldest } : {}),
    })

    const rawMessages = Array.isArray(historyJson.messages) ? historyJson.messages : []
    let maxTs = prevOldest ?? null

    for (const rawMsg of rawMessages) {
      const msg = asRecord(rawMsg)
      if (!msg) continue
      const subtype = strField(msg, 'subtype')
      if (subtype === 'channel_join' || subtype === 'channel_leave') continue
      const text = strField(msg, 'text')
      if (!text) continue
      const ts = strField(msg, 'ts')
      if (ts && prevOldest && compareSlackTs(ts, prevOldest) <= 0) {
        continue
      }
      if (ts && (!maxTs || compareSlackTs(ts, maxTs) > 0)) {
        maxTs = ts
      }

      const profile = asRecord(msg.user_profile)
      const sender =
        (profile ? (strField(profile, 'display_name') ?? strField(profile, 'real_name')) : null)
        ?? strField(msg, 'username')
        ?? strField(msg, 'user')
        ?? 'slack-user'

      const threadTs = strField(msg, 'thread_ts')
      const mentioned = containsMentionHandle(text, mentionHandles)
      const objectId = threadTs ? `slack:${channelId}:${threadTs}` : `slack:${channelId}`
      const tsIso = slackTsToIso(ts, now)
      const metadata = {
        channelId,
        channelTitle,
        slackTs: ts,
        threadTs,
        mentioned,
      }

      fragments.push({
        source: 'slack',
        threadId: objectId,
        threadTitle: channelTitle,
        sender,
        timestamp: tsIso,
        content: text,
        metadata,
      })

      if (initialized) {
        changes.push({
          objectId,
          observation: `${channelTitle} ${sender}: ${text}`,
          observedAt: tsIso,
          sender,
          title: channelTitle,
          channel: channelTitle,
          metadata,
        })
      }
    }

    if (maxTs) {
      nextChannelCursors[channelId] = maxTs
    }
  }

  let mentionWatermark = typeof previousCursor.mentionWatermark === 'string'
    ? previousCursor.mentionWatermark
    : null
  if (mentionHandles.length > 0 && channelAllowlist.length === 0) {
    let nextMentionMax = mentionWatermark
    for (const handle of mentionHandles) {
      const clean = handle.trim()
      if (!clean) continue
      const searchJson = await client.searchMessages({ query: clean, count: 50 })
      const messagesObj = asRecord(searchJson.messages)
      const matches = Array.isArray(messagesObj?.matches)
        ? messagesObj.matches
        : (Array.isArray(searchJson.matches) ? searchJson.matches : [])

      for (const rawMatch of matches) {
        const m = asRecord(rawMatch)
        if (!m) continue
        const text = strField(m, 'text')
        if (!text) continue
        const ts = strField(m, 'ts')
        if (ts && mentionWatermark && compareSlackTs(ts, mentionWatermark) <= 0) continue
        if (ts && (!nextMentionMax || compareSlackTs(ts, nextMentionMax) > 0)) {
          nextMentionMax = ts
        }

        const chObj = asRecord(m.channel)
        const chId = (chObj ? strField(chObj, 'id') : null) ?? 'mentions'
        const chName = (chObj ? strField(chObj, 'name') : null) ?? 'mentions'
        const sender = strField(m, 'username') ?? strField(m, 'user') ?? 'slack-user'
        const tsIso = slackTsToIso(ts, now)
        const metadata = { channelId: chId, slackTs: ts, mentioned: true }

        fragments.push({
          source: 'slack',
          threadId: `slack:${chId}`,
          threadTitle: `#${chName}`,
          sender,
          timestamp: tsIso,
          content: text,
          metadata,
        })

        if (initialized) {
          changes.push({
            objectId: `slack:${chId}`,
            observation: `#${chName} ${sender}: ${text}`,
            observedAt: tsIso,
            sender,
            title: `#${chName}`,
            ...(chObj && strField(chObj, 'name') ? { channel: `#${chName}` } : {}),
            metadata,
          })
        }
      }
    }
    mentionWatermark = nextMentionMax
  }

  return {
    changes: initialized ? changes : [],
    fragments,
    baselineEstablished: !initialized,
    nextCursor: {
      channelCursors: nextChannelCursors,
      ...(mentionWatermark ? { mentionWatermark } : {}),
    },
  }
}

export function pollSlackConnector(
  options: PollSlackOptions,
): Effect.Effect<ConnectorPollResult, AmbientConnectorError> {
  return Effect.tryPromise({
    try: async (): Promise<ConnectorPollResult> => {
      const { config, previousCursor, initialized, fetchImpl = fetch, now = new Date() } = options
      if (!config.enabled) {
        return { changes: [], baselineEstablished: false, nextCursor: { ...previousCursor } }
      }
      const baseUrl = (config.endpointUrl?.trim() || 'https://slack.com/api').replace(/\/+$/, '')
      const client: SlackReadOnlyApi = {
        listChannels: () =>
          fetchSlackJson(
            fetchImpl,
            `${baseUrl}/conversations.list?types=public_channel,private_channel&limit=200`,
            config.token,
          ),
        readChannelHistory: ({ channel, limit = 100, oldest }) => {
          const params = new URLSearchParams({ channel, limit: String(limit) })
          if (oldest) params.set('oldest', oldest)
          return fetchSlackJson(
            fetchImpl,
            `${baseUrl}/conversations.history?${params.toString()}`,
            config.token,
          )
        },
        searchMessages: ({ query, count = 50 }) => {
          const params = new URLSearchParams({
            query,
            sort: 'timestamp',
            sort_dir: 'desc',
            count: String(count),
          })
          return fetchSlackJson(
            fetchImpl,
            `${baseUrl}/search.messages?${params.toString()}`,
            config.token,
          )
        },
      }
      return await pollSlackWithClient({
        channelAllowlist: config.channelAllowlist,
        mentionHandles: config.mentionHandles,
        previousCursor,
        initialized,
        client,
        now,
      })
    },
    catch: (error) => new AmbientConnectorError({
      connector: 'slack',
      message: error instanceof Error ? error.message : String(error),
    }),
  })
}
