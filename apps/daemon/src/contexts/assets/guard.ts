import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent'
import { isInside, realPathOfNearestAncestor } from './paths.js'

export interface AssetGuardSnapshot {
  /**
   * Read live on every tool call: a file promoted during this same turn is protected for the rest
   * of it, whether the agent promoted it or the user clicked it in the Library.
   */
  readonly protectedPaths: () => readonly string[]
}

/** Commands that destroy or replace the file they are pointed at. */
const DESTRUCTIVE = new Set(['rm', 'unlink', 'shred', 'truncate', 'mv', 'cp', 'tee'])
/** Wrappers that run the real command that follows them. */
const WRAPPERS = new Set(['sudo', 'xargs', 'env', 'command', 'time', 'nohup'])
const COMMAND_SEPARATOR = /^(?:[;&|]{1,2}|\n)$/
const REDIRECTION = /^(?:[12]?>{1,2}|>\||&>{1,2})$/

/** Replicates how Pi resolves a tool path argument: `@` prefixes, `file://` URLs, `~` and the session cwd. */
export function resolveToolPath(raw: string, cwd: string): string | null {
  let value = raw.replace(/[\u00a0\u2000-\u200b\u3000]/g, ' ').trim()
  if (!value) return null
  if (value.startsWith('@')) value = value.slice(1)
  if (value.startsWith('file://')) {
    try { value = decodeURIComponent(new URL(value).pathname) } catch { return null }
  }
  if (value === '~') value = homedir()
  else if (value.startsWith('~/')) value = `${homedir()}${value.slice(1)}`
  if (!value) return null
  return realPathOfNearestAncestor(isAbsolute(value) ? value : resolve(cwd, value))
}

interface ShellToken {
  readonly text: string
  /** Separators, redirection operators and quoted words are told apart so `>` is never read as a path. */
  readonly quoted: boolean
}

/**
 * Splits a command line the way a shell would: single quotes are literal, double quotes keep
 * backslash escapes, and unquoted whitespace separates words. Operators come back as their own
 * tokens so `rm 'my file.md'` stays one path and `> out.md` is recognised as a redirection.
 */
export function tokenizeCommand(command: string): readonly ShellToken[] {
  const tokens: ShellToken[] = []
  let text = ''
  let quoted = false
  let started = false
  const flush = () => {
    if (started) tokens.push({ text, quoted })
    text = ''
    quoted = false
    started = false
  }
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!
    if (char === "'" || char === '"') {
      const close = command.indexOf(char, index + 1)
      const body = close === -1 ? command.slice(index + 1) : command.slice(index + 1, close)
      text += char === '"' ? body.replace(/\\(["\\$`])/g, '$1') : body
      quoted = true
      started = true
      index = close === -1 ? command.length : close
      continue
    }
    if (char === '\\' && index + 1 < command.length) {
      text += command[index + 1]
      started = true
      index += 1
      continue
    }
    if (char === '\n' || char === ';' || char === '&' || char === '|' || char === '>' || char === '<') {
      flush()
      let operator = char
      while (index + 1 < command.length && /[;&|><]/.test(command[index + 1]!)) {
        operator += command[index + 1]
        index += 1
      }
      // A redirection may carry its file descriptor on the previous word, as in `2>out`.
      const previous = tokens.at(-1)
      if (previous && !previous.quoted && /^[12]$/.test(previous.text) && operator.startsWith('>')) {
        tokens[tokens.length - 1] = { text: `${previous.text}${operator}`, quoted: false }
      } else {
        tokens.push({ text: operator, quoted: false })
      }
      continue
    }
    if (/\s/.test(char)) { flush(); continue }
    text += char
    started = true
  }
  flush()
  return tokens
}

/**
 * Paths a command would delete, move over, overwrite or truncate. Flags, operands and anything
 * carrying shell expansion are skipped; expansions are left to the catastrophic bash guard.
 */
export function destructiveTargets(command: string, cwd: string): readonly string[] {
  const targets: string[] = []
  const add = (token: ShellToken | undefined) => {
    if (!token || (!token.quoted && (token.text.startsWith('-') || /[$`*?]/.test(token.text)))) return
    const resolved = resolveToolPath(token.text, cwd)
    if (resolved) targets.push(resolved)
  }
  const tokens = tokenizeCommand(command)
  let verb: string | null = null
  let operands: ShellToken[] = []
  const settle = () => {
    if (verb === 'cp' || verb === 'mv') {
      // `cp` only writes its destination; `mv` also removes its sources.
      if (verb === 'mv') operands.slice(0, -1).forEach(add)
      add(operands.at(-1))
    } else if (verb === 'find') {
      if (operands.some((token) => token.text === '-delete')) add(operands[0])
    } else if (verb) {
      operands.forEach(add)
    }
    verb = null
    operands = []
  }
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (!token.quoted && COMMAND_SEPARATOR.test(token.text)) { settle(); continue }
    if (!token.quoted && REDIRECTION.test(token.text)) {
      add(tokens[index + 1])
      index += 1
      continue
    }
    if (verb === null) {
      const name = token.text.split('/').at(-1) ?? ''
      if (WRAPPERS.has(name) || name.startsWith('-')) continue
      verb = DESTRUCTIVE.has(name) || name === 'find' ? name : ''
      continue
    }
    if (verb) operands.push(token)
  }
  settle()
  return targets
}

/** True when the path is inside something the user keeps, or is an ancestor that would take it along. */
function hitsProtected(guarded: readonly string[], path: string): boolean {
  return guarded.some((keep) => isInside(keep, path) || isInside(path, keep))
}

/**
 * Blocks only two things: overwriting and deleting items the user keeps (`library/` and promoted
 * artifacts). Code repositories, worktrees and the system temp directory are never inspected.
 */
export function assetGuardReason(
  snapshot: AssetGuardSnapshot,
  cwd: string,
  toolName: string,
  input: unknown,
): string | undefined {
  if (toolName !== 'write' && toolName !== 'edit' && toolName !== 'bash') return undefined
  const guarded = snapshot.protectedPaths()
  if (guarded.length === 0) return undefined
  const args = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>
  if (toolName === 'bash') {
    const command = typeof args.command === 'string' ? args.command : ''
    return destructiveTargets(command, cwd).some((path) => hitsProtected(guarded, path))
      ? '资料库里的文件只能由用户删除、改名或覆盖。'
      : undefined
  }
  const path = typeof args.path === 'string' ? resolveToolPath(args.path, cwd) : null
  return path && hitsProtected(guarded, path)
    ? '该文件已收进资料库，由用户保管。需要修订请调用 asset_path 新建一份产出，不要覆盖原件。'
    : undefined
}

export function createAssetGuardExtension(snapshot: AssetGuardSnapshot, cwd: string): ExtensionFactory {
  return (api) => {
    api.on('tool_call', async (event) => {
      const reason = assetGuardReason(snapshot, cwd, event.toolName, event.input)
      return reason ? { block: true, reason } : undefined
    })
  }
}
