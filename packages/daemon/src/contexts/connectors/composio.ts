import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Composio, type ConnectedAccountStatus, type ToolRouterSession } from '@composio/core'
import {
  ComposioManagedAccount,
  ConflictError,
  NotFoundError,
  SourceId,
  StartComposioAuthInput,
  ValidationError,
  type ComposioAccountStatus,
  type ComposioCatalogItem,
  type ComposioStatusSnapshot,
  type DeleteComposioAccountResult,
  type PollComposioAuthResult,
  type StartComposioAuthResult,
  type UpdateComposioConfigInput,
} from '@damiao/contracts'
import { Schema } from 'effect'
import { validateHttpBaseUrl } from './connector-utils.js'
import {
  GMAIL_FETCH_EMAILS,
  GMAIL_FETCH_MESSAGE,
  GMAIL_READ_ONLY_TOOLS,
  createComposioGmailSensorPlugin,
} from './composio-gmail.js'
import { createComposioCalendarSensorPlugin, GOOGLECALENDAR_READ_ONLY_TOOLS } from './composio-calendar.js'
import { AmbientConnectorError } from './domain.js'
import { createMcpConnectorRegistration, type McpClientPool } from './mcp-pool.js'
import type { ConnectorRegistry } from './registry.js'
import type { SensorRuntime } from './sensor-runtime.js'
import {
  MIN_SCRUB_SECRET_LENGTH,
  REDACTED_SECRET_PLACEHOLDER,
  atomicWriteJsonFile,
  createDirectoryAsyncLock,
  createKeyedAsyncLock,
  isPlainObject,
  scrubSecretsFromText,
} from './store-utils.js'

export const COMPOSIO_CATALOG: readonly ComposioCatalogItem[] = [
  { slug: 'gmail', name: 'Gmail', description: '邮件', category: 'mail', supportsMultiAccount: true, supportsSensor: true },
  { slug: 'googlecalendar', name: 'Google Calendar', description: '日历和日程', category: 'calendar', supportsMultiAccount: true, supportsSensor: true },
  { slug: 'notion', name: 'Notion', description: '页面和数据库', category: 'docs', supportsMultiAccount: true, supportsSensor: false },
  { slug: 'linear', name: 'Linear', description: '项目和工单', category: 'issues', supportsMultiAccount: true, supportsSensor: false },
]

/** Toolkits that come with a read-only sensor, by the prefix of the sensor's id. */
const SENSOR_PREFIX: Partial<Record<string, string>> = { gmail: 'gmail', googlecalendar: 'calendar' }

/** The sensor an active account of a sensing toolkit gets: `<prefix>-<connector suffix>`, the same for new and restored accounts. */
const sensorIdOf = (account: Pick<StoredAccount, 'toolkit' | 'connectorId'>) => (SENSOR_PREFIX[account.toolkit]
  ? decodeSourceId(`${SENSOR_PREFIX[account.toolkit]}-${account.connectorId.split('-').at(-1)}`) : null)

/** The read-only tools a toolkit's connector may call; empty for toolkits without a curated list. */
const readOnlyToolsOf = (toolkit: string): string[] => (toolkit === 'gmail' ? [...GMAIL_READ_ONLY_TOOLS]
  : toolkit === 'googlecalendar' ? [...GOOGLECALENDAR_READ_ONLY_TOOLS] : [])

interface ComposioMcpEndpoint {
  readonly type: 'http' | 'sse'
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
}

interface ComposioOAuthSession {
  readonly id: string
  authorize(toolkit: string): Promise<{ readonly redirectUrl: string | null; readonly connectedAccountId: string }>
}

export interface ComposioClientAdapter {
  createSession(accountScope: string, toolkit: string): Promise<ComposioOAuthSession>
  getConnectedAccountStatus(connectedAccountId: string): Promise<{ readonly status: ComposioAccountStatus; readonly error?: string | null }>
  deleteConnectedAccount(connectedAccountId: string): Promise<void>
  resumeSessionMcp(sessionId: string): Promise<ComposioMcpEndpoint>
}

export type ComposioClientFactory = (apiKey: string) => ComposioClientAdapter

