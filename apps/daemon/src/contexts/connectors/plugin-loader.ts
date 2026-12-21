import { createHash } from 'node:crypto'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  ConfigFieldSchema,
  SensorIntervalSec,
  SensorMode,
  SourceId,
  type UserPluginDiagnostic,
  type UserPluginKind,
  type UserPluginsReloadResult,
  type UserPluginsSnapshot,
} from '@damiao/contracts'
import { Option, Schema } from 'effect'
import type { ConnectorPlugin, ConnectorRegistry } from './registry.js'
import { bindVerification } from './verification.js'
import type { SensorPlugin, SensorRuntime } from './sensor-runtime.js'
import {
  createKeyedAsyncLock,
  extractSecretStrings,
  isPlainObject,
  scrubSecretsFromText,
  secretKeysFromSchema,
} from './store-utils.js'

const decodeSourceId = Schema.decodeUnknownOption(SourceId)
const decodeConfigField = Schema.decodeUnknownOption(ConfigFieldSchema)
const decodeSensorMode = Schema.decodeUnknownOption(SensorMode)
const decodeSensorInterval = Schema.decodeUnknownOption(SensorIntervalSec)

export const DEFAULT_PLUGIN_IMPORT_TIMEOUT_MS = 5_000

export interface UserPluginLoaderOptions {
  readonly directory: string
  readonly connectorRegistry: ConnectorRegistry
  readonly sensorRuntime: SensorRuntime
  readonly importTimeoutMs?: number
  readonly now?: () => Date
}

function isPathInsideDir(realDir: string, realTarget: string): boolean {
  const rel = relative(realDir, realTarget)
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

function compareLexical(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function validateNonBlankStringArray(value: unknown, fieldLabel: string): readonly string[] | string {
  if (!Array.isArray(value)) {
    return `${fieldLabel} must be an array of non-empty strings.`
  }
  const result: string[] = []
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i]
    if (typeof item !== 'string' || item.trim().length === 0) {
      return `${fieldLabel}[${i}] must be a non-empty string.`
    }
    result.push(item.trim())
  }
  return result
}

function validateConfigSchema(rawSchema: unknown): readonly ConfigFieldSchema[] | string {
  if (!Array.isArray(rawSchema)) {
    return 'configSchema must be an array.'
  }
  const fields: ConfigFieldSchema[] = []
  const seenKeys = new Set<string>()
  for (let i = 0; i < rawSchema.length; i += 1) {
    const decoded = decodeConfigField(rawSchema[i])
    if (Option.isNone(decoded)) {
      return `configSchema[${i}] is invalid.`
    }
    if (seenKeys.has(decoded.value.key)) {
      return `configSchema contains duplicate key "${decoded.value.key}".`
    }
    seenKeys.add(decoded.value.key)
    fields.push(decoded.value)
  }
  return fields
}

function extractPluginIdHint(raw: unknown): string | null {
  if (!isPlainObject(raw)) return null
  if (typeof raw.id === 'string' && raw.id.trim().length > 0) {
    return raw.id.trim()
  }
  return null
}

