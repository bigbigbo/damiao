import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import {
  ComposioStatusSnapshot,
  ConnectorsV2ListPayload,
  DeleteComposioAccountResult,
  LocalCliProbesSnapshot,
  PollComposioAuthResult,
  SensorRunResultPayload,
  StartComposioAuthResult,
  type ComposioAccountStatus,
} from '@damiao/contracts'
import { Effect, Layer, Schema } from 'effect'
import { collectEnabledConnectorBrainTools } from '../src/contexts/connectors/tool-bridge.js'
import { probeCodingClis, probeLocalClis } from '../src/contexts/connectors/cli-probes.js'
import type { ComposioClientFactory } from '../src/contexts/connectors/composio.js'
import { GMAIL_FETCH_EMAILS, GMAIL_FETCH_MESSAGE } from '../src/contexts/connectors/composio-gmail.js'
import { GOOGLECALENDAR_READ_ONLY_TOOLS } from '../src/contexts/connectors/composio-calendar.js'
import { AmbientContextService } from '../src/contexts/connectors/domain.js'
import { createMcpConnectorRegistration } from '../src/contexts/connectors/mcp-pool.js'
import { connectorRegistryFilePath, SensorReadOnlyViolationError } from '../src/contexts/connectors/registry.js'
import { readSensorState, sensorStateFilePath } from '../src/contexts/connectors/sensor-runtime.js'
import { startTestDaemon as startDaemon } from './fixtures/start-daemon.js'
import { CommandError, CommandRunner, type CommandRequest } from '../src/platform/command-runner.js'
import { DaemonConfig } from '../src/platform/config.js'

const KEY = 'fixture-composio-project-key'
const ROTATED_KEY = 'fixture-rotated-project-key'
const META_TOOL = 'COMPOSIO_MULTI_EXECUTE_TOOL'
const LOWERCASE_META_TOOL = 'composio_remote_workbench'
const WRITE_TOOL = 'GMAIL_SEND_EMAIL'
const LIST_MESSAGES = 'GMAIL_LIST_MESSAGES'
const STATUS = '/v2/composio/status'
const CONFIG = '/v2/composio/config'
const AUTHORIZE = '/v2/composio/authorize'
const ACCOUNTS = '/v2/composio/accounts'

async function makeDirectory(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'damiao-composio-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

interface GmailMessage {
  readonly messageId: string
  readonly threadId: string
  readonly sender: string
  readonly subject: string
  readonly preview?: { readonly subject: string; readonly body?: string } | string
  readonly messageText?: string
  readonly messageTimestamp: string
  readonly snippet?: string
  readonly internalDate?: string
}

function mail(id: string, subject: string, internalDate?: string): GmailMessage {
  return {
    messageId: id, threadId: 'thread-1', sender: 'mail@example.test', subject,
    preview: { subject, body: 'Message preview' },
    messageText: 'Full message text',
    messageTimestamp: new Date().toISOString(),
    ...(internalDate ? { internalDate } : {}),
  }
}

async function startMcpFixture(t: TestContext, mockSdk = false, sameGmailTools = false) {
  const messages = new Map<string, readonly GmailMessage[]>()
  const calls: { session: string; tool: string; args: Record<string, unknown>; key: string | undefined }[] = []
  const redirectedRequests: (string | string[] | undefined)[] = []
  const sdkRequests: { method: string | undefined; path: string | undefined; body: Record<string, unknown>; key: string | undefined }[] = []
  let accountStatus: 'INITIATED' | 'ACTIVE' = 'INITIATED'
  let scope = ''
  const initialized = new Map<string, number>()
  const server = createServer(async (req, res) => {
    const session = req.url?.slice(1) ?? ''
    if (mockSdk && session.startsWith('api/v3.1/')) {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}
      sdkRequests.push({ method: req.method, path: req.url, body, key: req.headers['x-api-key'] as string | undefined })
      const timestamp = new Date().toISOString()
      if (session === 'api/v3.1/tool_router/session') scope = body.user_id
      let reply: unknown
      switch (session) {
        case 'api/v3.1/tool_router/session':
        case 'api/v3.1/tool_router/session/trs_fixture':
          reply = {
            session_id: 'trs_fixture', mcp: { type: 'http', url: `http://${req.headers.host}/session-1` },
            config: { user_id: scope, instant: false }, config_version: 1, tool_router_tools: [GMAIL_FETCH_EMAILS],
          }
          break
        case 'api/v3.1/tool_router/session/trs_fixture/link':
          reply = { link_token: 'lt_fixture', redirect_url: 'https://connect.example.test/sdk', connected_account_id: 'ca_fixture' }
          break
        case 'api/v3.1/connected_accounts/ca_fixture/revoke':
          reply = { connected_account: { id: 'ca_fixture', status: 'REVOKED' }, revoked_tokens: ['access_token'] }
          break
        case 'api/v3.1/connected_accounts/ca_fixture':
          reply = req.method === 'DELETE' ? { success: true } : {
            id: 'ca_fixture', toolkit: { slug: 'gmail' }, status: accountStatus,
            auth_config: { id: 'ac_fixture', is_composio_managed: true, is_disabled: false },
            status_reason: null, is_disabled: false, created_at: timestamp, updated_at: timestamp,
          }
          break
        default:
          res.writeHead(404).end()
          return
      }
      const status = req.method === 'POST' && !session.endsWith('/revoke') ? 201 : 200
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(reply))
      return
    }
    if (session === 'session-redirect') {
      res.writeHead(307, { location: '/credential-trap' }).end()
      return
    }
    if (session === 'credential-trap') {
      redirectedRequests.push(req.headers['x-api-key'])
      res.writeHead(403).end()
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end()
      return
    }
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const request = JSON.parse(Buffer.concat(chunks).toString())
    if (request.id === undefined) {
      res.writeHead(202).end()
      return
    }
    const tool = (name: string, readOnlyHint?: boolean) => ({
      name, description: name, inputSchema: { type: 'object' },
      ...(readOnlyHint !== undefined ? { annotations: { readOnlyHint } } : {}),
    })
    let result: unknown
    switch (request.method) {
      case 'initialize':
        initialized.set(session, (initialized.get(session) ?? 0) + 1)
        result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
        break
      case 'tools/list':
        result = { tools: [
          ...(sameGmailTools ? [tool(GMAIL_FETCH_EMAILS), tool(GMAIL_FETCH_MESSAGE)]
            : session === 'session-2' ? [tool(LIST_MESSAGES), tool(GMAIL_FETCH_MESSAGE)] : [tool(GMAIL_FETCH_EMAILS)]),
          tool('GMAIL_GET_PROFILE', true),
          tool(WRITE_TOOL, false),
          tool(META_TOOL, true),
          tool(LOWERCASE_META_TOOL, true),
        ] }
        break
      case 'tools/call': {
        const name = request.params.name
        const args = request.params.arguments
        calls.push({ session, tool: name, args, key: req.headers['x-api-key'] as string | undefined })
        const inbox = messages.get(session) ?? []
        const data = name === GMAIL_FETCH_MESSAGE
          ? inbox.find((entry) => entry.messageId === args.message_id)
          : { messages: name === LIST_MESSAGES ? inbox.map((entry) => ({ id: entry.messageId, threadId: entry.threadId })) : inbox }
        const payload = { successful: true, data, error: null }
        result = name === GMAIL_FETCH_EMAILS
          ? { content: [{ type: 'text', text: JSON.stringify(payload) }] }
          : { content: [], structuredContent: payload }
        break
      }
      default:
        assert.fail(`Unexpected MCP method ${request.method}`)
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  }))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return {
    baseUrl: `http://127.0.0.1:${address.port}`, calls, initialized, messages, redirectedRequests, sdkRequests,
    activateAccount: () => { accountStatus = 'ACTIVE' },
  }
}