function mapAccountStatus(status: ConnectedAccountStatus): ComposioAccountStatus {
  switch (status) {
    case 'ACTIVE': return 'active'
    case 'INITIATED':
    case 'INITIALIZING': return 'pending'
    case 'EXPIRED': return 'expired'
    default: return 'failed'
  }
}

function createSdkAdapter(apiKey: string): ComposioClientAdapter {
  const composio = new Composio({ apiKey, allowTracking: false })
  const requestOptions = () => ({ signal: AbortSignal.timeout(10_000) })
  return {
    async createSession(accountScope, toolkit) {
      const session = await composio.create(accountScope, {
        toolkits: [toolkit],
        mcp: true,
        manageConnections: false,
        sandbox: { enable: false },
        ...(toolkit === 'gmail' ? { preload: { tools: [GMAIL_FETCH_EMAILS, GMAIL_FETCH_MESSAGE] } }
          : toolkit === 'googlecalendar' ? { preload: { tools: [...GOOGLECALENDAR_READ_ONLY_TOOLS] } } : {}),
      }, requestOptions())
      // The SDK's Session interface omits the request options declared on the implementing class.
      const authorize: typeof ToolRouterSession.prototype.authorize = session.authorize.bind(session)
      return {
        id: session.sessionId,
        async authorize(slug) {
          const request = await authorize(slug, undefined, requestOptions())
          return { redirectUrl: request.redirectUrl ?? null, connectedAccountId: request.id }
        },
      }
    },
    async getConnectedAccountStatus(connectedAccountId) {
      const account = await composio.connectedAccounts.get(connectedAccountId, requestOptions())
      return {
        status: account.isDisabled ? 'failed' : mapAccountStatus(account.status),
        error: account.statusReason,
      }
    },
    async deleteConnectedAccount(connectedAccountId) {
      // The SDK's delete wrapper omits revoke_on_delete. Revoke the upstream grant before deleting the record.
      try {
        await composio.connectedAccounts.revoke(connectedAccountId, requestOptions())
      } catch (error) {
        console.warn('[Composio] Could not revoke upstream credentials:', sdkErrorMessage(error, apiKey))
      }
      const result = await composio.connectedAccounts.delete(connectedAccountId, requestOptions())
      if (!result.success) throw new Error('Composio did not delete the connected account.')
    },
    async resumeSessionMcp(sessionId) {
      const { type, url, headers } = (await composio.use(sessionId, { mcp: true }, requestOptions())).mcp
      return { type, url, headers: headers ?? {} }
    },
  }
}

const StoredAccount = Schema.Struct({
  ...ComposioManagedAccount.fields,
  accountScope: Schema.String,
  replaceAuthId: Schema.optionalKey(ComposioManagedAccount.fields.authId),
  deleting: Schema.optionalKey(Schema.Boolean),
})
type StoredAccount = typeof StoredAccount.Type
const ComposioStore = Schema.Struct({
  apiKey: Schema.NullOr(Schema.String),
  accounts: Schema.Array(StoredAccount),
})
type ComposioStore = typeof ComposioStore.Type

const decodeStore = Schema.decodeUnknownSync(ComposioStore)
const decodeAccount = Schema.decodeUnknownSync(ComposioManagedAccount)
const decodeStartInput = Schema.decodeUnknownSync(StartComposioAuthInput)
const decodeSourceId = Schema.decodeUnknownSync(SourceId)
const withStoreLock = createDirectoryAsyncLock()
const withAuthLock = createKeyedAsyncLock()
const projectApiKeyHint = '此处请填写 Open Platform 项目设置（Settings → API Keys）中以 ak_ 开头的 Project API Key。'
const connectKeyError = `检测到 ck_ 开头的 Composio Connect Key；${projectApiKeyHint}`

function displayName(toolkit: string): string {
  return COMPOSIO_CATALOG.find((item) => item.slug === toolkit)?.name ?? toolkit
}

function requireApiKey(store: ComposioStore): string {
  if (!store.apiKey) throw new ValidationError({ message: '请先保存 Composio API Key，再发起或继续授权。' })
  if (/^ck_/i.test(store.apiKey.trim())) throw new ValidationError({ message: connectKeyError })
  return store.apiKey
}

function sdkErrorStatus(error: unknown): number | undefined {
  if (!isPlainObject(error)) return undefined
  const status = error.status ?? error.statusCode
  return typeof status === 'number' ? status : undefined
}

