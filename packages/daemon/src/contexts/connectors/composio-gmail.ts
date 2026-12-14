import type { JsonValue, SensorEvent, SensorFragmentInput, SourceId } from '@damiao/contracts'
import type { SensorPlugin } from './sensor-runtime.js'
import { isPlainObject } from './store-utils.js'

export const GMAIL_FETCH_EMAILS = 'GMAIL_FETCH_EMAILS'
export const GMAIL_FETCH_MESSAGE = 'GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID'
const GMAIL_LIST_MESSAGES = 'GMAIL_LIST_MESSAGES'
export const GMAIL_READ_ONLY_TOOLS = [GMAIL_FETCH_EMAILS, GMAIL_LIST_MESSAGES, GMAIL_FETCH_MESSAGE] as const

const DEFAULT_QUERY = 'in:inbox'
const DEFAULT_MAX_RESULTS = 20
const MAX_SEEN_IDS = 500

function asText(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() || null : null
}

function gmailToolData(result: unknown): Record<string, unknown> {
  if (!isPlainObject(result) || result.isError === true) throw new Error('Gmail MCP tool call failed.')

  let payload: unknown = result.structuredContent ?? result
  if (payload === result && Array.isArray(result.content)) {
    const block = result.content.find((item) => isPlainObject(item) && item.type === 'text')
    if (isPlainObject(block) && typeof block.text === 'string') {
      try {
        payload = JSON.parse(block.text)
      } catch {
        throw new Error('Gmail MCP tool did not return JSON.')
      }
    }
  }

  if (!isPlainObject(payload) || payload.successful === false || payload.error) {
    throw new Error('Gmail MCP tool returned an error.')
  }
  return isPlainObject(payload.data) ? payload.data : payload
}

function messageTimestamp(message: Record<string, unknown>): number {
  const internalDate = Number(message.internalDate)
  if (internalDate > 0 && Number.isFinite(new Date(internalDate).getTime())) return internalDate
  return Date.parse(asText(message.messageTimestamp) ?? '')
}

function messageHeader(message: Record<string, unknown>, name: string): string | null {
  if (!isPlainObject(message.payload) || !Array.isArray(message.payload.headers)) return null
  const header = message.payload.headers.find((field) => isPlainObject(field) && asText(field.name)?.toLowerCase() === name)
  return isPlainObject(header) ? asText(header.value) : null
}