function fakeComposio(baseUrl = 'https://mcp.example.test') {
  const scopes: { scope: string; toolkit: string; key: string }[] = []
  const statuses = new Map<string, { status: ComposioAccountStatus; error?: string }>()
  const resumes: string[] = []
  const polled: string[] = []
  const deleted: string[] = []
  let failAuthorize = false
  let failDelete = false
  let nextEndpoint: string | undefined
  const pollErrors = new Map<string, Error>()
  let transport: 'http' | 'sse' = 'http'
  const createClient: ComposioClientFactory = (apiKey) => ({
    async createSession(scope, toolkit) {
      scopes.push({ scope, toolkit, key: apiKey })
      const seq = scopes.length
      return {
        id: nextEndpoint ?? `session-${seq}`,
        async authorize(slug) {
          assert.equal(slug, toolkit)
          if (failAuthorize) throw new Error(`SDK rejected ${apiKey}`)
          return { redirectUrl: `https://connect.example.test/${seq}`, connectedAccountId: `ca_${seq}` }
        },
      }
    },
    async getConnectedAccountStatus(id) {
      polled.push(id)
      await new Promise((resolve) => setTimeout(resolve, 5))
      const error = pollErrors.get(id)
      if (error) throw error
      return statuses.get(id) ?? { status: 'pending' }
    },
    async resumeSessionMcp(id) {
      resumes.push(id)
      return { type: transport, url: `${baseUrl}/${id}`, headers: { 'x-api-key': apiKey, 'x-fixture-session': id } }
    },
    async deleteConnectedAccount(id) {
      deleted.push(id)
      if (failDelete) throw new Error(`Remote deletion failed for ${apiKey}`)
    },
  })
  return {
    createClient, scopes, statuses, resumes, polled, deleted, pollErrors,
    failAuthorize: () => { failAuthorize = true },
    failDelete: () => { failDelete = true },
    nextEndpoint: (value: string, type: 'http' | 'sse' = 'http') => { nextEndpoint = value; transport = type },
  }
}