function validateConnectorPluginExport(raw: unknown): { ok: true; plugin: ConnectorPlugin } | { ok: false; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Connector module must export a plain plugin object as default or named "plugin".' }
  }
  const parsedId = decodeSourceId(raw.id)
  if (Option.isNone(parsedId)) {
    return { ok: false, error: `Invalid connector id "${String(raw.id ?? '')}".` }
  }
  if (parsedId.value.startsWith('mcp:')) {
    return { ok: false, error: `User connector "${parsedId.value}" cannot use reserved "mcp:" prefix.` }
  }
  if (raw.kind !== 'local-plugin') {
    return { ok: false, error: `User connector "${parsedId.value}" must declare kind: "local-plugin".` }
  }
  if (typeof raw.name !== 'string' || raw.name.trim().length === 0) {
    return { ok: false, error: `Connector "${parsedId.value}" must declare a non-empty name.` }
  }
  if (typeof raw.description !== 'string' || raw.description.trim().length === 0) {
    return { ok: false, error: `Connector "${parsedId.value}" must declare a non-empty description.` }
  }
  const configSchema = validateConfigSchema(raw.configSchema)
  if (typeof configSchema === 'string') {
    return { ok: false, error: `Connector "${parsedId.value}": ${configSchema}` }
  }
  if (typeof raw.probe !== 'function') {
    return { ok: false, error: `Connector "${parsedId.value}" must implement probe(ctx).` }
  }
  if (raw.getTools !== undefined && typeof raw.getTools !== 'function') {
    return { ok: false, error: `Connector "${parsedId.value}" getTools must be a function when provided.` }
  }
  if (raw.createReadOnlyClient !== undefined && typeof raw.createReadOnlyClient !== 'function') {
    return { ok: false, error: `Connector "${parsedId.value}" createReadOnlyClient must be a function when provided.` }
  }

  let readOnlyToolAllowlist: readonly string[] | undefined
  if (raw.readOnlyToolAllowlist !== undefined) {
    const validated = validateNonBlankStringArray(raw.readOnlyToolAllowlist, 'readOnlyToolAllowlist')
    if (typeof validated === 'string') {
      return { ok: false, error: `Connector "${parsedId.value}": ${validated}` }
    }
    readOnlyToolAllowlist = validated
  }

  let readOnlyNativeMethods: readonly string[] | undefined
  if (raw.readOnlyNativeMethods !== undefined) {
    const validated = validateNonBlankStringArray(raw.readOnlyNativeMethods, 'readOnlyNativeMethods')
    if (typeof validated === 'string') {
      return { ok: false, error: `Connector "${parsedId.value}": ${validated}` }
    }
    readOnlyNativeMethods = validated
  }

  const verification = bindVerification(raw.verification)
  if (raw.verification !== undefined && !verification) {
    return { ok: false, error: `Connector "${parsedId.value}" has an invalid verification capability.` }
  }
  const probeFn = raw.probe as ConnectorPlugin['probe']
  const getToolsFn = raw.getTools as ConnectorPlugin['getTools']
  const createReadOnlyClientFn = raw.createReadOnlyClient as ConnectorPlugin['createReadOnlyClient']

  // Always stamp builtIn: false so user plugins can never spoof built-in status.
  const plugin: ConnectorPlugin = {
    id: parsedId.value,
    kind: 'local-plugin',
    name: raw.name.trim(),
    description: raw.description.trim(),
    builtIn: false,
    configSchema,
    ...(verification ? { verification } : {}),
    ...(readOnlyToolAllowlist !== undefined ? { readOnlyToolAllowlist } : {}),
    ...(readOnlyNativeMethods !== undefined ? { readOnlyNativeMethods } : {}),
    probe: (ctx) => probeFn.call(raw, ctx),
    ...(getToolsFn ? { getTools: (ctx) => getToolsFn.call(raw, ctx) } : {}),
    ...(createReadOnlyClientFn ? { createReadOnlyClient: (ctx) => createReadOnlyClientFn.call(raw, ctx) } : {}),
  }
  return { ok: true, plugin }
}

