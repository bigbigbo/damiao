import { lstatSync, readlinkSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent'
import { herdrSettingsPath } from '../../platform/herdr-settings.js'
import { destructiveTargets, resolveToolPath } from '../assets/guard.js'
import { catastrophicBashReason, herdrLifecycleBashReason, validateReadOnlyRecheckCommand } from './command-guards.js'
import type { BackgroundReadOnlyGuard, BrainTool } from './domain.js'
import { focusFilePath } from './focus-store.js'

export function createCatastrophicBashGuardExtension(): ExtensionFactory {
  return (api) => {
    api.on('tool_call', async (event) => {
      if (event.toolName !== 'bash') return undefined
      const command = (event.input as { command?: unknown })?.command
      const reason = typeof command === 'string' ? catastrophicBashReason(command) : undefined
      return reason ? { block: true, reason: `${reason}. Ask the user explicitly first.` } : undefined
    })
  }
}

function resolveGuardedPath(raw: string, cwd: string): string | null {
  let current = resolveToolPath(raw, cwd)
  for (let depth = 0; current && depth < 8; depth++) {
    try {
      if (!lstatSync(current).isSymbolicLink()) return current
      const target = readlinkSync(current)
      current = resolveToolPath(isAbsolute(target) ? target : resolve(dirname(current), target), cwd)
    } catch {
      return current
    }
  }
  return current
}

export function createHerdrLifecycleGuardExtension(stateDir: string, cwd: string): ExtensionFactory {
  const reasonForWrite = 'Herdr 设置仅允许用户修改，禁止助手直接写入或修改。'
  const protectedPaths = [herdrSettingsPath(stateDir)]
  return (api) => {
    api.on('tool_call', async (event) => {
      if (event.toolName !== 'write' && event.toolName !== 'edit' && event.toolName !== 'bash') return undefined
      const targets = new Set(protectedPaths.map((path) => resolveGuardedPath(path, cwd)).filter(Boolean))
      const input = (event.input ?? {}) as { path?: unknown; command?: unknown }
      if (event.toolName === 'write' || event.toolName === 'edit') {
        const candidate = typeof input.path === 'string' ? resolveGuardedPath(input.path, cwd) : null
        return targets.has(candidate) ? { block: true, reason: reasonForWrite } : undefined
      }
      const command = typeof input.command === 'string' ? input.command : ''
      const reason = herdrLifecycleBashReason(command)
      if (reason) return { block: true, reason }
      if (destructiveTargets(command, cwd).some((target) => targets.has(resolveGuardedPath(target, cwd)))) {
        return { block: true, reason: reasonForWrite }
      }
      return undefined
    })
  }
}

/** FOCUS.md is a read-only projection of SQLite state. */
export function createFocusProjectionGuardExtension(stateDir: string, cwd: string): ExtensionFactory {
  const reason = 'memory/FOCUS.md 是只读投影。用 todo 更新待办，用 focus 更新正在办，长期目标写 memory/GOALS.md。'
  return (api) => {
    api.on('tool_call', async (event) => {
      if (event.toolName !== 'write' && event.toolName !== 'edit' && event.toolName !== 'bash') return undefined
      const focus = resolveToolPath(focusFilePath(stateDir), cwd)
      const input = (event.input ?? {}) as { path?: unknown; command?: unknown }
      const targets = event.toolName === 'bash'
        ? destructiveTargets(typeof input.command === 'string' ? input.command : '', cwd)
        : [typeof input.path === 'string' ? resolveToolPath(input.path, cwd) : null]
      return focus && targets.includes(focus) ? { block: true, reason } : undefined
    })
  }
}

type Payload = Record<string, unknown>
interface CapModel { readonly api: string; readonly compat?: unknown }
type CapField = readonly [record: Payload, key: string]

const isPayload = (value: unknown): value is Payload => typeof value === 'object' && value !== null && !Array.isArray(value)
const nested = (payload: Payload, key: string): Payload => {
  if (!isPayload(payload[key])) payload[key] = {}
  return payload[key] as Payload
}
const compatOf = (model: CapModel) => (isPayload(model.compat) ? model.compat : {})
/** A Responses provider that does not accept `max_output_tokens` cannot be capped; Pi then omits the field. */
const responsesCap = (payload: Payload, model: CapModel): CapField | null =>
  typeof payload.max_output_tokens === 'number' || compatOf(model).supportsMaxOutputTokens !== false ? [payload, 'max_output_tokens'] : null

/**
 * Where each provider family takes a reply cap that the provider itself enforces, per the Pi 1.6 serializers. A family
 * missing here (a proxy such as `pi-messages`, or an API Pi does not know) cannot be capped before dispatch.
 */
const OUTPUT_CAP_FIELDS: Readonly<Record<string, (payload: Payload, model: CapModel) => CapField | null>> = {
  'anthropic-messages': (payload) => [payload, 'max_tokens'],
  'openai-completions': (payload, model) => [payload, typeof payload.max_tokens === 'number' ? 'max_tokens'
    : typeof payload.max_completion_tokens === 'number' ? 'max_completion_tokens'
      : compatOf(model).maxTokensField === 'max_tokens' ? 'max_tokens' : 'max_completion_tokens'],
  'openai-responses': responsesCap,
  'azure-openai-responses': responsesCap,
  'openai-codex-responses': responsesCap,
  'google-generative-ai': (payload) => [nested(payload, 'config'), 'maxOutputTokens'],
  'google-vertex': (payload) => [nested(payload, 'config'), 'maxOutputTokens'],
  'bedrock-converse-stream': (payload) => [nested(payload, 'inferenceConfig'), 'maxTokens'],
  'mistral-conversations': (payload) => [payload, 'maxTokens'],
}

/** Whether a request to this model can carry a reply cap the provider enforces; checked before anything is sent. */
export function outputCapEnforceable(model: CapModel | undefined): boolean {
  const field = model ? OUTPUT_CAP_FIELDS[model.api] : undefined
  return field !== undefined && field({}, model!) !== null
}

/**
 * Sets the provider's reply cap on every request: lowered when the payload carries a larger one, added when it carries
 * none. A request it cannot cap (a model outside the allowlist) is aborted before it is sent.
 */
export function createOutputCapExtension(maxTokens: number): ExtensionFactory {
  return (api) => {
    api.on('before_provider_request', (event, ctx) => {
      const payload = event.payload
      const field = isPayload(payload) && ctx.model ? OUTPUT_CAP_FIELDS[ctx.model.api]?.(payload, ctx.model) ?? null : null
      if (!field) {
        ctx.abort()
        return undefined
      }
      const [record, key] = field
      const current = record[key]
      record[key] = typeof current === 'number' && current > 0 ? Math.min(current, maxTokens) : maxTokens
      return payload
    })
  }
}

const nativeReadTools = new Set(['read', 'grep', 'find', 'ls'])
const escalationReason = '续跑只允许核实。需要写入、发送或用户决定时，请调用 loop_continuation_settle 交卷为 escalate。'

export function createBackgroundReadOnlyExtension(guard: BackgroundReadOnlyGuard, cwd: string, mountedTools: readonly BrainTool[]): ExtensionFactory {
  const allowedResolved = new Set(guard.allowedWritePaths.map((p) => resolve(cwd, p)))
  const mountedNames = new Set(mountedTools.map(({ name }) => name))
  const allowFullTools = !guard.unattended && guard.allowFullTools
  const blockedReason = guard.unattended ? escalationReason : '此后台回合仅允许只读检查。'
  return (api) => {
    api.on('tool_call', async (event) => {
      if (nativeReadTools.has(event.toolName)) {
        guard.onReadOnlyInspection?.()
        return undefined
      }
      if (event.toolName === 'edit' || event.toolName === 'write') {
        if (allowFullTools) return undefined
        const rawPath = (event.input as { path?: unknown })?.path
        const resolved = typeof rawPath === 'string' ? resolve(cwd, rawPath) : ''
        return allowedResolved.has(resolved) ? undefined : { block: true, reason: blockedReason }
      }
      if (event.toolName === 'bash') {
        const rawCmd = (event.input as { command?: unknown })?.command
        const cmd = typeof rawCmd === 'string' ? rawCmd : ''
        try {
          validateReadOnlyRecheckCommand(cmd)
          guard.onReadOnlyInspection?.()
        } catch (error) {
          if (!allowFullTools) {
            return { block: true, reason: `${blockedReason} ${error instanceof Error ? error.message : String(error)}` }
          }
        }
        return undefined
      }
      return guard.unattended && event.toolName !== 'tool_search' && !mountedNames.has(event.toolName)
        ? { block: true, reason: escalationReason }
        : undefined
    })
  }
}
