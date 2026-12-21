import { SourceId, type CapabilitiesSnapshot, type ComposioAccountStatus, type ComposioManagedAccount, type ComposioStatusSnapshot, type LocalCliProbesSnapshot, type PollComposioAuthResult, type ConnectorStatusSnapshot, type SensorStatusSnapshot, type UserPluginsSnapshot } from '@damiao/contracts'

export const stamp = '2026-12-05T08:00:00.000Z'
export const connector: ConnectorStatusSnapshot = {
  descriptor: { id: SourceId.make('github'), kind: 'local-plugin', name: 'GitHub', description: '仓库工具', builtIn: true,
    configSchema: [{ key: 'token', label: '访问密钥', type: 'secret' }, { key: 'endpoint', label: '地址', type: 'string', defaultValue: 'https://example.test' }] },
  config: { id: SourceId.make('github'), kind: 'local-plugin', enabled: false, config: { token: '********', endpoint: 'https://example.test' }, hasSecrets: { token: true }, updatedAt: stamp },
  health: { status: 'disabled', detail: '连接已停用', checkedAt: stamp }, toolCount: 2, readOnlyToolNames: ['list_prs'], boundSensorIds: [SourceId.make('github-prs')],
}
export const sensor: SensorStatusSnapshot = {
  descriptor: { id: SourceId.make('github-prs'), name: 'PR 感知', description: '关注仓库变化', mode: 'pull', connectorId: connector.descriptor.id, builtIn: true, defaultIntervalSec: 60,
    configSchema: [{ key: 'repositories', label: '仓库', type: 'string_list' }, { key: 'token', label: '感知密钥', type: 'secret' }] },
  config: { id: SourceId.make('github-prs'), enabled: true, config: { repositories: ['org/repo'], token: '********' }, hasSecrets: { token: true }, intervalSec: 60, updatedAt: stamp },
  health: 'idle', lastSyncAt: stamp, lastSuccessAt: stamp, lastError: null, consecutiveFailures: 0, nextRetryAt: null, baselineEstablished: true, eventCount: 4,
}
export const pushSensor: SensorStatusSnapshot = {
  ...sensor, descriptor: { id: SourceId.make('fs-watch'), name: '目录监听', description: '本机目录变化', mode: 'push', connectorId: null, builtIn: true,
    configSchema: [{ key: 'paths', label: '监听目录', type: 'string_list' }] },
  config: { id: SourceId.make('fs-watch'), enabled: true, config: { paths: ['/tmp/demo'] }, updatedAt: stamp }, health: 'listening',
}
export const capabilities: CapabilitiesSnapshot = {
  skills: [{ name: 'fixture-skill', path: '/fixture/skills/SKILL.md', sources: ['/fixture/skills'], description: 'Fixture Skill', enabled: true, defaultEnabled: false }],
  configuredMcp: [{ name: 'fixture-mcp', source: '/damiao/mcp.json', transport: 'streamable-http', command: null, args: [], url: 'https://example.test/mcp', envKeys: [], headerKeys: ['Authorization'], enabled: true, exposure: 'direct', imported: true }],
  discoveredMcp: [{ name: 'local-mcp', source: '/pi/mcp.json', transport: 'stdio', command: 'node', args: ['server.mjs'], url: null, envKeys: ['API_KEY'], headerKeys: [], enabled: false, exposure: 'deferred', imported: false }], warnings: [],
}
export const plugins: UserPluginsSnapshot = {
  connectorsDir: '/tmp/fixture/connectors', sensorsDir: '/tmp/fixture/sensors', loadedConnectorIds: [], loadedSensorIds: [], diagnostics: [], lastReloadedAt: null,
}

export const composio: ComposioStatusSnapshot = {
  hasApiKey: false,
  apiKey: null,
  accounts: [],
  catalog: [
    { slug: 'gmail', name: 'Gmail', description: '邮件', category: 'mail', supportsMultiAccount: true, supportsSensor: true },
    { slug: 'googlecalendar', name: 'Google Calendar', description: '日历和日程', category: 'calendar', supportsMultiAccount: true, supportsSensor: false },
    { slug: 'notion', name: 'Notion', description: '页面和数据库', category: 'docs', supportsMultiAccount: true, supportsSensor: false },
    { slug: 'linear', name: 'Linear', description: '项目和工单', category: 'issues', supportsMultiAccount: true, supportsSensor: false },
  ],
}

export function makeComposioAccount(index: number, label: string, status: ComposioAccountStatus, toolkit = 'gmail'): ComposioManagedAccount {
  return {
    authId: `cauth_00000000-0000-0000-0000-${String(index).padStart(12, '0')}`,
    connectorId: SourceId.make(`mcp:composio-${toolkit}-${index}`),
    toolkit, label, status, connectedAccountId: `ca_${index}`, sessionId: `session_${index}`,
    sensorId: status === 'active' && toolkit === 'gmail' ? SourceId.make(`gmail-${index}`) : null,
    error: status === 'failed' || status === 'expired' ? '授权已失效' : null,
    createdAt: stamp, updatedAt: stamp,
  }
}

export function makeComposioConnection(account: ComposioManagedAccount): PollComposioAuthResult {
  const name = composio.catalog.find(({ slug }) => slug === account.toolkit)?.name ?? account.toolkit
  const gmailSensor = account.sensorId ? {
    ...sensor,
    descriptor: { ...sensor.descriptor, id: account.sensorId, name: `Gmail 感知 · ${account.label}`, connectorId: account.connectorId, configSchema: [] },
    config: { ...sensor.config, id: account.sensorId, enabled: false, config: {} },
  } : null
  return {
    account,
    connector: {
      ...connector,
      descriptor: { id: account.connectorId, name: `${name} · ${account.label}`, kind: 'mcp', builtIn: false,
        managedBy: 'composio', accountLabel: account.label, icon: account.toolkit, configSchema: [], description: '通过 Composio OAuth 连接。' },
      config: { id: account.connectorId, kind: 'mcp', enabled: true, config: {}, updatedAt: stamp },
      health: { status: 'ready', detail: '检测通过', checkedAt: stamp },
      toolCount: 3,
      readOnlyToolNames: ['GMAIL_LIST_MESSAGES'],
      boundSensorIds: gmailSensor ? [gmailSensor.descriptor.id] : [],
    },
    sensor: gmailSensor,
  }
}

export const cliProbes: LocalCliProbesSnapshot = {
  checkedAt: stamp,
  items: [
    { id: 'gh', name: 'GitHub CLI', command: 'gh', status: 'ready', path: '/usr/local/bin/gh', version: '2.90.0', detail: '已登录 GitHub', installUrl: 'https://cli.github.com/' },
    { id: 'kubectl', name: 'Kubernetes CLI', command: 'kubectl', status: 'needs_login', path: '/usr/local/bin/kubectl', version: '1.34.0', detail: '没有可用的 Kubernetes 上下文', installUrl: 'http://example.test/kube' },
    { id: 'docker', name: 'Docker CLI', command: 'docker', status: 'missing', path: null, version: null, detail: '未找到 docker', installUrl: 'javascript:alert(1)' },
    { id: 'aws', name: 'AWS CLI', command: 'aws', status: 'error', path: '/usr/local/bin/aws', version: null, detail: '探测命令超时', installUrl: '//example.test/aws' },
  ],
}
