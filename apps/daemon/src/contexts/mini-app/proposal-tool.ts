import { JsonValue, MiniAppEndpoint, MiniAppEndpointMethod, MiniAppId, NonBlank } from '@damiao/contracts'
import { Effect, Schema } from 'effect'
import type { BrainMiniAppGate, BrainTool } from '../brain/domain.js'
import { MINI_APP_ID_PATTERN, MINI_APP_VERSION_PATTERN, MiniAppError, appEnableDetails, type MiniAppHost } from './domain.js'

const ProposeMiniApp = Schema.Struct({
  appId: MiniAppId.check(Schema.isPattern(MINI_APP_ID_PATTERN)),
  version: NonBlank.check(Schema.isPattern(MINI_APP_VERSION_PATTERN)),
  name: NonBlank,
  description: Schema.optionalKey(Schema.String),
  permissions: Schema.Array(NonBlank),
  endpoints: Schema.Array(MiniAppEndpoint),
  uiHtml: NonBlank,
  serverMjs: NonBlank,
  content: NonBlank,
  smokeRequests: Schema.optionalKey(Schema.Array(Schema.Struct({
    method: MiniAppEndpointMethod,
    path: NonBlank,
    query: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    body: Schema.optionalKey(JsonValue),
  }))),
})

export function proposeMiniAppTool(host: MiniAppHost['Service'], gate: BrainMiniAppGate): BrainTool {
  const toolName = 'propose_mini_app'
  return {
    name: toolName,
    description: 'Build a global Mini-App and end the turn with an enable approval card. '
      + 'Use a new version, inline scripts calling window.damiao.request(method, path, body, query) or '
      + 'window.damiao.request({ method, path, body, query }) and window.damiao.onUpdate(fn) '
      + '(do NOT use window.prompt/confirm/alert; use inline inputs instead), and a server module exporting '
      + 'handle(req, ctx) using await ctx.readState() / await ctx.writeState(data) or ctx.files.readJson(name) / ctx.files.writeJson(name, data). '
      + 'ctx.dataDir is read-only to the worker. '
      + 'Supply smokeRequests with sample paths, query and body when an endpoint requires input.',
    parameters: ProposeMiniApp,
    async execute(rawInput, signal) {
      signal?.throwIfAborted()
      const { appId, version, name, description, permissions, endpoints, uiHtml, serverMjs, content, smokeRequests } =
        Schema.decodeUnknownSync(ProposeMiniApp)(rawInput)
      if (appId === 'github-inbox') {
        throw new MiniAppError({
          code: 'permission_denied',
          message: 'Built-in Mini-App "github-inbox" is reserved and cannot be proposed via propose_mini_app',
        })
      }
      const { buildMiniAppBundle, validateMiniAppBundle } = await import('./scaffold.js')
      const bundle = buildMiniAppBundle({
        version,
        manifest: { id: appId, name, description, permissions, endpoints },
        ui: uiHtml,
        server: serverMjs,
      })
      const requests = smokeRequests ?? endpoints.map(({ method, path }) => ({
        method, path: path.replace(/(^|\/):[^/]+/g, '$1smoke-test'),
      }))
      const validated = await Effect.runPromise(validateMiniAppBundle(bundle, { requests }))
      signal?.throwIfAborted()
      const installed = await Effect.runPromise(host.installVersion({
        ...validated, proposeEnable: false, requireNewVersion: true,
      }))
      signal?.throwIfAborted()
      return gate.proposeDecision({ kind: 'app_enable', toolName, content, details: appEnableDetails(installed) })
    },
  }
}
