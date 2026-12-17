import type { CommandRunner } from '../../../platform/command-runner.js'
import { LEGACY_MIGRATED_SENSOR_IDS } from '../migration.js'
import type { ConnectorPlugin } from '../registry.js'
import type { SensorPlugin, SensorRuntime } from '../sensor-runtime.js'
import { createFsWatchSensorPlugin } from './fs-watch-sensor.js'
import { createGithubBuiltinConnectorPlugin, createGithubPrsSensorPlugin } from './github.js'
import { createJiraAssignedSensorPlugin, createJiraBuiltinConnectorPlugin } from './jira.js'
import { asString, asStringList } from '../connector-utils.js'
import { createSlackBuiltinConnectorPlugin, createSlackMentionsSensorPlugin } from './slack.js'

export * from './fs-watch-sensor.js'
export * from './github.js'
export * from './jira.js'
export * from './slack.js'

export interface PresetCatalogOptions {
  readonly runner: CommandRunner['Service']
  readonly fetchImpl?: typeof fetch
  readonly sensorRuntime?: SensorRuntime
  readonly findGhExecutable?: () => string | null
}

export function createConnectorSensorPresets(options: PresetCatalogOptions): {
  readonly connectors: readonly ConnectorPlugin[]
  readonly sensors: readonly SensorPlugin[]
} {
  const { runner, fetchImpl, sensorRuntime, findGhExecutable } = options
  const presetConfig = async (id: keyof typeof LEGACY_MIGRATED_SENSOR_IDS) =>
    (await sensorRuntime?.getRawConfig(LEGACY_MIGRATED_SENSOR_IDS[id]).catch(() => null))?.config

  return {
    connectors: [
      createGithubBuiltinConnectorPlugin({
        runner,
        findGhExecutable,
        getConfiguredRepositories: async () => asStringList((await presetConfig('github'))?.repositories),
      }),
      createJiraBuiltinConnectorPlugin({
        fetchImpl,
        getDefaultJql: async () => asString((await presetConfig('jira'))?.jql) ?? '',
      }),
      createSlackBuiltinConnectorPlugin({
        fetchImpl,
        getChannelAllowlist: async () => asStringList((await presetConfig('slack'))?.channelAllowlist),
      }),
    ],
    sensors: [
      createGithubPrsSensorPlugin(),
      createJiraAssignedSensorPlugin(),
      createSlackMentionsSensorPlugin(),
      createFsWatchSensorPlugin(),
    ],
  }
}