function sdkErrorMessage(error: unknown, apiKey: string | null): string {
  const message = isPlainObject(error) && typeof error.message === 'string' ? error.message : String(error)
  if (sdkErrorStatus(error) === 401 || /APIKey_InvalidAPIKey|invalid[\s_-]*api[\s_-]*key/i.test(message)) {
    return `Composio API Key 无效。${projectApiKeyHint}`
  }
  return scrubComposioErrorText(message, apiKey)
}

function scrubComposioErrorText(message: string, apiKey: string | null): string {
  if (apiKey && apiKey.length < MIN_SCRUB_SECRET_LENGTH) {
    return message.replaceAll(apiKey, REDACTED_SECRET_PLACEHOLDER)
  }
  return scrubSecretsFromText(message, apiKey ? [apiKey] : [])
}

const transientSdkErrors = /^(?:RateLimitError|APIConnection(?:Timeout)?Error|ComposioRequestCancelledError|TimeoutError|ETIMEDOUT|ECONNRESET|ECONNREFUSED)$/

function isTransientSdkError(error: unknown, status: number | undefined): boolean {
  if (status !== undefined) return status === 408 || status === 429 || status >= 500
  if (!isPlainObject(error)) return false
  return [error.name, error.constructor?.name, error.code].some((value) =>
    typeof value === 'string' && transientSdkErrors.test(value),
  )
}

function canReplace(account: StoredAccount): boolean {
  return account.status === 'failed' || account.status === 'expired'
}

interface ComposioManagerOptions {
  readonly directory: string
  readonly connectorRegistry: ConnectorRegistry
  readonly sensorRuntime: SensorRuntime
  readonly mcpPool: McpClientPool
  readonly createClient?: ComposioClientFactory
}

export class ComposioManager {
  private readonly path: string
  private readonly createClient: ComposioClientFactory

  constructor(private readonly options: ComposioManagerOptions) {
    this.path = join(options.directory, 'connectors', 'composio.json')
    this.createClient = options.createClient ?? createSdkAdapter
  }

  private async readStore(): Promise<ComposioStore> {
    try {
      return decodeStore(JSON.parse(await readFile(this.path, 'utf8')))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { apiKey: null, accounts: [] }
      throw new ValidationError({ message: '无法读取 Composio 本地配置。' })
    }
  }

  private saveStore(store: ComposioStore): Promise<void> {
    return atomicWriteJsonFile(this.path, store, 'composio')
  }

  private snapshot(store: ComposioStore): ComposioStatusSnapshot {
    return {
      hasApiKey: Boolean(store.apiKey),
      apiKey: store.apiKey ? REDACTED_SECRET_PLACEHOLDER : null,
      catalog: COMPOSIO_CATALOG,
      accounts: store.accounts.filter((account) => !account.deleting).map((account) => decodeAccount(account)),
    }
  }

  private replaceAccount(store: ComposioStore, account: StoredAccount): Promise<void> {
    return this.saveStore({
      ...store,
      accounts: store.accounts.map((item) => item.authId === account.authId ? account : item),
    })
  }

  private async withClient<Value>(apiKey: string, call: (client: ComposioClientAdapter) => Promise<Value>): Promise<Value> {
    try {
      return await call(this.createClient(apiKey))
    } catch (error) {
      const message = sdkErrorMessage(error, apiKey)
      const status = sdkErrorStatus(error)
      if (isTransientSdkError(error, status)) {
        throw new AmbientConnectorError({ connector: 'composio', message })
      }
      if (status === 404) throw new NotFoundError({ message })
      if (status === 409) throw new ConflictError({ message })
      throw new ValidationError({ message })
    }
  }

  async getStatus(): Promise<ComposioStatusSnapshot> {
    return this.snapshot(await this.readStore())
  }

  async updateConfig(input: UpdateComposioConfigInput): Promise<ComposioStatusSnapshot> {
    const apiKey = input.apiKey?.trim() || null
    if (apiKey && /^ck_/i.test(apiKey)) throw new ValidationError({ message: connectKeyError })
    return await withStoreLock(this.options.directory, async () => {
      const store = await this.readStore()
      if (apiKey === REDACTED_SECRET_PLACEHOLDER) return this.snapshot(store)
      const next = { ...store, apiKey }
      if (apiKey !== store.apiKey) await this.saveStore(next)
      for (const account of next.accounts) {
        if (account.status === 'active' && !account.deleting) await this.syncProjectKey(account, apiKey)
      }
      return this.snapshot(next)
    })
  }

