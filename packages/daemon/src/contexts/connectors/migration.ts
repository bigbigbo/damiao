import { randomUUID } from 'node:crypto'
import { access, link, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  ConnectorsConfig,
  type ConnectorInstanceConfig,
  defaultGithubConnectorConfig,
  type SensorInstanceConfig,
  type SourceId,
} from '@damiao/contracts'
import { Option, Schema } from 'effect'
import { connectorsConfigPath } from './config.js'
import {
  connectorRegistryFilePath,
  readConnectorRegistryFile,
  withConnectorRegistryLock,
  writeConnectorRegistryFile,
} from './registry.js'
import {
  readSensorConfigFile,
  sensorsConfigFilePath,
  withSensorConfigLock,
  writeSensorConfigFile,
} from './sensor-runtime.js'
import { atomicWriteJsonFile } from './store-utils.js'

const decodeLegacyConfig = Schema.decodeUnknownOption(ConnectorsConfig)

export const LEGACY_MIGRATED_SENSOR_IDS = {
  github: 'github-prs' as SourceId,
  jira: 'jira-assigned' as SourceId,
  slack: 'slack-mentions' as SourceId,
} as const

export interface LegacyMigrationResult {
  readonly migrated: boolean
  readonly reason: 'migrated' | 'no_legacy_config' | 'already_migrated' | 'invalid_legacy_config'
  readonly backupPath: string | null
  readonly markerPath: string
  readonly connectorsPath: string
  readonly sensorsPath: string
  readonly migratedConnectors: readonly SourceId[]
  readonly migratedSensors: readonly SourceId[]
  readonly ignoredLegacyKeys: readonly string[]
}

export function legacyConnectorsBackupPath(directory: string): string {
  return `${connectorsConfigPath(directory)}.bak`
}