function validateSensorPluginExport(raw: unknown): { ok: true; plugin: SensorPlugin } | { ok: false; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Sensor module must export a plain plugin object as default or named "plugin".' }
  }
  const parsedId = decodeSourceId(raw.id)
  if (Option.isNone(parsedId)) {
    return { ok: false, error: `Invalid sensor id "${String(raw.id ?? '')}".` }
  }
  if (typeof raw.name !== 'string' || raw.name.trim().length === 0) {
    return { ok: false, error: `Sensor "${parsedId.value}" must declare a non-empty name.` }
  }
  if (typeof raw.description !== 'string' || raw.description.trim().length === 0) {
    return { ok: false, error: `Sensor "${parsedId.value}" must declare a non-empty description.` }
  }
  const parsedMode = decodeSensorMode(raw.mode)
  if (Option.isNone(parsedMode)) {
    return { ok: false, error: `Sensor "${parsedId.value}" must declare mode "pull", "push", or "agent-patrol".` }
  }
  const mode = parsedMode.value

  let connectorId: SourceId | null = null
  if (raw.connectorId !== undefined && raw.connectorId !== null) {
    const parsedConnId = decodeSourceId(raw.connectorId)
    if (Option.isNone(parsedConnId)) {
      return { ok: false, error: `Sensor "${parsedId.value}" declares invalid connectorId "${String(raw.connectorId)}".` }
    }
    connectorId = parsedConnId.value
  }

  let defaultIntervalSec: number | undefined
  if (raw.defaultIntervalSec !== undefined) {
    const parsedInterval = decodeSensorInterval(raw.defaultIntervalSec)
    if (Option.isNone(parsedInterval)) {
      return {
        ok: false,
        error: `Sensor "${parsedId.value}" defaultIntervalSec must be an integer between 5 and 86400.`,
      }
    }
    defaultIntervalSec = parsedInterval.value
  }

  const configSchema = validateConfigSchema(raw.configSchema)
  if (typeof configSchema === 'string') {
    return { ok: false, error: `Sensor "${parsedId.value}": ${configSchema}` }
  }

  if (mode === 'pull' && typeof raw.poll !== 'function') {
    return { ok: false, error: `Pull sensor "${parsedId.value}" must implement poll(ctx).` }
  }
  if (mode === 'push' && typeof raw.start !== 'function') {
    return { ok: false, error: `Push sensor "${parsedId.value}" must implement start(ctx).` }
  }
  if (mode === 'agent-patrol' && typeof raw.patrolPrompt !== 'function') {
    return { ok: false, error: `Agent-patrol sensor "${parsedId.value}" must implement patrolPrompt(ctx).` }
  }

  const pollFn = typeof raw.poll === 'function' ? (raw.poll as NonNullable<SensorPlugin['poll']>) : undefined
  const startFn = typeof raw.start === 'function' ? (raw.start as NonNullable<SensorPlugin['start']>) : undefined
  const patrolPromptFn =
    typeof raw.patrolPrompt === 'function' ? (raw.patrolPrompt as NonNullable<SensorPlugin['patrolPrompt']>) : undefined

  // Always stamp builtIn: false so user plugins can never spoof built-in status.
  const plugin: SensorPlugin = {
    id: parsedId.value,
    name: raw.name.trim(),
    description: raw.description.trim(),
    mode,
    connectorId,
    ...(defaultIntervalSec !== undefined ? { defaultIntervalSec } : {}),
    configSchema,
    builtIn: false,
    ...(pollFn ? { poll: (ctx) => pollFn.call(raw, ctx) } : {}),
    ...(startFn ? { start: (ctx) => startFn.call(raw, ctx) } : {}),
    ...(patrolPromptFn ? { patrolPrompt: (ctx) => patrolPromptFn.call(raw, ctx) } : {}),
  }
  return { ok: true, plugin }
}

/**
 * Dynamic `.mjs` user plugin loader & hot-reload controller for `<agentHome>/connectors/*.mjs`
 * and `<agentHome>/sensors/*.mjs`.
 */
export class UserPluginLoader {
  readonly connectorsDir: string
  readonly sensorsDir: string

  private readonly connectorRegistry: ConnectorRegistry
  private readonly sensorRuntime: SensorRuntime
  private readonly importTimeoutMs: number
  private readonly now: () => Date
  private readonly withReloadLock = createKeyedAsyncLock()

  private readonly loadedConnectorIds = new Set<SourceId>()
  private readonly loadedSensorIds = new Set<SourceId>()
  private readonly loadedSensorModes = new Map<SourceId, SensorPlugin['mode']>()
  private diagnostics: UserPluginDiagnostic[] = []
  private lastReloadedAt: string | null = null

  constructor(options: UserPluginLoaderOptions) {
    this.connectorsDir = join(options.directory, 'connectors')
    this.sensorsDir = join(options.directory, 'sensors')
    this.connectorRegistry = options.connectorRegistry
    this.sensorRuntime = options.sensorRuntime
    this.importTimeoutMs = Math.max(10, options.importTimeoutMs ?? DEFAULT_PLUGIN_IMPORT_TIMEOUT_MS)
    this.now = options.now ?? (() => new Date())
  }