  async startAuth(input: StartComposioAuthInput): Promise<StartComposioAuthResult> {
    const { toolkit, label: requestedLabel, replaceAuthId } = decodeStartInput(input)
    const store = await this.readStore()
    const apiKey = requireApiKey(store)
    if (replaceAuthId) {
      const previous = store.accounts.find((item) => item.authId === replaceAuthId && !item.deleting)
      if (!previous) throw new NotFoundError({ message: '待重试的 Composio 授权记录不存在。' })
      if (previous.toolkit !== toolkit || !canReplace(previous)) {
        throw new ConflictError({ message: '只能重试同一应用下失败或过期的授权。' })
      }
    }
    const uuid = randomUUID()
    const authId = `cauth_${uuid}`
    // Leave space for the unique suffix even for the longest custom toolkit slug.
    const suffix = uuid.replaceAll('-', '').slice(0, 20)
    const connectorId = decodeSourceId(`mcp:composio-${toolkit.slice(0, 30)}-${suffix}`)
    const accountScope = `damiao:${toolkit}:${uuid}`
    const label = requestedLabel || displayName(toolkit)
    const { sessionId, ...authorization } = await this.withClient(apiKey, async (client) => {
      const session = await client.createSession(accountScope, toolkit)
      return { sessionId: session.id, ...await session.authorize(toolkit) }
    })
    if (!authorization.redirectUrl) throw new ValidationError({ message: 'Composio did not return an OAuth redirect URL.' })
    const redirectUrl = validateHttpBaseUrl(authorization.redirectUrl, 'Composio OAuth redirect', { stripTrailingSlash: false })
    const connectedAccountId = authorization.connectedAccountId
    const now = new Date().toISOString()
    const account: StoredAccount = {
      authId, connectorId, accountScope, toolkit, label, connectedAccountId,
      sessionId, sensorId: null, status: 'pending', error: null, createdAt: now, updatedAt: now,
      ...(replaceAuthId ? { replaceAuthId } : {}),
    }
    await withStoreLock(this.options.directory, async () => {
      const store = await this.readStore()
      if (store.apiKey !== apiKey) throw new ConflictError({ message: 'Composio API Key 已变更，请重新发起授权。' })
      await this.saveStore({ ...store, accounts: [...store.accounts, account] })
    })
    return { authId, connectorId, toolkit, label, redirectUrl, connectedAccountId, status: account.status }
  }

  private async assembleActiveAccount(account: StoredAccount, apiKey: string | null, endpoint?: ComposioMcpEndpoint): Promise<void> {
    await this.assembleAccount(account, apiKey, endpoint)
    if (!account.replaceAuthId || !this.options.connectorRegistry.getPlugin(account.connectorId)) return

    let store = await this.readStore()
    const superseded: StoredAccount[] = []
    for (let id: string | undefined = account.replaceAuthId; id;) {
      const previous = store.accounts.find((item) => item.authId === id)
      if (!previous || previous.toolkit !== account.toolkit || !canReplace(previous)) break
      superseded.unshift(previous)
      id = previous.replaceAuthId
    }
    for (const previous of superseded) {
      const sharesRemoteAccount = store.accounts.some((item) =>
        item.authId !== previous.authId && !item.deleting && item.status === 'active'
        && item.connectedAccountId === previous.connectedAccountId,
      )
      store = await this.removeAccount(store, sharesRemoteAccount ? { ...previous, connectedAccountId: null } : previous)
    }
  }