export function createComposioGmailSensorPlugin(
  id: SourceId, connectorId: SourceId, label: string,
): SensorPlugin {
  return {
    id,
    connectorId,
    fixedConnector: true,
    name: `Gmail 新邮件 · ${label}`,
    description: '通过此 Gmail 账户的只读 MCP 工具检查新邮件。',
    mode: 'pull',
    defaultIntervalSec: 120,
    builtIn: false,
    configSchema: [
      { key: 'query', type: 'string', defaultValue: DEFAULT_QUERY, label: 'Gmail 检索条件' },
      { key: 'maxResults', type: 'number', defaultValue: DEFAULT_MAX_RESULTS, label: '每次拉取上限' },
      { key: 'onlyUnread', type: 'boolean', defaultValue: true, label: '仅关注未读邮件' },
      { key: 'selfEmail', type: 'string', defaultValue: '', label: '我的邮箱地址（可选）' },
    ],
    async poll({ connector, config, cursor, baselineEstablished, signal, now }) {
      if (connector?.connectorId !== connectorId) throw new Error('The Gmail sensor requires its own MCP connector.')
      const tools = await connector.listTools()
      const readTool = (name: string) => tools.find((tool) => tool.readOnly && tool.name.toUpperCase() === name)
      const fetchEmails = readTool(GMAIL_FETCH_EMAILS)
      const listMessages = fetchEmails ?? readTool(GMAIL_LIST_MESSAGES)
      const fetchMessage = readTool(GMAIL_FETCH_MESSAGE)
      // Gmail sessions preload direct tools. Generic Composio meta-tools can execute writes.
      if (!listMessages || (!fetchEmails && !fetchMessage)) {
        throw new Error('Gmail MCP must expose a direct read-only Gmail message search tool.')
      }

      const query = asText(config.query) ?? DEFAULT_QUERY
      const search = config.onlyUnread === false ? query : `(${query}) is:unread`
      const limit = typeof config.maxResults === 'number' && Number.isFinite(config.maxResults)
        ? Math.max(1, Math.min(MAX_SEEN_IDS, Math.trunc(config.maxResults)))
        : DEFAULT_MAX_RESULTS
      const args: Record<string, JsonValue> = {
        user_id: 'me',
        max_results: limit,
        ...(fetchEmails ? { query: search, include_payload: false, verbose: false } : { q: search }),
      }
      signal.throwIfAborted()
      const data = gmailToolData(await connector.callReadOnly(listMessages.name, args))
      const messages = data.messages ?? (data.resultSizeEstimate === 0 ? [] : null)
      if (!Array.isArray(messages)) throw new Error('Gmail MCP result is missing its message list.')

      const sameSearch = baselineEstablished && (cursor.search === undefined || cursor.search === search)
      const baselineAt = sameSearch && typeof cursor.baselineAt === 'number' ? cursor.baselineAt : now.getTime()
      const seen = new Set(sameSearch && Array.isArray(cursor.seenIds)
        ? cursor.seenIds.filter((value) => typeof value === 'string')
        : [])
      const currentIds = new Set<string>()
      const events: SensorEvent[] = []
      const fragments: SensorFragmentInput[] = []

      for (const entry of messages.slice(0, limit)) {
        if (!isPlainObject(entry)) throw new Error('Invalid Gmail message in MCP result.')
        const msgId = asText(entry.messageId) ?? asText(entry.id)
        if (!msgId) throw new Error('Gmail MCP message is missing its ID.')
        if (currentIds.has(msgId)) continue
        currentIds.add(msgId)
        if (!sameSearch || seen.has(msgId)) continue

        signal.throwIfAborted()
        const message = !fetchEmails && fetchMessage
          ? gmailToolData(await connector.callReadOnly(fetchMessage.name, { user_id: 'me', message_id: msgId, format: 'metadata' }))
          : entry
        const timestamp = messageTimestamp(message)
        if (Number.isFinite(timestamp) && timestamp < baselineAt) continue

        const observedAt = Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : now.toISOString()
        const objectId = `gmail:${connectorId}:${msgId}`
        const threadId = `gmail:${connectorId}:${asText(message.threadId) ?? asText(entry.threadId) ?? msgId}`
        const sender = asText(message.sender) ?? asText(message.from) ?? messageHeader(message, 'from') ?? 'Gmail'
        const title = asText(message.subject) ?? messageHeader(message, 'subject') ?? '无主题'
        const preview = (isPlainObject(message.preview) ? asText(message.preview.body) : asText(message.preview))
          ?? asText(message.messageText)?.slice(0, 500)
          ?? asText(message.snippet)
        const observation = preview ? `${title}\n${preview}` : title
        const metadata = { messageId: msgId }
        events.push({ objectId, source: connectorId, observation, observedAt, sender, title, threadId, metadata })
        const self = asText(config.selfEmail)?.toLowerCase()
        const recipients = asText(message.to) ?? messageHeader(message, 'to') ?? ''
        const directed = !!self && recipients.toLowerCase().split(/[,\s<>]+/).includes(self)
        fragments.push({ source: connectorId, threadId, threadTitle: title, sender, timestamp: observedAt, content: observation, metadata,
          directed, facts: [{ object: threadId, state: 'progressed', firsthand: false, summary: title, actor: sender }] })
      }

      return {
        nextCursor: { seenIds: [...new Set([...currentIds, ...seen])].slice(0, MAX_SEEN_IDS), search, baselineAt },
        baselineEstablished: true,
        events,
        fragments,
      }
    },
  }
}