  getSnapshot(): UserPluginsSnapshot {
    return {
      connectorsDir: this.connectorsDir,
      sensorsDir: this.sensorsDir,
      diagnostics: [...this.diagnostics],
      loadedConnectorIds: [...this.loadedConnectorIds].sort(compareLexical),
      loadedSensorIds: [...this.loadedSensorIds].sort(compareLexical),
      lastReloadedAt: this.lastReloadedAt,
    }
  }

  private async collectKnownSecrets(): Promise<readonly string[]> {
    const secrets: string[] = []
    for (const descriptor of this.connectorRegistry.listDescriptors()) {
      const connSecrets = await this.connectorRegistry.getSecretValuesForScrubbing(descriptor.id)
      secrets.push(...connSecrets)
    }
    for (const descriptor of this.sensorRuntime.listDescriptors()) {
      try {
        const cfg = await this.sensorRuntime.getRawConfig(descriptor.id)
        const keys = secretKeysFromSchema(descriptor.configSchema, cfg.secretKeys)
        if (keys.length > 0) {
          secrets.push(...extractSecretStrings(cfg.config, keys))
        }
      } catch {
        // Ignore unreadable sensor entries when collecting scrubbing candidates.
      }
    }
    return secrets
  }

  private async listCandidateFiles(dir: string): Promise<{
    readonly realDir: string | null
    readonly fileNames: readonly string[]
  }> {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { realDir: null, fileNames: [] }
      }
      throw error
    }

    const fileNames = entries
      .map((entry) => entry.name)
      .filter((name) => !name.startsWith('.') && name.endsWith('.mjs'))
      .sort(compareLexical)

    if (fileNames.length === 0) {
      return { realDir: null, fileNames: [] }
    }

    const realDir = await realpath(dir)
    return { realDir, fileNames }
  }

  private async importContainedModule(
    kind: UserPluginKind,
    dir: string,
    realDir: string,
    fileName: string,
  ): Promise<
    | { readonly ok: true; readonly exported: unknown; readonly filePath: string }
    | { readonly ok: false; readonly filePath: string; readonly error: string }
  > {
    const filePath = join(dir, fileName)
    let realFile: string
    try {
      realFile = await realpath(filePath)
    } catch (error) {
      return {
        ok: false,
        filePath,
        error: `Failed to resolve ${kind} plugin "${fileName}": ${error instanceof Error ? error.message : String(error)}`,
      }
    }

    if (!isPathInsideDir(realDir, realFile)) {
      return {
        ok: false,
        filePath,
        error: `Rejected ${kind} plugin "${fileName}": resolved path escapes "${dir}".`,
      }
    }

    let fileStats
    try {
      fileStats = await stat(realFile)
    } catch (error) {
      return {
        ok: false,
        filePath,
        error: `Failed to stat ${kind} plugin "${fileName}": ${error instanceof Error ? error.message : String(error)}`,
      }
    }

    if (!fileStats.isFile()) {
      return {
        ok: false,
        filePath,
        error: `Rejected ${kind} plugin "${fileName}": target is not a regular file.`,
      }
    }

    let contentHash: string
    try {
      const content = await readFile(realFile)
      contentHash = createHash('sha256').update(content).digest('hex').slice(0, 16)
    } catch (error) {
      return {
        ok: false,
        filePath,
        error: `Failed to read ${kind} plugin "${fileName}": ${error instanceof Error ? error.message : String(error)}`,
      }
    }

    // Key the ESM cache query by content SHA-256 so unchanged files reuse their existing module
    // record across reloads while edited files deterministically bust the cache (even within 1ms).
    // Note: relative sub-imports inside a plugin are not cache-busted by Node ESM.
    const importUrl = `${pathToFileURL(realFile).href}?h=${contentHash}`
    const timeoutMs = this.importTimeoutMs
    let timer: ReturnType<typeof setTimeout> | undefined
    const importPromise = import(importUrl) as Promise<Record<string, unknown>>
    // Attach a noop rejection handler so a late rejection after timeout never surfaces as unhandled.
    void importPromise.catch(() => {})
    try {
      const mod = await Promise.race([
        importPromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Importing ${kind} plugin "${fileName}" timed out after ${timeoutMs}ms.`))
          }, timeoutMs)
        }),
      ])
      const exported = mod.default !== undefined ? mod.default : mod.plugin
      return { ok: true, exported, filePath }
    } catch (error) {
      return {
        ok: false,
        filePath,
        error: error instanceof Error ? error.message : String(error),
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  async reloadUserPlugins(
    options: { readonly startEnabledPushSensors?: boolean } = {},
  ): Promise<UserPluginsReloadResult> {
    const startEnabledPushSensors = options.startEnabledPushSensors ?? true
    return this.withReloadLock('reload', async () => {
      const reloadedAt = this.now().toISOString()
      const knownSecrets = await this.collectKnownSecrets()
      const nextDiagnostics: UserPluginDiagnostic[] = []

      const recordDiagnostic = (
        kind: UserPluginKind,
        fileName: string,
        filePath: string,
        pluginId: string | null,
        rawError: string,
      ) => {
        const scrubbed = scrubSecretsFromText(rawError.trim() || 'Unknown plugin load error.', knownSecrets)
        nextDiagnostics.push({
          kind,
          fileName,
          filePath,
          pluginId,
          error: scrubbed,
          detectedAt: reloadedAt,
        })
      }

      // 1. Scan & validate user Connectors (<agentHome>/connectors/*.mjs)
      const nextConnectors = new Map<SourceId, ConnectorPlugin>()
      const connectorFileById = new Map<SourceId, string>()
      try {
        const { realDir, fileNames } = await this.listCandidateFiles(this.connectorsDir)
        if (realDir) {
          for (const fileName of fileNames) {
            const loaded = await this.importContainedModule('connector', this.connectorsDir, realDir, fileName)
            if (!loaded.ok) {
              recordDiagnostic('connector', fileName, loaded.filePath, null, loaded.error)
              continue
            }
            const pluginIdHint = extractPluginIdHint(loaded.exported)
            const validated = validateConnectorPluginExport(loaded.exported)
            if (!validated.ok) {
              recordDiagnostic('connector', fileName, loaded.filePath, pluginIdHint, validated.error)
              continue
            }
            const plugin = validated.plugin
            const existing = this.connectorRegistry.getPlugin(plugin.id)
            if (existing && (existing.builtIn === true || !this.loadedConnectorIds.has(plugin.id))) {
              recordDiagnostic(
                'connector',
                fileName,
                loaded.filePath,
                plugin.id,
                `Connector plugin id "${plugin.id}" collides with an existing built-in or managed connector.`,
              )
              continue
            }
            const firstFile = connectorFileById.get(plugin.id)
            if (firstFile) {
              recordDiagnostic(
                'connector',
                fileName,
                loaded.filePath,
                plugin.id,
                `Duplicate connector plugin id "${plugin.id}" (already defined by "${firstFile}").`,
              )
              continue
            }
            connectorFileById.set(plugin.id, fileName)
            nextConnectors.set(plugin.id, plugin)
          }
        }
      } catch (error) {
        recordDiagnostic(
          'connector',
          'connectors',
          this.connectorsDir,
          null,
          `Failed to scan connectors directory: ${error instanceof Error ? error.message : String(error)}`,
        )
      }

      // 2. Scan & validate user Sensors (<agentHome>/sensors/*.mjs)
      const nextSensors = new Map<SourceId, SensorPlugin>()
      const sensorFileById = new Map<SourceId, string>()
      try {
        const { realDir, fileNames } = await this.listCandidateFiles(this.sensorsDir)
        if (realDir) {
          for (const fileName of fileNames) {
            const loaded = await this.importContainedModule('sensor', this.sensorsDir, realDir, fileName)
            if (!loaded.ok) {
              recordDiagnostic('sensor', fileName, loaded.filePath, null, loaded.error)
              continue
            }
            const pluginIdHint = extractPluginIdHint(loaded.exported)
            const validated = validateSensorPluginExport(loaded.exported)
            if (!validated.ok) {
              recordDiagnostic('sensor', fileName, loaded.filePath, pluginIdHint, validated.error)
              continue
            }
            const plugin = validated.plugin
            const existing = this.sensorRuntime.getPlugin(plugin.id)
            if (existing && (existing.builtIn === true || !this.loadedSensorIds.has(plugin.id))) {
              recordDiagnostic(
                'sensor',
                fileName,
                loaded.filePath,
                plugin.id,
                `Sensor plugin id "${plugin.id}" collides with an existing built-in or managed sensor.`,
              )
              continue
            }
            const firstFile = sensorFileById.get(plugin.id)
            if (firstFile) {
              recordDiagnostic(
                'sensor',
                fileName,
                loaded.filePath,
                plugin.id,
                `Duplicate sensor plugin id "${plugin.id}" (already defined by "${firstFile}").`,
              )
              continue
            }
            sensorFileById.set(plugin.id, fileName)
            nextSensors.set(plugin.id, plugin)
          }
        }
      } catch (error) {
        recordDiagnostic(
          'sensor',
          'sensors',
          this.sensorsDir,
          null,
          `Failed to scan sensors directory: ${error instanceof Error ? error.message : String(error)}`,
        )
      }

      // 3. Diff & tear down removed/failed/changed user sensors (stop push listeners cleanly first)
      for (const prevId of [...this.loadedSensorIds]) {
        if (!nextSensors.has(prevId)) {
          await this.sensorRuntime.unregisterSensor(prevId).catch(() => {})
          this.loadedSensorIds.delete(prevId)
          this.loadedSensorModes.delete(prevId)
        } else if (this.loadedSensorModes.get(prevId) === 'push') {
          // Always stop the previous push listener before swapping in the newly reloaded module.
          await this.sensorRuntime.stopPushSensor(prevId).catch(() => {})
        }
      }

      // 4. Diff & tear down removed/failed user connectors
      for (const prevId of [...this.loadedConnectorIds]) {
        if (!nextConnectors.has(prevId)) {
          try {
            this.connectorRegistry.unregisterPlugin(prevId)
          } catch {
            // Never allow unregister errors to abort reload.
          }
          this.loadedConnectorIds.delete(prevId)
        }
      }

      // 5. Register newly loaded / updated user connectors
      for (const [id, plugin] of nextConnectors) {
        this.connectorRegistry.register(plugin)
        this.loadedConnectorIds.add(id)
      }

      // 6. Register newly loaded / updated user sensors
      for (const [id, plugin] of nextSensors) {
        this.sensorRuntime.register(plugin)
        this.loadedSensorIds.add(id)
        this.loadedSensorModes.set(id, plugin.mode)
      }

      // 7. Start any newly registered / updated enabled user push sensors cleanly
      if (startEnabledPushSensors) {
        for (const [id, plugin] of nextSensors) {
          if (plugin.mode !== 'push') continue
          const cfg = await this.sensorRuntime.getRawConfig(id).catch(() => null)
          if (cfg?.enabled) {
            await this.sensorRuntime.startPushSensor(id).catch(() => {})
          }
        }
      }

      this.diagnostics = nextDiagnostics
      this.lastReloadedAt = reloadedAt

      const loadedConnectorIds = [...this.loadedConnectorIds].sort(compareLexical)
      const loadedSensorIds = [...this.loadedSensorIds].sort(compareLexical)

      return {
        connectorsDir: this.connectorsDir,
        sensorsDir: this.sensorsDir,
        connectorsLoaded: loadedConnectorIds.length,
        sensorsLoaded: loadedSensorIds.length,
        loadedConnectorIds,
        loadedSensorIds,
        diagnostics: [...nextDiagnostics],
        reloadedAt,
      }
    })
  }
}
