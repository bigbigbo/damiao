import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  ConnectorsConfig,
  defaultConnectorsConfig,
  defaultGithubConnectorConfig,
  ValidationError,
  type UpdateConnectorsConfig,
} from '@damiao/contracts'
import { Option, Schema } from 'effect'
import { LEGACY_MIGRATED_SENSOR_IDS } from './migration.js'
import { readConnectorRegistryFile } from './registry.js'
import { readSensorConfigFile } from './sensor-runtime.js'
import {
  REDACTED_SECRET_PLACEHOLDER,
  atomicWriteJsonFile,
  createDirectoryAsyncLock,
} from './store-utils.js'

export { REDACTED_SECRET_PLACEHOLDER }

const decodeConfigOption = Schema.decodeUnknownOption(ConnectorsConfig)
const withLock = createDirectoryAsyncLock()

export async function withConnectorsConfigLock<Value>(
  directory: string,
  fn: () => Promise<Value>,
): Promise<Value> {
  return withLock(directory, fn)
}

export function connectorsConfigLockPendingCount(directory: string): number {
  return withLock.pendingCount(directory)
}

export function connectorsConfigPath(directory: string): string {
  return join(directory, 'connectors', 'config.json')
}

function normalizeStringList(items: readonly string[] | undefined): string[] {
  if (!items) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of items) {
    const trimmed = item.trim()
    if (!trimmed) continue
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

function normalizeNullableString(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function mergeSecret(existing: string | null, incoming: string | null | undefined): string | null {
  if (incoming === undefined) return existing
  if (incoming === null) return null
  const trimmed = incoming.trim()
  if (!trimmed) return null
  if (trimmed === REDACTED_SECRET_PLACEHOLDER) return existing
  return trimmed
}

export function redactConnectorsConfig(config: ConnectorsConfig): ConnectorsConfig {
  const hasSlackToken = Boolean(config.slack.token && config.slack.token.trim().length > 0)
  const hasJiraToken = Boolean(config.jira.apiToken && config.jira.apiToken.trim().length > 0)
  return {
    ...config,
    slack: {
      ...config.slack,
      token: hasSlackToken ? REDACTED_SECRET_PLACEHOLDER : null,
      hasToken: hasSlackToken,
    },
    jira: {
      ...config.jira,
      apiToken: hasJiraToken ? REDACTED_SECRET_PLACEHOLDER : null,
      hasApiToken: hasJiraToken,
    },
  }
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function asCleanStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return normalizeStringList(value.filter((item): item is string => typeof item === 'string'))
}

async function readV2ProjectedConnectorsConfig(directory: string): Promise<ConnectorsConfig | null> {
  try {
    const [regFile, sensorFile] = await Promise.all([
      readConnectorRegistryFile(directory),
      readSensorConfigFile(directory),
    ])
    const hasV2 =
      regFile.updatedAt !== null
      || sensorFile.updatedAt !== null
      || Object.keys(regFile.connectors).length > 0
      || Object.keys(sensorFile.sensors).length > 0
    if (!hasV2) return null

    const ghConn = regFile.connectors.github
    const jiraConn = regFile.connectors.jira
    const slackConn = regFile.connectors.slack
    const ghSensor = sensorFile.sensors[LEGACY_MIGRATED_SENSOR_IDS.github]
    const jiraSensor = sensorFile.sensors[LEGACY_MIGRATED_SENSOR_IDS.jira]
    const slackSensor = sensorFile.sensors[LEGACY_MIGRATED_SENSOR_IDS.slack]

    const slackToken = asNonEmptyString(slackConn?.config.token)
    const jiraApiToken = asNonEmptyString(jiraConn?.config.apiToken)
    const timestamps = [
      ghConn?.updatedAt,
      jiraConn?.updatedAt,
      slackConn?.updatedAt,
      ghSensor?.updatedAt,
      jiraSensor?.updatedAt,
      slackSensor?.updatedAt,
    ].filter((ts): ts is string => typeof ts === 'string' && ts.length > 0)
    const latestUpdatedAt = timestamps.length > 0 ? timestamps.sort().at(-1)! : null

    return {
      maxFragments: sensorFile.maxFragments,
      github: {
        enabled: ghConn?.enabled ?? defaultGithubConnectorConfig.enabled,
        pollIntervalSec: ghSensor?.intervalSec ?? defaultGithubConnectorConfig.pollIntervalSec,
        repositories: asCleanStringList(ghSensor?.config.repositories).map((r) => r.toLowerCase()),
      },
      slack: {
        enabled: slackConn?.enabled ?? defaultConnectorsConfig.slack.enabled,
        pollIntervalSec: slackSensor?.intervalSec ?? defaultConnectorsConfig.slack.pollIntervalSec,
        endpointUrl: asNonEmptyString(slackConn?.config.endpointUrl),
        token: slackToken,
        hasToken: Boolean(slackToken),
        channelAllowlist: asCleanStringList(slackSensor?.config.channelAllowlist),
        mentionHandles: asCleanStringList(slackSensor?.config.mentionHandles),
      },
      jira: {
        enabled: jiraConn?.enabled ?? defaultConnectorsConfig.jira.enabled,
        pollIntervalSec: jiraSensor?.intervalSec ?? defaultConnectorsConfig.jira.pollIntervalSec,
        baseUrl: asNonEmptyString(jiraConn?.config.baseUrl),
        email: asNonEmptyString(jiraConn?.config.email),
        apiToken: jiraApiToken,
        hasApiToken: Boolean(jiraApiToken),
        jql: asNonEmptyString(jiraSensor?.config.jql) ?? defaultConnectorsConfig.jira.jql,
        projectAllowlist: asCleanStringList(jiraSensor?.config.projectAllowlist).map((k) => k.toUpperCase()),
      },
      updatedAt: latestUpdatedAt,
    }
  } catch {
    return null
  }
}

export async function readRawConnectorsConfig(directory: string): Promise<ConnectorsConfig> {
  const projected = await readV2ProjectedConnectorsConfig(directory)
  if (projected) return projected

  const filePath = connectorsConfigPath(directory)
  let rawText: string
  try {
    rawText = await readFile(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return defaultConnectorsConfig
    }
    throw error
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return defaultConnectorsConfig
  }

  const decoded = decodeConfigOption(parsed)
  if (Option.isSome(decoded)) {
    return {
      ...decoded.value,
      slack: {
        ...decoded.value.slack,
        hasToken: Boolean(decoded.value.slack.token),
      },
      jira: {
        ...decoded.value.jira,
        hasApiToken: Boolean(decoded.value.jira.apiToken),
      },
    }
  }
  return defaultConnectorsConfig
}

export async function readPublicConnectorsConfig(directory: string): Promise<ConnectorsConfig> {
  return redactConnectorsConfig(await readRawConnectorsConfig(directory))
}

export async function writeConnectorsConfig(
  directory: string,
  patch: UpdateConnectorsConfig,
  now = new Date(),
): Promise<ConnectorsConfig> {
  return withConnectorsConfigLock(directory, async () => {
    const current = await readRawConnectorsConfig(directory)
    const nextRaw: ConnectorsConfig = {
      maxFragments: patch.maxFragments ?? current.maxFragments,
      github: {
        ...(current.github ?? defaultGithubConnectorConfig),
        ...patch.github,
        repositories: normalizeStringList((patch.github?.repositories ?? current.github?.repositories)?.map((repo) => repo.toLowerCase())),
      },
      slack: {
        enabled: patch.slack?.enabled ?? current.slack.enabled,
        pollIntervalSec: patch.slack?.pollIntervalSec ?? current.slack.pollIntervalSec,
        endpointUrl: patch.slack?.endpointUrl !== undefined
          ? normalizeNullableString(patch.slack.endpointUrl)
          : current.slack.endpointUrl,
        token: mergeSecret(current.slack.token, patch.slack?.token),
        hasToken: Boolean(mergeSecret(current.slack.token, patch.slack?.token)),
        channelAllowlist: patch.slack?.channelAllowlist !== undefined
          ? normalizeStringList(patch.slack.channelAllowlist)
          : [...current.slack.channelAllowlist],
        mentionHandles: patch.slack?.mentionHandles !== undefined
          ? normalizeStringList(patch.slack.mentionHandles)
          : [...current.slack.mentionHandles],
      },
      jira: {
        enabled: patch.jira?.enabled ?? current.jira.enabled,
        pollIntervalSec: patch.jira?.pollIntervalSec ?? current.jira.pollIntervalSec,
        baseUrl: patch.jira?.baseUrl !== undefined
          ? normalizeNullableString(patch.jira.baseUrl)
          : current.jira.baseUrl,
        email: patch.jira?.email !== undefined
          ? normalizeNullableString(patch.jira.email)
          : current.jira.email,
        apiToken: mergeSecret(current.jira.apiToken, patch.jira?.apiToken),
        hasApiToken: Boolean(mergeSecret(current.jira.apiToken, patch.jira?.apiToken)),
        jql: (patch.jira?.jql ?? current.jira.jql).trim(),
        projectAllowlist: patch.jira?.projectAllowlist !== undefined
          ? normalizeStringList(patch.jira.projectAllowlist).map((key) => key.toUpperCase())
          : [...current.jira.projectAllowlist],
      },
      updatedAt: now.toISOString(),
    }

    const validated = decodeConfigOption(nextRaw)
    if (Option.isNone(validated)) {
      throw new ValidationError({ message: 'Invalid connectors configuration payload' })
    }

    await atomicWriteJsonFile(connectorsConfigPath(directory), validated.value, 'connectors')

    return redactConnectorsConfig(validated.value)
  })
}