  private async assembleAccount(account: StoredAccount, apiKey: string | null, endpoint?: ComposioMcpEndpoint): Promise<void> {
    const { connectorRegistry, sensorRuntime, mcpPool } = this.options
    const plugin = connectorRegistry.getPlugin(account.connectorId)
    if (plugin?.kind === 'mcp' && plugin.managedBy === 'composio') return
    if (plugin) throw new ConflictError({ message: 'The Composio connector ID is already registered.' })
    const current = await connectorRegistry.getRawConfig(account.connectorId).catch((error) => {
      if (error instanceof NotFoundError) return null
      throw error
    })
    if (!current && !endpoint) {
      if (!apiKey || !account.sessionId) return
      const sessionId = account.sessionId
      endpoint = await this.withClient(apiKey, (client) => client.resumeSessionMcp(sessionId))
    }
    const url = endpoint && validateHttpBaseUrl(endpoint.url, 'Composio MCP endpoint', { stripTrailingSlash: false })
    connectorRegistry.register(createMcpConnectorRegistration({
      id: account.connectorId,
      name: `${displayName(account.toolkit)} · ${account.label}`,
      description: '通过 Composio OAuth 连接。',
      icon: account.toolkit,
      managedBy: 'composio',
      accountLabel: account.label,
      mcpPool,
    }))
    try {
      if (endpoint && url) {
        await connectorRegistry.updateConfig(account.connectorId, {
          enabled: true,
          config: {
            transport: endpoint.type,
            url,
            headers: endpoint.headers,
            readOnlyTools: readOnlyToolsOf(account.toolkit),
            composio: {
              toolkit: account.toolkit,
              label: account.label,
              connectedAccountId: account.connectedAccountId,
              sessionId: account.sessionId,
            },
          },
        })
      }
      await this.syncProjectKey(account, apiKey)
      await this.syncReadOnlyTools(account)
      if (account.sensorId) {
        sensorRuntime.register(account.toolkit === 'googlecalendar'
          ? createComposioCalendarSensorPlugin(account.sensorId, account.connectorId, account.label)
          : createComposioGmailSensorPlugin(account.sensorId, account.connectorId, account.label))
      }
    } catch (error) {
      connectorRegistry.unregister(account.connectorId)
      throw error
    }
  }

  /** A connector saved before its toolkit had a curated read-only list (calendar before P3) gets the current one. */
  private async syncReadOnlyTools(account: StoredAccount): Promise<void> {
    const expected = readOnlyToolsOf(account.toolkit)
    if (expected.length === 0) return
    await this.options.connectorRegistry.updateConfigWith(account.connectorId, (stored) => {
      if (!stored) return null
      const current = Array.isArray(stored.config.readOnlyTools) ? stored.config.readOnlyTools : []
      return current.length === expected.length && expected.every((tool) => current.includes(tool)) ? null : { config: { readOnlyTools: expected } }
    })
  }

  /**
   * An active account of a sensing toolkit restored without a sensor (a calendar connected before calendars could
   * sense) gets one now, named as a new account's would be, and the store remembers it.
   */
  private async withSensor(account: StoredAccount): Promise<StoredAccount> {
    const sensorId = account.status === 'active' && account.sensorId === null ? sensorIdOf(account) : null
    if (!sensorId) return account
    const next: StoredAccount = { ...account, sensorId, updatedAt: new Date().toISOString() }
    await this.replaceAccount(await this.readStore(), next)
    return next
  }

  private async syncProjectKey(account: StoredAccount, apiKey: string | null): Promise<void> {
    const registry = this.options.connectorRegistry
    if (!registry.getPlugin(account.connectorId)) return
    await registry.updateConfigWith(account.connectorId, (stored) => {
      if (!stored) return null
      const headers = isPlainObject(stored.config.headers) ? stored.config.headers : {}
      if ((headers['x-api-key'] ?? null) === apiKey) return null
      const nextHeaders = { ...headers }
      if (apiKey) nextHeaders['x-api-key'] = apiKey
      else delete nextHeaders['x-api-key']
      return { config: { headers: nextHeaders } }
    })
  }

  private async pollResult(account: StoredAccount): Promise<PollComposioAuthResult> {
    const { connectorRegistry, sensorRuntime } = this.options
    const connector = connectorRegistry.getPlugin(account.connectorId)
      ? await connectorRegistry.getStatus(account.connectorId, account.sensorId ? [account.sensorId] : [])
      : null
    const sensor = account.sensorId && sensorRuntime.getPlugin(account.sensorId)
      ? await sensorRuntime.getStatus(account.sensorId)
      : null
    return { account: decodeAccount(account), connector, sensor }
  }

