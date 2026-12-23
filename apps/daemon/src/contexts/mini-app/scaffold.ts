import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Script } from 'node:vm'
import { MiniAppManifest, type JsonValue } from '@damiao/contracts'
import { Effect, Layer, ManagedRuntime, Schema } from 'effect'
import { DaemonConfig } from '../../platform/config.js'
import { EventPubSub } from '../../platform/event-pubsub.js'
import { PluginHost } from '../../platform/plugin-host.js'
import { SqliteStore } from '../../platform/sqlite-store.js'
import { ConversationSqlite } from '../conversation/infra.js'
import { isReadOnlyCapability, matchEndpoint, MiniAppError, MiniAppHost, type MiniAppInvokeInput } from './domain.js'
import { makeMiniAppLayer } from './infra.js'

export interface MiniAppBundle {
  readonly version: string
  readonly files: Readonly<Record<string, string>>
}

export interface MiniAppBundleChecks {
  readonly requests: readonly Pick<MiniAppInvokeInput, 'method' | 'path' | 'body' | 'query'>[]
  readonly hostReads?: Readonly<Record<string, (input: unknown) => JsonValue>>
}

export function buildMiniAppBundle(input: {
  readonly version: string
  readonly manifest: Omit<MiniAppManifest, 'version' | 'uiEntry' | 'serverEntry'>
  readonly ui: string
  readonly server: string
}): MiniAppBundle {
  const manifest: MiniAppManifest = {
    ...input.manifest,
    version: input.version,
    uiEntry: 'ui/index.html',
    serverEntry: 'server/index.mjs',
  }
  return {
    version: input.version,
    files: {
      'manifest.json': JSON.stringify(manifest, null, 2),
      [manifest.uiEntry]: input.ui,
      [manifest.serverEntry]: input.server,
    },
  }
}

const decodeManifest = Schema.decodeUnknownSync(Schema.fromJsonString(MiniAppManifest))
const emoji = /[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0F\u20E3]/u
const scriptWithSource = /<script\b[^>]*\s+src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi

function invalid(message: string): never {
  throw new MiniAppError({ code: 'invalid_manifest', message })
}

function checkUi(html: string) {
  const decodedEntities = html.replace(/&#(x[0-9a-f]+|[0-9]+);?/gi, (_, entity: string) => {
    const point = /^x/i.test(entity) ? Number.parseInt(entity.slice(1), 16) : Number(entity)
    return point <= 0x10FFFF ? String.fromCodePoint(point) : ''
  })
  if (emoji.test(decodedEntities)) invalid('Mini-App UI must use zero emoji')
  if ([...html.matchAll(scriptWithSource)].length) invalid('Mini-App UI scripts must be inlined by the host')
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)].map((match) => match[1]!)
  const code = scripts.join('\n')
  for (const method of ['request', 'onUpdate']) {
    if (!new RegExp(`\\bwindow\\.damiao\\s*\\.\\s*${method}\\s*\\(`).test(code)) {
      invalid(`Mini-App UI must call window.damiao.${method}`)
    }
  }
  for (const source of scripts) new Script(source)
}

export function validateMiniAppBundle(bundle: MiniAppBundle, checks: MiniAppBundleChecks) {
  return Effect.tryPromise({
    async try() {
      const { 'manifest.json': manifestJson, ...files } = bundle.files
      const manifest = decodeManifest(manifestJson)
      if (manifest.version !== undefined && manifest.version !== bundle.version) {
        invalid('Manifest version must match the bundle version')
      }
      const matched = checks.requests.map((request) => {
        const match = matchEndpoint(manifest.endpoints, request.method, request.path)
        return match?.endpoint
      })
      if (manifest.endpoints.length === 0 || matched.includes(undefined)
        || manifest.endpoints.some((endpoint) => !matched.includes(endpoint))) {
        invalid('Provide a smoke request for every declared endpoint')
      }

      const root = await mkdtemp(join(tmpdir(), 'damiao-mini-app-check-'))
      const storage = SqliteStore.withConfigLock.pipe(Layer.provideMerge(Layer.merge(
        Layer.succeed(DaemonConfig, { directory: root, token: '' }),
        EventPubSub.layer,
      )))
      const core = Layer.merge(ConversationSqlite, PluginHost.layer).pipe(Layer.provideMerge(storage))
      const runtime = ManagedRuntime.make(makeMiniAppLayer().pipe(Layer.provideMerge(core)))
      const input = { appId: manifest.id, version: bundle.version, manifest, files }
      try {
        await runtime.runPromise(Effect.gen(function* () {
          const plugins = yield* PluginHost
          for (const [capability, handler] of Object.entries(checks.hostReads ?? {})) {
            if (!isReadOnlyCapability(capability) || !manifest.permissions.includes(capability)) {
              invalid(`Invalid smoke fixture capability: ${capability}`)
            }
            yield* plugins.register(capability, handler)
          }
          const host = yield* MiniAppHost
          yield* host.installVersion({ ...input, allowReservedBuiltin: true })
          const ui = yield* host.previewVersion(input.appId, input.version)
          const source = files[manifest.uiEntry] ?? files[manifest.uiEntry.replace(/^\.\//, '')] ?? ''
          for (const match of source.matchAll(scriptWithSource)) {
            const location = match[1] ?? match[2] ?? match[3] ?? ''
            if (!/^(?:\.\/)?[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)*$/i.test(location)) {
              invalid('Mini-App UI cannot load external scripts')
            }
          }
          checkUi(ui.html)
          yield* host.enableVersion(input.appId, input.version)
          for (const [index, request] of checks.requests.entries()) {
            const result = yield* host.invokeHttp({ ...request, appId: input.appId, source: 'http' })
            const passed = matched[index]?.writeExternal
              ? result.kind === 'pending_decision'
              : result.kind === 'response' && result.status >= 200 && result.status < 300
            if (!passed) invalid(`Smoke check failed: ${request.method} ${request.path}`)
          }
        }))
        return input
      } finally {
        try {
          await runtime.dispose()
        } finally {
          await rm(root, { recursive: true, force: true })
        }
      }
    },
    catch: (error) => error instanceof MiniAppError ? error : new MiniAppError({
      code: 'invalid_manifest',
      message: error instanceof Error ? error.message : String(error),
    }),
  })
}

export function installValidatedMiniAppBundle(host: MiniAppHost['Service'], bundle: MiniAppBundle, checks: MiniAppBundleChecks) {
  return validateMiniAppBundle(bundle, checks).pipe(
    Effect.flatMap((input) => host.installVersion({ ...input, proposeEnable: true })),
  )
}
