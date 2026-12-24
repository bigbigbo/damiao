import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { EventSeq, MessageId, Version, type CapabilitiesSnapshot, type UpdateCapabilities } from '@damiao/contracts'
import { CapabilitySettings } from '../src/contexts/brain/capabilities.js'
import { openPiSession } from '../src/contexts/brain/infra.js'
import { BrainModelConfigStore } from '../src/contexts/brain/model-config.js'
import { startTestDaemon as startDaemon } from './fixtures/start-daemon.js'
import { DaemonConfig } from '../src/platform/config.js'

async function write(path: string, text: string) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text)
}

function skill(root: string, name: string, description: string) {
  return write(join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`)
}

test('scans home skills with deterministic custom precedence and persists only Damiao settings', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'damiao-skills-'))
  context.after(() => rm(root, { recursive: true, force: true }))
  const directory = join(root, '.damiao')
  const piDir = join(root, '.pi/agent')
  const settings = new CapabilitySettings(directory, root, piDir)
  await Promise.all([
    skill(join(directory, 'skills'), 'custom', 'My copy'),
    skill(join(piDir, 'skills'), 'custom', 'Pi copy'),
    skill(join(root, '.agents/skills'), 'herdr', 'Core'),
    skill(join(root, '.gemini/config/skills'), 'another', 'Gemini'),
    skill(join(root, '.gemini/antigravity-cli/skills'), 'last', 'Antigravity'),
  ])
  const { skills } = settings.snapshot()
  assert.deepEqual(skills.map(({ name, enabled }) => [name, enabled]), [['another', false], ['custom', true], ['herdr', true], ['last', false]])
  assert.deepEqual(skills.find(({ name }) => name === 'custom')?.sources, [join(directory, 'skills'), join(piDir, 'skills')])
  assert.equal(skills.find(({ name }) => name === 'custom')?.description, 'My copy')
  settings.update({ action: 'skill', name: 'herdr', enabled: false })
  settings.update({ action: 'skill', name: 'another', enabled: true })
  assert.deepEqual(new CapabilitySettings(directory, root, piDir).enabledSkills().map(({ name }) => name), ['custom', 'another'])
  await skill(join(piDir, 'skills'), 'new-skill', 'Read during rescan')
  assert.equal(settings.snapshot().skills.find(({ name }) => name === 'new-skill')?.enabled, false)
})

test('authenticated MCP discovery and import are read-only at the source and never return credential values', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'damiao-mcp-config-'))
  const directory = join(root, '.damiao')
  const piDir = join(root, '.pi/agent')
  context.after(() => rm(root, { recursive: true, force: true }))
  const previousState = process.env.DAMIAO_DIR
  const previousPi = process.env.PI_CODING_AGENT_DIR
  process.env.DAMIAO_DIR = directory
  process.env.PI_CODING_AGENT_DIR = piDir
  context.after(() => {
    if (previousState === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = previousState
    if (previousPi === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousPi
  })
  const marker = join(root, 'unexpected-launch')
  const piFile = join(piDir, 'mcp.json')
  const raw = JSON.stringify({ mcpServers: {
    local: { command: process.execPath, args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'secret-inline')`], env: { API_KEY: 'secret-env' } },
    docs: { type: 'streamable-http', url: 'https://secret-user:secret-password@example.test/mcp/secret-path?token=secret-query#secret-fragment',
      headers: { Authorization: 'secret-header' }, oauth: { clientSecret: 'secret-oauth' } },
  } })
  await write(piFile, raw)
  const daemon = await startDaemon({ port: 0 })
  context.after(() => daemon.stop())
  const address = daemon.server.address()
  assert.ok(address && typeof address === 'object')
  const { token } = await daemon.runtime.runPromise(DaemonConfig)
  const endpoint = `http://127.0.0.1:${address.port}/v1/capabilities`
  assert.equal((await fetch(endpoint)).status, 401)
  async function request(input?: UpdateCapabilities, expected = 200) {
    const response = await fetch(endpoint, {
      method: input ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(input ? { body: JSON.stringify(input) } : {}),
    })
    const text = await response.text()
    assert.equal(response.status, expected, text)
    assert.doesNotMatch(text, /secret-(?:inline|env|user|password|path|query|fragment|header|oauth)/)
    return JSON.parse(text) as CapabilitiesSnapshot
  }
  const discovered = await request()
  const fixtureServers = discovered.discoveredMcp.filter(({ source }) => source === piFile)
  assert.equal(fixtureServers.length, 2)
  assert.deepEqual(fixtureServers[0]?.envKeys, ['API_KEY'])
  assert.deepEqual(fixtureServers[1]?.headerKeys, ['Authorization'])
  assert.ok(discovered.discoveredMcp.every(({ enabled, imported }) => !enabled && !imported))
  await request({ action: 'import', name: 'local', source: join(root, 'outside.json') }, 400)
  const imported = await request({ action: 'import', name: 'local', source: piFile })
  assert.equal(imported.configuredMcp[0]?.enabled, false)
  assert.equal(imported.configuredMcp[0]?.exposure, 'deferred')
  const mcpFile = join(directory, 'mcp.json')
  assert.equal((await stat(mcpFile)).mode & 0o777, 0o600)
  const enabled = await request({ action: 'edit', name: 'local', enabled: true, exposure: 'direct' })
  assert.equal(enabled.configuredMcp[0]?.enabled, true)
  assert.equal(enabled.configuredMcp[0]?.exposure, 'direct')
  assert.match(await readFile(mcpFile, 'utf8'), /secret-env/)
  await request({ action: 'add', name: 'http', definition: { type: 'http', url: 'https://example.test/mcp' } })
  const removed = await request({ action: 'remove', name: 'local' })
  assert.deepEqual(removed.configuredMcp.map(({ name }) => name), ['http'])
  assert.equal(await readFile(piFile, 'utf8'), raw)
  await assert.rejects(stat(marker), { code: 'ENOENT' })
})