export function legacyMigrationMarkerPath(directory: string): string {
  return join(directory, 'connectors', '.migration-v1.done.json')
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function writeBackupAtomic(rawContent: string, backupPath: string, allowOverwrite: boolean): Promise<void> {
  const parent = dirname(backupPath)
  await mkdir(parent, { recursive: true, mode: 0o700 })
  if (allowOverwrite) {
    const tmpPath = join(parent, `.tmp-legacy-config-${randomUUID()}.bak`)
    try {
      await writeFile(tmpPath, rawContent, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      await rename(tmpPath, backupPath)
    } finally {
      await rm(tmpPath, { force: true })
    }
    return
  }
  if (await fileExists(backupPath)) return
  const tmpPath = join(parent, `.tmp-legacy-config-${randomUUID()}.bak`)
  try {
    await writeFile(tmpPath, rawContent, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    await link(tmpPath, backupPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return
    throw error
  } finally {
    await rm(tmpPath, { force: true })
  }
}

/**
 * One-time, lossless migration from legacy `<agentHome>/connectors/config.json` into the new
 * Connector (`connectors/registry.json`) + Sensor (`sensors/config.json`) layout.
 *
 * Atomicity & Recovery (B4 / I9 / M9 / R2-M4):
 * - Uses an atomic completion marker (`connectors/.migration-v1.done.json`) written LAST.
 * - Only exits early as `already_migrated` when the completion marker exists.
 * - Reads & validates legacy `connectors/config.json` BEFORE writing `.bak`, so corrupt legacy
 *   JSON never creates a stray backup file.
 * - If `registry.json` and/or `sensors/config.json` already exist before the marker was written,
 *   reads existing files and merges ONLY missing legacy connectors/sensors without ever clobbering
 *   existing user-edited entries (preserving `invalidRaw*`, `extraTopLevel`, and existing `maxFragments`).
 * - Preserves `maxFragments` alongside `github`, `jira`, and `slack` credentials, endpoints, JQL,
 *   repositories, and allowlists; records the names of unsupported legacy entries.
 * - Leaves legacy `connectors/config.json` untouched so Slice 1 routes keep running cleanly.
 *
 * Slice 2 bootstrap boundary note (I8):
 * Calling `migrateLegacyConnectorsConfig()` during daemon startup is intentionally deferred to
 * Slice 2 when built-in Connector/Sensor plugins replace legacy `/v1/connectors/*` routes, so
 * Slice 1 avoids split-brain edits between legacy `config.json` and v2 config files.
 */
export async function migrateLegacyConnectorsConfig(
  directory: string,
  now = new Date(),
): Promise<LegacyMigrationResult> {
  const legacyPath = connectorsConfigPath(directory)
  const backupPath = legacyConnectorsBackupPath(directory)
  const markerPath = legacyMigrationMarkerPath(directory)
  const connectorsPath = connectorRegistryFilePath(directory)
  const sensorsPath = sensorsConfigFilePath(directory)

  return withConnectorRegistryLock(directory, () =>
    withSensorConfigLock(directory, async () => {
      if (await fileExists(markerPath)) {
        return {
          migrated: false,
          reason: 'already_migrated',
          backupPath: (await fileExists(backupPath)) ? backupPath : null,
          markerPath,
          connectorsPath,
          sensorsPath,
          migratedConnectors: [],
          migratedSensors: [],
          ignoredLegacyKeys: [],
        }
      }

      const hasRegistry = await fileExists(connectorsPath)
      const hasSensors = await fileExists(sensorsPath)

      let rawText: string
      try {
        rawText = await readFile(legacyPath, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return {
            migrated: false,
            reason: 'no_legacy_config',
            backupPath: null,
            markerPath,
            connectorsPath,
            sensorsPath,
            migratedConnectors: [],
            migratedSensors: [],
            ignoredLegacyKeys: [],
          }
        }
        throw error
      }

      let parsed: unknown
      try {
        parsed = JSON.parse(rawText)
      } catch {
        return {
          migrated: false,
          reason: 'invalid_legacy_config',
          backupPath: null,
          markerPath,
          connectorsPath,
          sensorsPath,
          migratedConnectors: [],
          migratedSensors: [],
          ignoredLegacyKeys: [],
        }
      }

      const decoded = decodeLegacyConfig(parsed)
      if (Option.isNone(decoded)) {
        return {
          migrated: false,
          reason: 'invalid_legacy_config',
          backupPath: null,
          markerPath,
          connectorsPath,
          sensorsPath,
          migratedConnectors: [],
          migratedSensors: [],
          ignoredLegacyKeys: [],
        }
      }

      const legacy = decoded.value
      const github = legacy.github ?? defaultGithubConnectorConfig
      const jira = legacy.jira
      const slack = legacy.slack
      const nowIso = now.toISOString()

      // Refresh backup only when neither target exists yet; never overwrite once a target exists.
      await writeBackupAtomic(rawText, backupPath, !hasRegistry && !hasSensors)

      const legacyConnectors: Record<SourceId, ConnectorInstanceConfig> = {
        github: {
          id: 'github',
          kind: 'local-plugin',
          enabled: github.enabled,
          config: {},
          updatedAt: nowIso,
        },
        jira: {
          id: 'jira',
          kind: 'local-plugin',
          enabled: jira.enabled,
          config: {
            baseUrl: jira.baseUrl,
            email: jira.email,
            apiToken: jira.apiToken,
          },
          secretKeys: ['apiToken'],
          hasSecrets: {
            apiToken: Boolean(jira.apiToken && jira.apiToken.trim().length > 0),
          },
          updatedAt: nowIso,
        },
        slack: {
          id: 'slack',
          kind: 'local-plugin',
          enabled: slack.enabled,
          config: {
            endpointUrl: slack.endpointUrl,
            token: slack.token,
          },
          secretKeys: ['token'],
          hasSecrets: {
            token: Boolean(slack.token && slack.token.trim().length > 0),
          },
          updatedAt: nowIso,
        },
      }

      const existingRegistry = await readConnectorRegistryFile(directory)
      const mergedConnectors: Record<string, ConnectorInstanceConfig> = {
        ...existingRegistry.connectors,
      }
      const migratedConnectors: SourceId[] = []
      for (const [id, entry] of Object.entries(legacyConnectors)) {
        const alreadyPresent =
          id in existingRegistry.connectors
          || (existingRegistry.invalidRawConnectors !== undefined && id in existingRegistry.invalidRawConnectors)
        if (!alreadyPresent) {
          mergedConnectors[id] = entry
          migratedConnectors.push(id)
        }
      }
      if (!hasRegistry || migratedConnectors.length > 0) {
        await writeConnectorRegistryFile(directory, {
          version: 1,
          connectors: mergedConnectors,
          invalidRawConnectors: existingRegistry.invalidRawConnectors,
          extraTopLevel: existingRegistry.extraTopLevel,
          updatedAt: nowIso,
        })
      }

      const legacySensors: Record<SourceId, SensorInstanceConfig> = {
        [LEGACY_MIGRATED_SENSOR_IDS.github]: {
          id: LEGACY_MIGRATED_SENSOR_IDS.github,
          enabled: github.enabled,
          connectorId: 'github',
          intervalSec: github.pollIntervalSec,
          config: {
            repositories: [...github.repositories],
          },
          secretKeys: [],
          updatedAt: nowIso,
        },
        [LEGACY_MIGRATED_SENSOR_IDS.jira]: {
          id: LEGACY_MIGRATED_SENSOR_IDS.jira,
          enabled: jira.enabled,
          connectorId: 'jira',
          intervalSec: jira.pollIntervalSec,
          config: {
            jql: jira.jql,
            projectAllowlist: [...jira.projectAllowlist],
          },
          secretKeys: [],
          updatedAt: nowIso,
        },
        [LEGACY_MIGRATED_SENSOR_IDS.slack]: {
          id: LEGACY_MIGRATED_SENSOR_IDS.slack,
          enabled: slack.enabled,
          connectorId: 'slack',
          intervalSec: slack.pollIntervalSec,
          config: {
            channelAllowlist: [...slack.channelAllowlist],
            mentionHandles: [...slack.mentionHandles],
          },
          secretKeys: [],
          updatedAt: nowIso,
        },
      }

      const existingSensors = await readSensorConfigFile(directory)
      const mergedSensors: Record<string, SensorInstanceConfig> = {
        ...existingSensors.sensors,
      }
      const migratedSensors: SourceId[] = []
      for (const [id, entry] of Object.entries(legacySensors)) {
        const alreadyPresent =
          id in existingSensors.sensors
          || (existingSensors.invalidRawSensors !== undefined && id in existingSensors.invalidRawSensors)
        if (!alreadyPresent) {
          mergedSensors[id] = entry
          migratedSensors.push(id)
        }
      }
      if (!hasSensors || migratedSensors.length > 0) {
        await writeSensorConfigFile(directory, {
          version: 1,
          maxFragments: hasSensors ? existingSensors.maxFragments : legacy.maxFragments,
          sensors: mergedSensors,
          invalidRawSensors: existingSensors.invalidRawSensors,
          extraTopLevel: existingSensors.extraTopLevel,
          updatedAt: nowIso,
        })
      }

      const ignoredLegacyKeys = Object.keys(parsed as object).filter((key) => !Object.hasOwn(legacy, key))

      // Write atomic completion marker LAST after backup and both target files exist cleanly.
      await atomicWriteJsonFile(
        markerPath,
        {
          version: 1,
          migratedAt: nowIso,
          migratedConnectors,
          migratedSensors,
          ignoredLegacyKeys,
        },
        'migration-marker',
      )

      return {
        migrated: true,
        reason: 'migrated',
        backupPath,
        markerPath,
        connectorsPath,
        sensorsPath,
        migratedConnectors,
        migratedSensors,
        ignoredLegacyKeys,
      }
    }),
  )
}