async function boot(t: TestContext, directory: string, createComposioClient?: ComposioClientFactory) {
  const priorDir = process.env.DAMIAO_DIR
  process.env.DAMIAO_DIR = directory
  const daemon = await startDaemon({
    port: 0,
    commandRunner: Layer.succeed(CommandRunner, mockRunner()),
    connectors: { createComposioClient, findLocalCliExecutable: fakePath, autoPoll: false },
  }).finally(() => {
    if (priorDir === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = priorDir
  })
  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    await daemon.stop()
  }
  t.after(stop)
  const { token } = await daemon.runtime.runPromise(DaemonConfig)
  const ambient = await daemon.runtime.runPromise(AmbientContextService)
  const address = daemon.server.address()
  assert.ok(address && typeof address === 'object')
  const api = async (path: string, expectedStatus = 200, method = 'GET', body?: unknown, authenticated = true): Promise<unknown> => {
    const response = await fetch(`http://127.0.0.1:${address.port}/v1${path}`, {
      method,
      headers: { ...(authenticated ? { Authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(10_000),
    })
    const payload = await response.json()
    assert.equal(response.status, expectedStatus, `${method} ${path}: ${JSON.stringify(payload)}`)
    return payload
  }
  return { api, daemon, ambient, stop }
}

const composioStatus = Schema.decodeUnknownSync(ComposioStatusSnapshot)
const startResult = Schema.decodeUnknownSync(StartComposioAuthResult)
const pollResult = Schema.decodeUnknownSync(PollComposioAuthResult)
const deleteResult = Schema.decodeUnknownSync(DeleteComposioAccountResult)
const listConnectors = Schema.decodeUnknownSync(ConnectorsV2ListPayload)
const sensorResult = Schema.decodeUnknownSync(SensorRunResultPayload)
const cliResult = Schema.decodeUnknownSync(LocalCliProbesSnapshot)

test('Composio configuration and OAuth failures keep credentials private', async (t) => {
  const directory = await makeDirectory(t)
  const sdk = fakeComposio()
  const { api } = await boot(t, directory, sdk.createClient)
  const file = join(directory, 'connectors', 'composio.json')
  await api(STATUS, 401, 'GET', undefined, false)
  const initial = composioStatus(await api(STATUS))
  assert.deepEqual(initial.catalog.map((item) => item.slug), ['gmail', 'googlecalendar', 'notion', 'linear'])
  assert.equal(initial.hasApiKey, false)
  assert.equal(initial.apiKey, null)
  assert.match(JSON.stringify(await api(AUTHORIZE, 400, 'POST', { toolkit: 'gmail' })), /API Key/)
  assert.deepEqual(sdk.scopes, [])

  for (const apiKey of ['ck_test123456', '  CK_test123456 ']) {
    const invalid = await api(CONFIG, 400, 'PATCH', { apiKey })
    assert.match(JSON.stringify(invalid), /ck_.*ak_.*Project API Key/)
    assert.doesNotMatch(JSON.stringify(invalid), /test123456/)
  }
  await assert.rejects(stat(file), { code: 'ENOENT' })

  const saved = composioStatus(await api(CONFIG, 200, 'PATCH', { apiKey: `  ${KEY} ` }))
  assert.equal(saved.apiKey, '********')
  assert.equal((await stat(file)).mode & 0o777, 0o600)
  const savedText = await readFile(file, 'utf8')
  assert.equal(JSON.parse(savedText).apiKey, KEY)
  assert.equal(composioStatus(await api(CONFIG, 200, 'PATCH', { apiKey: '********' })).hasApiKey, true)
  assert.equal(await readFile(file, 'utf8'), savedText)

  const invalid = await api(CONFIG, 400, 'PATCH', { apiKey: { value: KEY } })
  assert.ok(!JSON.stringify(invalid).includes(KEY))
  await api(AUTHORIZE, 400, 'POST', { toolkit: '../gmail' })
  await api(AUTHORIZE, 400, 'POST', { toolkit: 'a'.repeat(65) })
  await api(AUTHORIZE, 400, 'POST', { toolkit: 'gmail', label: 'a'.repeat(65) })
  await api(`${AUTHORIZE}/cauth_00000000-0000-0000-0000-000000000000`, 404)

  const failed = startResult(await api(AUTHORIZE, 201, 'POST', { toolkit: 'notion' }))
  const expired = startResult(await api(AUTHORIZE, 201, 'POST', { toolkit: 'linear' }))
  for (const error of [
    Object.assign(new Error(`Credential ${KEY} rejected`), { status: 401 }),
    new Error(`APIKey_InvalidAPIKey: ${KEY}`),
  ]) {
    sdk.pollErrors.set('ca_1', error)
    const invalidKey = JSON.stringify(await api(`${AUTHORIZE}/${failed.authId}`, 400))
    assert.match(invalidKey, /Settings → API Keys.*ak_/)
    assert.ok(!invalidKey.includes(KEY))
  }
  for (const fields of [{ status: 408 }, { status: 429 }, { status: 503 }, { name: 'RateLimitError' }, { code: 'ECONNRESET' }]) {
    sdk.pollErrors.set('ca_1', Object.assign(new Error(`Unavailable for ${KEY}`), fields))
    const transient = JSON.stringify(await api(`${AUTHORIZE}/${failed.authId}`, 502))
    assert.match(transient, /Unavailable for \*{8}/)
    assert.ok(!transient.includes(KEY))
  }
  sdk.pollErrors.set('ca_1', new Error(`401 from the provider for ${KEY}`))
  assert.deepEqual(await api(`${AUTHORIZE}/${failed.authId}`, 400), { error: '401 from the provider for ********' })
  sdk.pollErrors.delete('ca_1')
  sdk.statuses.set('ca_1', { status: 'failed', error: `401 Unauthorized from Google OAuth for ${KEY}` })
  sdk.statuses.set('ca_2', { status: 'expired' })
  const fail = pollResult(await api(`${AUTHORIZE}/${failed.authId}`))
  assert.equal(fail.account.status, 'failed')
  assert.equal(fail.account.error, '401 Unauthorized from Google OAuth for ********')
  assert.equal(fail.connector, null)
  assert.equal(pollResult(await api(`${AUTHORIZE}/${expired.authId}`)).account.status, 'expired')
  assert.deepEqual(sdk.resumes, [])
  sdk.failAuthorize()
  const error = await api(AUTHORIZE, 400, 'POST', { toolkit: 'gmail' })
  assert.ok(!JSON.stringify(error).includes(KEY))
  assert.match(JSON.stringify(error), /SDK rejected \*{8}/)
  assert.ok(!JSON.stringify(await api(STATUS)).includes(KEY))
  assert.ok(!((JSON.parse(await readFile(file, 'utf8')).accounts[0].error as string).includes(KEY)))

  assert.equal(composioStatus(await api(CONFIG, 200, 'PATCH', { apiKey: null })).hasApiKey, false)
  await api(CONFIG, 200, 'PATCH', { apiKey: KEY })
  assert.equal(composioStatus(await api(CONFIG, 200, 'PATCH', { apiKey: ' ' })).apiKey, null)
  assert.ok(!(await readFile(file, 'utf8')).includes(KEY))
})

test('Gmail OAuth provisions isolated standard MCP connectors, restores them, and deletes one account', async (t) => {
  const directory = await makeDirectory(t)
  const mcp = await startMcpFixture(t)
  const sdk = fakeComposio(mcp.baseUrl)
  const first = await boot(t, directory, sdk.createClient)
  const { api, ambient } = first
  await api(CONFIG, 200, 'PATCH', { apiKey: KEY })
  const [personal, work] = await Promise.all([
    api(AUTHORIZE, 201, 'POST', { toolkit: 'GMAIL', label: ' 个人\n\tGmail\u0000 ' }).then(startResult),
    api(AUTHORIZE, 201, 'POST', { toolkit: 'gmail', label: '工作邮箱' }).then(startResult),
  ])
  const both = [personal, work]
  assert.notEqual(personal.authId, work.authId)
  assert.notEqual(personal.connectorId, work.connectorId)
  assert.notEqual(sdk.scopes[0]?.scope, sdk.scopes[1]?.scope)
  assert.ok(sdk.scopes.every((item) => item.scope.startsWith('damiao:gmail:') && item.toolkit === 'gmail'))
  assert.equal(personal.label, '个人 Gmail')
  assert.equal(personal.toolkit, 'gmail')
  assert.equal(personal.status, 'pending')
  assert.match(personal.redirectUrl, /^https:\/\/connect\.example\.test\//)
  assert.ok(both.every((result) => !ambient.connectorRegistry.getPlugin(result.connectorId)))

  const personalPoll = `${AUTHORIZE}/${personal.authId}`
  const workPoll = `${AUTHORIZE}/${work.authId}`
  const pending = pollResult(await api(personalPoll))
  assert.equal(pending.account.status, 'pending')
  assert.equal(pending.connector, null)
  assert.equal(pending.sensor, null)
  assert.ok(!('accountScope' in pending.account))
  for (const auth of both) sdk.statuses.set(auth.connectedAccountId!, { status: 'active' })

  const [active, duplicate, other] = await Promise.all([
    api(personalPoll).then(pollResult),
    api(personalPoll).then(pollResult),
    api(workPoll).then(pollResult),
  ])
  assert.deepEqual(active, duplicate)
  assert.equal(sdk.resumes.length, 2)
  assert.equal(sdk.polled.length, 3)
  for (const [index, account] of [active, other].entries()) {
    const auth = both[index]!
    assert.equal(account.account.status, 'active')
    assert.ok(account.connector && account.sensor)
    assert.equal(account.connector.descriptor.kind, 'mcp')
    assert.equal(account.connector.descriptor.managedBy, 'composio')
    assert.equal(account.connector.descriptor.accountLabel, auth.label)
    assert.equal(account.connector.descriptor.icon, 'gmail')
    assert.equal(account.connector.descriptor.name, `Gmail · ${auth.label}`)
    assert.deepEqual(account.connector.boundSensorIds, [account.sensor.descriptor.id])
    assert.equal(account.connector.config.enabled, true)
    assert.equal(account.connector.config.config.transport, 'http')
    assert.equal(account.connector.health.status, 'ready')
    assert.equal(account.connector.toolCount, 5 + Number(account.account.sessionId === 'session-2'))
    assert.ok(account.connector.readOnlyToolNames.includes('GMAIL_GET_PROFILE'))
    assert.ok(!account.connector.readOnlyToolNames.includes(META_TOOL))
    assert.ok(!account.connector.readOnlyToolNames.includes(LOWERCASE_META_TOOL))
    assert.equal(account.sensor.config.enabled, false)
    assert.equal(account.sensor.descriptor.defaultIntervalSec, 120)
    assert.equal(account.sensor.descriptor.connectorId, auth.connectorId)
    assert.equal(account.sensor.descriptor.name, `Gmail 新邮件 · ${auth.label}`)
    assert.equal(account.sensor.descriptor.mode, 'pull')
    assert.ok(!JSON.stringify(account).includes(KEY))
    assert.equal((account.connector.config.config.headers as Record<string, unknown>)['x-api-key'], '********')
  }
  assert.equal([...mcp.initialized.values()].reduce((a, b) => a + b, 0), 2)
  const connectorItems = listConnectors(await api('/v2/connectors')).items
  assert.equal(connectorItems.filter((item) => item.descriptor.managedBy === 'composio').length, 2)
  assert.ok(!connectorItems.some((item) => item.descriptor.managedBy === 'builtin'), 'OAuth does not install unrelated presets')
  assert.ok(!JSON.stringify(connectorItems).includes(KEY))

  assert.ok(active.sensor && other.sensor && active.account.sessionId && other.account.sessionId)
  const sensorId = active.sensor.descriptor.id
  const otherSensorId = other.sensor.descriptor.id
  const sessionId = active.account.sessionId
  const otherSessionId = other.account.sessionId
  await api(`/sensors/${sensorId}`, 400, 'PATCH', { connectorId: work.connectorId })
  await api(`/v2/connectors/${personal.connectorId}`, 400, 'PATCH', { config: { url: 'https://other.example.test/' } })
  await api(`/sensors/${sensorId}`, 200, 'PATCH', { enabled: true, config: { query: 'in:inbox from:mail@example.test', maxResults: 3 } })

  const client = await ambient.connectorRegistry.getReadOnlyClient(personal.connectorId)
  await assert.rejects(client.callReadOnly(WRITE_TOOL), SensorReadOnlyViolationError)
  await assert.rejects(client.callReadOnly(META_TOOL, { tools: [{ tool_slug: WRITE_TOOL }] }), SensorReadOnlyViolationError)
  await assert.rejects(client.callReadOnly(LOWERCASE_META_TOOL), SensorReadOnlyViolationError)
  assert.equal(mcp.calls.length, 0)

  mcp.messages.set(sessionId, [mail('same-id', 'Old message')])
  const baseline = sensorResult(await api(`/sensors/${sensorId}/run`, 200, 'POST'))
  assert.equal(baseline.isBaselineRun, true)
  assert.equal(baseline.fragmentCount, 0)
  assert.deepEqual((await readSensorState(directory, sensorId)).cursor.seenIds, ['same-id'])
  assert.equal(mcp.calls[0]?.args[sessionId === 'session-2' ? 'q' : 'query'], '(in:inbox from:mail@example.test) is:unread')
  assert.equal(mcp.calls[0]?.args.max_results, 3)

  mcp.messages.set(sessionId, [mail('new', 'New message'), mail('same-id', 'Old message'), mail('older', 'Older message', '1000')])
  const next = sensorResult(await api(`/sensors/${sensorId}/run`, 200, 'POST'))
  assert.equal(next.changeCount, 1)
  assert.equal(next.insertedCount, 1)
  const duplicateRun = sensorResult(await api(`/sensors/${sensorId}/run`, 200, 'POST'))
  assert.equal(duplicateRun.changeCount, 0)
  const search = await first.daemon.runtime.runPromise(ambient.search({ query: 'New message', sources: [personal.connectorId], limit: 10 }))
  assert.equal(search.length, 1)
  assert.equal(search[0]?.source, personal.connectorId)
  assert.equal(search[0]?.sender, 'mail@example.test')
  assert.equal(search[0]?.threadId, `gmail:${personal.connectorId}:thread-1`)
  assert.equal(search[0]?.content, 'New message\nMessage preview')
  assert.ok(mcp.calls.every((entry) => entry.session === sessionId && entry.key === KEY))

  await api(CONFIG, 200, 'PATCH', { apiKey: ROTATED_KEY })
  assert.ok(!(await readFile(connectorRegistryFilePath(directory), 'utf8')).includes(KEY))
  const rotation = await ambient.connectorRegistry.getReadOnlyClient(personal.connectorId)
  const readName = (await rotation.listTools()).find((tool) => [GMAIL_FETCH_EMAILS, LIST_MESSAGES].includes(tool.name))!
  await rotation.callReadOnly(readName.name, {})
  assert.equal(mcp.calls.at(-1)?.key, ROTATED_KEY)
  await api(CONFIG, 200, 'PATCH', { apiKey: null })
  assert.ok(!(await readFile(connectorRegistryFilePath(directory), 'utf8')).includes(ROTATED_KEY))
  await api(CONFIG, 200, 'PATCH', { apiKey: KEY })
  await api(`/v2/connectors/${work.connectorId}`, 200, 'PATCH', { enabled: false })
  await first.stop()

  const restartClient = t.mock.fn(sdk.createClient)
  const second = await boot(t, directory, restartClient)
  const restored = pollResult(await second.api(personalPoll))
  const restoredOther = pollResult(await second.api(workPoll))
  assert.ok(restored.connector?.config.enabled)
  assert.ok(restored.sensor?.config.enabled)
  assert.equal(restored.sensor.baselineEstablished, true)
  assert.equal(restoredOther.connector?.config.enabled, false)
  assert.equal(restoredOther.sensor?.config.enabled, false)
  assert.equal(restoredOther.sensor?.descriptor.id, otherSensorId)
  assert.equal(restartClient.mock.callCount(), 0)
  await second.api(`/v2/connectors/${work.connectorId}`, 200, 'PATCH', { enabled: true })

  const stale = await second.ambient.connectorRegistry.getReadOnlyClient(personal.connectorId)
  const removed = deleteResult(await second.api(`${ACCOUNTS}/${personal.connectorId}`, 200, 'DELETE'))
  assert.deepEqual(removed, { ok: true, connectorId: personal.connectorId, sensorId })
  assert.deepEqual(sdk.deleted, [personal.connectedAccountId])
  assert.equal(second.ambient.mcpPool.getCachedTools(personal.connectorId), null)
  await assert.rejects(stale.listTools(), /unregistered/)
  assert.equal(second.ambient.sensorRuntime.getPlugin(sensorId), undefined)
  await assert.rejects(stat(sensorStateFilePath(directory, sensorId)), { code: 'ENOENT' })
  assert.ok(!(await readFile(connectorRegistryFilePath(directory), 'utf8')).includes(personal.connectorId))
  assert.ok(!(await readFile(join(directory, 'sensors', 'config.json'), 'utf8')).includes(sensorId))
  assert.ok(!(await readFile(join(directory, 'connectors', 'composio.json'), 'utf8')).includes(personal.authId))
  await second.api(personalPoll, 404)
  assert.equal(pollResult(await second.api(workPoll)).connector?.config.enabled, true)
  assert.equal(composioStatus(await second.api(STATUS)).accounts.length, 1)

  await second.api(`/sensors/${otherSensorId}`, 200, 'PATCH', { config: { onlyUnread: false } })
  mcp.messages.set(otherSessionId, [mail('same-id', 'Work baseline')])
  await second.api(`/sensors/${otherSensorId}/run`, 200, 'POST', { force: true })
  assert.equal(mcp.calls.at(-1)?.args[otherSessionId === 'session-2' ? 'q' : 'query'], 'in:inbox')
  const legacy = { ...mail('work-new', 'Work message'), preview: { subject: 'Work message' }, messageText: undefined, snippet: 'Legacy snippet' }
  const full = { ...mail('work-full', 'Work full text'), preview: undefined, messageText: 'x'.repeat(600) }
  mcp.messages.set(otherSessionId, [legacy, full, mail('same-id', 'Work baseline')])
  const workRun = sensorResult(await second.api(`/sensors/${otherSensorId}/run`, 200, 'POST', { force: true }))
  assert.equal(workRun.insertedCount, 2)
  assert.equal(mcp.calls.at(-1)?.session, otherSessionId)
  const fallbackCalls = mcp.calls.filter((entry) => entry.session === 'session-2' && entry.tool === GMAIL_FETCH_MESSAGE)
  assert.deepEqual(fallbackCalls.map((entry) => entry.args.message_id), sessionId === 'session-2' ? ['new', 'older'] : ['work-new', 'work-full'])
  const workSearch = await second.daemon.runtime.runPromise(second.ambient.search({ query: 'Work', sources: [work.connectorId], limit: 10 }))
  assert.deepEqual(workSearch.map((item) => item.content).sort(), ['Work full text\n' + 'x'.repeat(500), 'Work message\nLegacy snippet'])
})

test('Brain discovers distinct Gmail read tools and reads the selected inbox through the registry proxy', async (t) => {
  const directory = await makeDirectory(t)
  const mcp = await startMcpFixture(t, false, true)
  const sdk = fakeComposio(mcp.baseUrl)
  const { api, ambient } = await boot(t, directory, sdk.createClient)
  await api(CONFIG, 200, 'PATCH', { apiKey: KEY })
  const accounts = await Promise.all(['work', 'personal'].map(async (label) => {
    const auth = startResult(await api(AUTHORIZE, 201, 'POST', { toolkit: 'gmail', label }))
    sdk.statuses.set(auth.connectedAccountId!, { status: 'active' })
    const { account } = pollResult(await api(`${AUTHORIZE}/${auth.authId}`))
    mcp.messages.set(account.sessionId!, [mail(label, `Inbox for ${label}`)])
    return account
  }))
  const registry = ambient.connectorRegistry
  // These accounts were probed on activation. Discovery must use their cached tools.
  const listTools = t.mock.method(registry, 'listTools')
  const tools = await Effect.runPromise(ambient.listEnabledBrainTools())
  assert.equal(listTools.mock.callCount(), 0)
  assert.equal(tools.length, 6)
  assert.equal(new Set(tools.map(({ name }) => name)).size, tools.length)
  assert.ok(tools.every(({ name }) => /^[a-zA-Z0-9_-]{1,64}$/.test(name)))
  assert.ok(tools.every(({ name }) => !/send_email|multi_execute|remote_workbench/.test(name)))

  const getReadOnlyClient = t.mock.method(registry, 'getReadOnlyClient')
  for (const { connectorId, label, sessionId } of accounts) {
    for (const rawTool of [GMAIL_FETCH_EMAILS, GMAIL_FETCH_MESSAGE]) {
      const tool = tools.find(({ name }) => name === `composio_gmail_${label}__${rawTool.toLowerCase()}`)
      assert.ok(tool)
      assert.ok(tool.description.startsWith(`[Gmail · ${label}]`))
      assert.equal(tool.stepLabel, `调用连接器工具: Gmail · ${label}`)
      assert.match(JSON.stringify(await tool.execute({ message_id: label })), new RegExp(`Inbox for ${label}`))
      assert.equal(getReadOnlyClient.mock.calls.at(-1)?.arguments[0], connectorId)
      assert.equal(mcp.calls.at(-1)?.session, sessionId)
      assert.equal(mcp.calls.at(-1)?.tool, rawTool)
    }
  }
  await registry.updateConfig(accounts[0]!.connectorId, { enabled: false })
  await assert.rejects(tools.find(({ name }) => name === 'composio_gmail_work__gmail_fetch_emails')!.execute({}), /disabled/)
})

test('Brain MCP lets cold stdio start in the background and reuses its warm cache', { timeout: 10_000 }, async (t) => {
  const directory = await makeDirectory(t)
  const { ambient } = await boot(t, directory)
  const registry = ambient.connectorRegistry
  const id = 'mcp:cold-start'
  const release = join(directory, 'start-stdio')
  const wrapper = join(directory, 'cold-stdio.mjs')
  await writeFile(wrapper, `
    import { existsSync } from 'node:fs'
    import { setTimeout } from 'node:timers/promises'
    while (!existsSync(${JSON.stringify(release)})) await setTimeout(10)
    await import(${JSON.stringify(new URL('./fixtures/mcp-stdio-fixture.mjs', import.meta.url).href)})
  `)
  registry.register(createMcpConnectorRegistration({ id, name: 'Cold start', description: '', mcpPool: ambient.mcpPool }))
  await registry.updateConfig(id, { enabled: true, config: { transport: 'stdio', command: process.execPath, args: [wrapper] } })
  const listing = t.mock.method(registry, 'listTools')
  assert.deepEqual(await collectEnabledConnectorBrainTools(registry, { discoveryTimeoutMs: 100 }), [])
  assert.equal(listing.mock.callCount(), 1)
  assert.equal(listing.mock.calls[0]?.arguments[1], undefined, 'Warmup keeps the default connection timeout')
  assert.deepEqual(await collectEnabledConnectorBrainTools(registry), [])
  assert.equal(listing.mock.callCount(), 1, 'A second turn must neither start nor wait for another warmup')
  await writeFile(release, '')
  await listing.mock.calls[0]!.result
  const tools = await collectEnabledConnectorBrainTools(registry)
  assert.deepEqual(tools.map(({ name }) => name), ['mcp_cold-start__list_signals'])
  assert.equal(listing.mock.callCount(), 1)
})

test('Brain MCP discovery cools down failed warmups and retries after probing or a config change', async (t) => {
  const directory = await makeDirectory(t)
  const { ambient } = await boot(t, directory)
  const registry = ambient.connectorRegistry
  const id = 'mcp:broken-fixture'
  const listTools = t.mock.fn(async () => { throw new Error('Fixture unavailable') })
  registry.register({ id, kind: 'mcp', name: 'Broken fixture', description: '', listTools })
  await registry.updateConfig(id, { enabled: true })
  const collect = () => collectEnabledConnectorBrainTools(registry)
  assert.deepEqual(await collect(), [])
  assert.deepEqual(await collect(), [])
  assert.equal(listTools.mock.callCount(), 1)
  await registry.probe(id)
  assert.deepEqual(await collect(), [])
  assert.equal(listTools.mock.callCount(), 2)
  await registry.updateConfig(id, { config: { url: 'https://changed.example.test/mcp' } })
  assert.deepEqual(await collect(), [])
  assert.equal(listTools.mock.callCount(), 3)
})

test('daemon shutdown aborts pending Brain discovery', async (t) => {
  const directory = await makeDirectory(t)
  const app = await boot(t, directory)
  const registry = app.ambient.connectorRegistry
  const id = 'mcp:pending-at-shutdown'
  let discoverySignal: AbortSignal | undefined
  registry.register({
    id, kind: 'mcp', name: 'Pending fixture', description: '',
    async listTools(ctx) {
      discoverySignal = ctx.signal
      return await new Promise(() => {})
    },
  })
  await registry.updateConfig(id, { enabled: true })
  assert.deepEqual(await collectEnabledConnectorBrainTools(registry, { discoveryTimeoutMs: 100 }), [])
  assert.equal(discoverySignal?.aborted, false)
  await app.stop()
  assert.equal(discoverySignal?.aborted, true)
})

test('successful Composio reauthorization removes only the superseded failed and expired accounts', async (t) => {
  const directory = await makeDirectory(t)
  const mcp = await startMcpFixture(t)
  const sdk = fakeComposio(mcp.baseUrl)
  const first = await boot(t, directory, sdk.createClient)
  const { api } = first
  await api(CONFIG, 200, 'PATCH', { apiKey: KEY })
  const begin = async (toolkit: string, label: string, replaceAuthId?: string) =>
    startResult(await api(AUTHORIZE, 201, 'POST', { toolkit, label, replaceAuthId }))
  const failed = await begin('gmail', 'work')
  const untouched = await begin('gmail', 'personal')
  const pending = (auth: typeof failed) => `${AUTHORIZE}/${auth.authId}`
  await api(AUTHORIZE, 409, 'POST', { toolkit: 'gmail', replaceAuthId: failed.authId })
  sdk.statuses.set(failed.connectedAccountId!, { status: 'failed' })
  assert.equal(pollResult(await api(pending(failed))).account.status, 'failed')
  await api(AUTHORIZE, 409, 'POST', { toolkit: 'notion', replaceAuthId: failed.authId })

  const expired = await begin('gmail', 'work', failed.authId)
  sdk.statuses.set(expired.connectedAccountId!, { status: 'expired' })
  assert.equal(pollResult(await api(pending(expired))).account.status, 'expired')
  const replacement = await begin('gmail', 'work', expired.authId)
  assert.equal(pollResult(await api(pending(replacement))).account.status, 'pending')
  assert.equal(composioStatus(await api(STATUS)).accounts.length, 4)
  assert.deepEqual(sdk.deleted, [])

  await first.stop()
  const restarted = await boot(t, directory, sdk.createClient)
  sdk.statuses.set(replacement.connectedAccountId!, { status: 'active' })
  assert.equal(pollResult(await restarted.api(pending(replacement))).account.status, 'active')
  await restarted.api(pending(failed), 404)
  await restarted.api(pending(expired), 404)
  assert.deepEqual(composioStatus(await restarted.api(STATUS)).accounts.map(({ authId }) => authId), [untouched.authId, replacement.authId])
  assert.deepEqual(sdk.deleted, [failed.connectedAccountId, expired.connectedAccountId])
})

test('Local account deletion completes when the remote SDK rejects deletion', async (t) => {
  const directory = await makeDirectory(t)
  const mcp = await startMcpFixture(t)
  const sdk = fakeComposio(mcp.baseUrl)
  const { api, ambient } = await boot(t, directory, sdk.createClient)
  await api(CONFIG, 200, 'PATCH', { apiKey: KEY })
  const auth = startResult(await api(AUTHORIZE, 201, 'POST', { toolkit: 'gmail' }))
  sdk.statuses.set(auth.connectedAccountId!, { status: 'active' })
  const active = pollResult(await api(`${AUTHORIZE}/${auth.authId}`))
  const sensorId = active.sensor?.descriptor.id
  assert.ok(sensorId)
  assert.equal(active.connector?.health.status, 'ready')

  sdk.failDelete()
  const warn = t.mock.method(console, 'warn', () => {})
  const result = deleteResult(await api(`${ACCOUNTS}/${auth.connectorId}`, 200, 'DELETE'))
  assert.deepEqual(result, { ok: true, connectorId: auth.connectorId, sensorId })
  assert.deepEqual(sdk.deleted, [auth.connectedAccountId])
  assert.deepEqual(composioStatus(await api(STATUS)).accounts, [])
  assert.equal(ambient.connectorRegistry.getPlugin(auth.connectorId), undefined)
  assert.equal(ambient.mcpPool.getCachedTools(auth.connectorId), null)
  assert.equal(ambient.sensorRuntime.getPlugin(sensorId), undefined)
  assert.ok(!(await readFile(connectorRegistryFilePath(directory), 'utf8')).includes(auth.connectorId))
  const warnings = JSON.stringify(warn.mock.calls.map((call) => call.arguments))
  assert.match(warnings, /Remote deletion failed for \*{8}/)
  assert.ok(!warnings.includes(KEY))
})

test('A Google Calendar account connected before calendars could sense gets its sensor and read-only tools on restart', async (t) => {
  const directory = await makeDirectory(t)
  const mcp = await startMcpFixture(t)
  const sdk = fakeComposio(mcp.baseUrl)
  const first = await boot(t, directory, sdk.createClient)
  await first.api(CONFIG, 200, 'PATCH', { apiKey: KEY })
  const auth = startResult(await first.api(AUTHORIZE, 201, 'POST', { toolkit: 'googlecalendar', label: '工作日历' }))
  sdk.statuses.set(auth.connectedAccountId!, { status: 'active' })
  const sensorId = pollResult(await first.api(`${AUTHORIZE}/${auth.authId}`)).account.sensorId
  assert.equal(sensorId, `calendar-${auth.connectorId.split('-').at(-1)}`)
  await first.stop()

  // The state a pre-P3 calendar account left behind: no sensor, no curated read-only tools.
  const storeFile = join(directory, 'connectors', 'composio.json')
  const store = JSON.parse(await readFile(storeFile, 'utf8')) as { accounts: { authId: string; sensorId: string | null }[] }
  store.accounts = store.accounts.map((account) => (account.authId === auth.authId ? { ...account, sensorId: null } : account))
  await writeFile(storeFile, JSON.stringify(store))
  const registryFile = connectorRegistryFilePath(directory)
  const registry = JSON.parse(await readFile(registryFile, 'utf8')) as { connectors: Record<string, { config: Record<string, unknown> }> }
  registry.connectors[auth.connectorId]!.config.readOnlyTools = []
  await writeFile(registryFile, JSON.stringify(registry))

  const restartClient = t.mock.fn(sdk.createClient)
  const second = await boot(t, directory, restartClient)
  const saved = JSON.parse(await readFile(storeFile, 'utf8')) as { accounts: { authId: string; sensorId: string | null }[] }
  assert.equal(saved.accounts.find((account) => account.authId === auth.authId)?.sensorId, sensorId, 'the sensor id is provisioned and persisted')
  const plugin = second.ambient.sensorRuntime.getPlugin(sensorId as never)
  assert.ok(plugin, 'the calendar sensor is registered')
  assert.equal(plugin.connectorId, auth.connectorId)
  const stored = JSON.parse(await readFile(registryFile, 'utf8')) as { connectors: Record<string, { config: Record<string, unknown> }> }
  assert.deepEqual(stored.connectors[auth.connectorId]!.config.readOnlyTools, [...GOOGLECALENDAR_READ_ONLY_TOOLS])
  const restored = pollResult(await second.api(`${AUTHORIZE}/${auth.authId}`))
  assert.equal(restored.account.sensorId, sensorId)
  assert.equal(restored.sensor?.descriptor.id, sensorId)
  assert.equal(restartClient.mock.callCount(), 0, 'restoring never calls Composio')
})

test('Unavailable HTTP and SSE endpoints preserve OAuth and do not forward credentials across redirects', async (t) => {
  const directory = await makeDirectory(t)
  const mcp = await startMcpFixture(t)
  const sdk = fakeComposio(mcp.baseUrl)
  const { api } = await boot(t, directory, sdk.createClient)
  await api(CONFIG, 200, 'PATCH', { apiKey: KEY })
  for (const type of ['http', 'sse'] as const) {
    sdk.nextEndpoint('session-redirect', type)
    const auth = startResult(await api(AUTHORIZE, 201, 'POST', { toolkit: 'a'.repeat(64) }))
    assert.ok(auth.connectorId.length <= 64)
    sdk.statuses.set(auth.connectedAccountId!, { status: 'active' })
    const result = pollResult(await api(`${AUTHORIZE}/${auth.authId}`))
    assert.equal(result.account.status, 'active')
    assert.equal(result.connector?.config.config.transport, type)
    assert.equal(result.connector?.health.status, 'error')
    assert.equal(result.sensor, null)
    assert.ok(!JSON.stringify(result).includes(KEY))
  }
  assert.equal(mcp.redirectedRequests.length, 0)
})

test('Production Composio SDK creates a scoped session, preloads Gmail reads, and resumes the MCP endpoint', async (t) => {
  const directory = await makeDirectory(t)
  const mcp = await startMcpFixture(t, true)
  const previousBase = process.env.COMPOSIO_BASE_URL
  const previousInsecure = process.env.COMPOSIO_ALLOW_INSECURE_HTTP
  process.env.COMPOSIO_BASE_URL = mcp.baseUrl
  process.env.COMPOSIO_ALLOW_INSECURE_HTTP = '1'
  t.after(() => {
    if (previousBase === undefined) delete process.env.COMPOSIO_BASE_URL
    else process.env.COMPOSIO_BASE_URL = previousBase
    if (previousInsecure === undefined) delete process.env.COMPOSIO_ALLOW_INSECURE_HTTP
    else process.env.COMPOSIO_ALLOW_INSECURE_HTTP = previousInsecure
  })
  const { api } = await boot(t, directory)
  await api(CONFIG, 200, 'PATCH', { apiKey: KEY })
  const auth = startResult(await api(AUTHORIZE, 201, 'POST', { toolkit: 'gmail' }))
  assert.equal(auth.connectedAccountId, 'ca_fixture')
  assert.equal(auth.redirectUrl, 'https://connect.example.test/sdk')
  const poll = `${AUTHORIZE}/${auth.authId}`
  assert.equal(pollResult(await api(poll)).account.status, 'pending')
  mcp.activateAccount()
  const result = pollResult(await api(poll))
  assert.equal(result.connector?.health.status, 'ready')
  assert.ok(result.connector?.readOnlyToolNames.includes(GMAIL_FETCH_EMAILS))
  assert.equal(result.account.sessionId, 'trs_fixture')
  assert.ok(deleteResult(await api(`${ACCOUNTS}/${auth.connectorId}`, 200, 'DELETE')).ok)
  assert.deepEqual(mcp.sdkRequests.map((item) => `${item.method} ${item.path}`), [
    'POST /api/v3.1/tool_router/session',
    'POST /api/v3.1/tool_router/session/trs_fixture/link',
    'GET /api/v3.1/connected_accounts/ca_fixture',
    'GET /api/v3.1/connected_accounts/ca_fixture',
    'GET /api/v3.1/tool_router/session/trs_fixture',
    'POST /api/v3.1/connected_accounts/ca_fixture/revoke',
    'DELETE /api/v3.1/connected_accounts/ca_fixture',
  ])
  assert.ok(mcp.sdkRequests.every((item) => item.key === KEY))
  const create = mcp.sdkRequests[0]?.body
  assert.match(String(create?.user_id), /^damiao:gmail:/)
  assert.deepEqual(create?.toolkits, { enable: ['gmail'] })
  assert.deepEqual(create?.preload, { tools: [GMAIL_FETCH_EMAILS, GMAIL_FETCH_MESSAGE] })
  assert.deepEqual(create?.workbench, { enable: false })
  assert.deepEqual(mcp.sdkRequests[1]?.body, { toolkit: 'gmail' })
})

async function fakePath(command: string): Promise<string | null> {
  return command === 'docker' ? null : `/fixture/bin/${command}`
}

function mockRunner(onRequest?: (request: CommandRequest) => void) {
  return CommandRunner.of({
    run(request) {
      onRequest?.(request)
      const { command, args } = request
      const failed = (exitCode: number | null, code: string | null) => Effect.fail(new CommandError({
        command, args, exitCode, code, message: 'fixture credential should not appear in detail',
        stdout: '', stderr: 'fixture credential should not appear in detail',
      }))
      if (command.endsWith('/herdr')) {
        const stdout = args[0] === 'status'
          ? JSON.stringify({ client: { version: '0.9.5' }, server: { running: true, endpoint_compatible: true } })
          : ''
        return Effect.succeed({ stdout, stderr: '' })
      }
      if (command.endsWith('/az')) return failed(null, 'ENOEXEC')
      if (command.endsWith('/gh') && args[0] === 'auth') return failed(1, null)
      if (command.endsWith('/kubectl') && args[0] === 'config') return Effect.succeed({ stdout: 'dev-cluster\n', stderr: '' })
      if (command.endsWith('/aws')) return Effect.succeed({ stdout: '', stderr: 'aws-cli/2.0.0\n' })
      return Effect.succeed({ stdout: 'fixture version 1.0.0\nmore detail\n', stderr: '' })
    },
  })
}

test('CLI probes use read-only argv, return missing, login and error states, and expose the V2 snapshot', async (t) => {
  const directory = await makeDirectory(t)
  const requests: CommandRequest[] = []
  const snapshot = await probeLocalClis(mockRunner((request) => requests.push(request)), fakePath)
  assert.equal(snapshot.items.length, 10)
  assert.deepEqual(
    Object.fromEntries(snapshot.items.map((item) => [item.id, item.status])),
    { gh: 'needs_login', herdr: 'ready', kubectl: 'ready', docker: 'missing', aws: 'ready', gcloud: 'ready', az: 'error', git: 'ready', node: 'ready', python3: 'ready' },
  )
  const byId = new Map(snapshot.items.map((item) => [item.id, item]))
  assert.equal(byId.get('docker')?.path, null)
  assert.equal(byId.get('docker')?.installUrl, 'https://docs.docker.com/get-docker/')
  assert.equal(byId.get('aws')?.version, 'aws-cli/2.0.0')
  assert.match(byId.get('kubectl')?.detail ?? '', /dev-cluster/)
  assert.ok(!JSON.stringify(snapshot).includes('fixture credential'))
  assert.ok(requests.every(({ timeoutMs, command, args }) =>
    timeoutMs === (args[0] === 'integration' ? 2_000 : 3_000) && command.startsWith('/fixture/bin/')))
  const argsFor = (id: string) => requests.filter((item) => item.command.endsWith(`/${id}`)).map((item) => item.args)
  assert.deepEqual(argsFor('herdr'), [['status', '--json'], ['integration', 'status']])
  assert.deepEqual(argsFor('gh'), [['--version'], ['auth', 'status', '--hostname', 'github.com']])
  assert.deepEqual(argsFor('kubectl'), [['version', '--client'], ['config', 'current-context']])
  assert.deepEqual(argsFor('docker'), [])
  assert.deepEqual(argsFor('node'), [['--version']])

  const { api } = await boot(t, directory, fakeComposio().createClient)
  assert.deepEqual(cliResult(await api('/v2/cli-probes')).items, snapshot.items)
})

test('all seven Coding CLI probes are version-only and do not infer authentication from other tools', async () => {
  const hints = {
    claude: '在终端运行 claude 按提示完成登录',
    codex: '在终端运行 codex login',
    'cursor-agent': '按 Cursor Agent 文档完成登录',
    agy: '按 Antigravity CLI 提示完成登录',
    gemini: '在终端运行 gemini 按提示登录',
    opencode: '在终端运行 opencode 连接提供方',
    copilot: '在终端运行 copilot 完成登录',
  }
  for (const status of ['ready', 'missing', 'error'] as const) {
    const requests: CommandRequest[] = []
    const lookupCalls: string[] = []
    const items = await probeCodingClis({
      run(request) {
        requests.push(request)
        const { command, args } = request
        return status === 'error'
          ? Effect.fail(new CommandError({ command, args, code: null, exitCode: 1, message: 'fixture', stdout: '', stderr: 'fixture' }))
          : Effect.succeed({ stdout: 'fixture v1', stderr: '' })
      },
    }, async (id) => {
      lookupCalls.push(id)
      return status === 'missing' ? null : `/fixture/bin/${id}`
    })
    assert.deepEqual(lookupCalls, Object.keys(hints))
    assert.deepEqual(requests.map(({ command, args }) => [command, args]),
      status === 'missing' ? [] : Object.keys(hints).map((id) => [`/fixture/bin/${id}`, ['--version']]))
    assert.deepEqual(items.map(({ id, status, authState, authHint }) => [id, status, authState, authHint]),
      Object.entries(hints).map(([id, hint]) => status === 'missing'
        ? [id, status, 'not_applicable', null]
        : [id, status, 'unknown', hint]))
  }
})

test('macOS CLI probes share one Xcode check and skip both system shims when tools are missing', async () => {
  const requests: CommandRequest[] = []
  let installed = false
  const runner = CommandRunner.of({
    run(request) {
      requests.push(request)
      if (request.command === '/usr/bin/xcode-select' && !installed) {
        return Effect.fail(new CommandError({
          command: request.command, args: request.args, message: 'No active developer directory',
          code: null, exitCode: 2, stdout: '', stderr: '',
        }))
      }
      return Effect.succeed({ stdout: 'fixture version', stderr: '' })
    },
  })
  const lookup = async (id: string) => id === 'git' || id === 'python3' ? `/usr/bin/${id}` : null
  const unconfigured = await probeLocalClis(runner, lookup, 'darwin')
  for (const id of ['git', 'python3']) {
    const item = unconfigured.items.find((entry) => entry.id === id)
    assert.equal(item?.status, 'missing')
    assert.equal(item?.detail, '需要安装 Xcode 命令行工具')
    assert.match(item?.installUrl ?? '', /developer\.apple\.com/)
  }
  assert.deepEqual(requests, [{ command: '/usr/bin/xcode-select', args: ['-p'], timeoutMs: 3_000 }])

  installed = true
  requests.length = 0
  const configured = await probeLocalClis(runner, lookup, 'darwin')
  assert.equal(configured.items.find((item) => item.id === 'git')?.status, 'ready')
  assert.equal(configured.items.find((item) => item.id === 'python3')?.status, 'ready')
  assert.equal(requests.filter((request) => request.command === '/usr/bin/xcode-select').length, 1)
  assert.ok(requests.some((request) => request.command === '/usr/bin/git'))
  assert.ok(requests.some((request) => request.command === '/usr/bin/python3'))
})