test('a real Pi session loads enabled Skills and Damiao stdio only, reaches deferred tools, and reaps the child', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'damiao-mcp-session-'))
  context.after(() => rm(root, { recursive: true, force: true }))
  const stateDir = join(root, 'state')
  const project = join(root, 'project')
  const pidPath = join(root, 'pid')
  const excludedPath = join(root, 'excluded')
  const serverPath = join(root, 'server.mjs')
  await write(serverPath, `
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
writeFileSync(process.argv[2], String(process.pid));
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.id === undefined) continue;
  const result = request.method === 'initialize'
    ? { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
    : request.method === 'tools/list'
      ? { tools: [{ name: 'ping', description: 'Unique fixture health ping', inputSchema: { type: 'object' } }] }
      : { content: [{ type: 'text', text: 'pong' }] };
  console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
}
`)
  const definition = (path: string) => ({ type: 'stdio' as const, command: process.execPath, args: [serverPath, path] })
  await write(join(project, '.pi/mcp.json'), JSON.stringify({ mcpServers: { project: { ...definition(excludedPath), enabled: true } } }))
  await skill(join(stateDir, 'skills'), 'fixture-custom', 'Loaded in Damiao')
  const settings = new CapabilitySettings(stateDir, root, join(root, 'pi'))
  settings.update({ action: 'add', name: 'fixture', definition: definition(pidPath) })
  settings.update({ action: 'add', name: 'disabled', definition: definition(excludedPath) })
  settings.update({ action: 'edit', name: 'fixture', enabled: true })
  const agentDir = join(root, 'pi')
  const configStore = new BrainModelConfigStore(stateDir, { agentDir })
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), modelsPath: null })
  const openSession = () => openPiSession({
    cwd: project, instructions: 'Fixture', tools: [], onDelta() {},
    context: { history: [], message: {
      id: MessageId.make('fixture'), seq: EventSeq.make(1), threadId: null, role: 'user',
      content: 'ping', refs: [], version: Version.make(1), createdAt: new Date().toISOString(),
    } },
  }, { stateDir, agentDir, configStore, modelRuntime })
  const session = await openSession()
  context.after(() => session.dispose())
  assert.ok(session.resourceLoader.getSkills().skills.some(({ name }) => name === 'fixture-custom'))
  assert.ok(session.getActiveToolNames().includes('tool_search'))
  const toolName = 'mcp__fixture__ping'
  assert.equal(session.getActiveToolNames().includes(toolName), false)
  const query = { query: 'ping' }
  await session.extensionRunner.emitToolCall({ type: 'tool_call', toolName: 'tool_search', toolCallId: 'fixture-search', input: query })
  const search = session.getToolDefinition('tool_search')
  assert.ok(search)
  const toolContext = session.extensionRunner.createToolContext('fixture-search', undefined)
  const result = await search.execute('fixture-search', query, undefined, undefined, toolContext)
  assert.deepEqual(result.details, { loaded: [toolName] })
  assert.ok(session.getActiveToolNames().includes(toolName))
  const pingTool = session.getToolDefinition(toolName)
  assert.ok(pingTool)
  const ping = await pingTool.execute('fixture-ping', {}, undefined, undefined, toolContext)
  assert.match(JSON.stringify(ping), /pong/)
  const pid = Number(await readFile(pidPath, 'utf8'))
  process.kill(pid, 0)
  await session.dispose()
  await session.dispose()
  for (let attempt = 0; attempt < 50; attempt++) {
    try { process.kill(pid, 0) } catch { break }
    await setTimeout(20)
  }
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  await assert.rejects(stat(excludedPath), { code: 'ENOENT' })
  settings.update({ action: 'skill', name: 'fixture-custom', enabled: false })
  settings.update({ action: 'edit', name: 'fixture', enabled: false, exposure: 'hidden' })
  const next = await openSession()
  try {
    assert.equal(next.resourceLoader.getSkills().skills.some(({ name }) => name === 'fixture-custom'), false)
    assert.equal(next.getAllTools().some(({ name }) => name === toolName), false)
  } finally { await next.dispose() }
})