  async pollAuth(authId: string): Promise<PollComposioAuthResult> {
    return await withAuthLock(`${this.path}:${authId}`, async () => {
      const store = await this.readStore()
      const account = store.accounts.find((item) => item.authId === authId && !item.deleting)
      if (!account) throw new NotFoundError({ message: 'Composio 授权记录不存在。' })
      if (account.status === 'active') {
        const restored = await withStoreLock(this.options.directory, async () => {
          const current = await this.withSensor(account)
          await this.assembleActiveAccount(current, (await this.readStore()).apiKey)
          return current
        })
        return await this.pollResult(restored)
      }
      if (account.status !== 'pending') return await this.pollResult(account)
      const apiKey = requireApiKey(store)
      const { connectedAccountId, sessionId } = account
      if (!connectedAccountId || !sessionId) throw new ValidationError({ message: 'Composio 授权记录不完整。' })
      const { remote, endpoint } = await this.withClient(apiKey, async (client) => {
        const remote = await client.getConnectedAccountStatus(connectedAccountId)
        const endpoint = remote.status === 'active' ? await client.resumeSessionMcp(sessionId) : undefined
        return { remote, endpoint }
      })
      if (remote.status === 'pending') return await this.pollResult(account)

      const next: StoredAccount = {
        ...account,
        status: remote.status,
        sensorId: remote.status === 'active' ? sensorIdOf(account) : null,
        error: remote.status === 'active' ? null : scrubComposioErrorText(remote.error ?? `Composio authorization ${remote.status}.`, apiKey),
        updatedAt: new Date().toISOString(),
      }
      await withStoreLock(this.options.directory, async () => {
        const latest = await this.readStore()
        if (latest.apiKey !== apiKey) throw new ConflictError({ message: 'Composio API Key 已变更，请重试。' })
        // Record the OAuth outcome first so an interrupted local assembly can be retried.
        await this.replaceAccount(latest, next)
        if (endpoint) await this.assembleActiveAccount(next, apiKey, endpoint)
      })
      if (endpoint) await this.options.connectorRegistry.probe(next.connectorId, 5_000).catch(() => {})
      return await this.pollResult(next)
    })
  }

  private async cleanAccount(account: StoredAccount, apiKey: string | null): Promise<void> {
    if (account.connectedAccountId) {
      try {
        if (!apiKey) throw new Error('Composio API Key is missing.')
        await this.createClient(apiKey).deleteConnectedAccount(account.connectedAccountId)
      } catch (error) {
        console.warn('[Composio] Could not delete remote account:', account.connectorId, sdkErrorMessage(error, apiKey))
      }
    }
    await this.options.connectorRegistry.remove(account.connectorId)
    if (account.sensorId) await this.options.sensorRuntime.remove(account.sensorId)
  }

  private async removeAccount(store: ComposioStore, account: StoredAccount): Promise<ComposioStore> {
    // Retain enough state to finish an interrupted deletion on startup.
    await this.replaceAccount(store, { ...account, deleting: true })
    await this.cleanAccount(account, store.apiKey)
    const next = { ...store, accounts: store.accounts.filter((item) => item.authId !== account.authId) }
    await this.saveStore(next)
    return next
  }

  async deleteAccount(connectorId: SourceId): Promise<DeleteComposioAccountResult> {
    const original = (await this.readStore()).accounts.find((account) => account.connectorId === connectorId)
    if (!original) throw new NotFoundError({ message: 'Composio 账户不存在。' })
    return await withAuthLock(`${this.path}:${original.authId}`, () =>
      withStoreLock(this.options.directory, async () => {
        const store = await this.readStore()
        const account = store.accounts.find((item) => item.authId === original.authId)
        if (!account) return { ok: true, connectorId, sensorId: original.sensorId }
        await this.removeAccount(store, account)
        return { ok: true, connectorId, sensorId: account.sensorId }
      }),
    )
  }

  async rehydrate(): Promise<void> {
    await withStoreLock(this.options.directory, async () => {
      const store = await this.readStore()
      for (const account of store.accounts) {
        try {
          if (account.deleting) {
            await this.removeAccount(await this.readStore(), account)
          } else if (account.status === 'active') {
            await this.assembleActiveAccount(await this.withSensor(account), store.apiKey)
          }
        } catch (error) {
          console.warn('[Composio] Could not restore account:', account.connectorId, sdkErrorMessage(error, store.apiKey))
        }
      }
    })
  }
}
