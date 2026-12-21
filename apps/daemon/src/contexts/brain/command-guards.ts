import { ValidationError } from '@damiao/contracts'

type ShellToken = { readonly kind: 'word' | 'operator'; readonly text: string }
type ShellMode = 'script' | 'substitution' | 'env-argv'
interface ShellSegments {
  readonly segments: ShellToken[][]
  readonly substitutions: readonly ShellSegments[]
  readonly quote?: '"' | "'"
  readonly end: number
}

class ShellInspectionError extends Error {}
const incompleteSubstitution = '无法安全解析 Shell 命令替换'
const maxShellDepth = 32

function splitPipelineSegments(command: string, mode: ShellMode = 'script', start = 0, depth = 0): ShellSegments {
  if (depth >= maxShellDepth) throw new ShellInspectionError(incompleteSubstitution)
  const segments: ShellToken[][] = [[]]
  const substitutions: ShellSegments[] = []
  let word: string | undefined
  let wordQuoted = false
  let quote: '"' | "'" | undefined
  let parens = 0
  const emit = (kind: ShellToken['kind'], text: string) => segments.at(-1)!.push({ kind, text })
  const flushWord = () => {
    // A case pattern's `)` is not a substitution terminator; don't guess where its body ends.
    if (mode === 'substitution' && word === 'case' && !wordQuoted) {
      const previous = segments.at(-1)!.at(-1)
      if (!previous || previous.kind === 'operator' || shellPrefixes.has(previous.text)) {
        throw new ShellInspectionError(incompleteSubstitution)
      }
    }
    if (word !== undefined) emit('word', word)
    word = undefined
    wordQuoted = false
  }
  for (let i = start; i < command.length; i++) {
    const ch = command[i]!
    const next = command[i + 1]
    if (ch === '\\' && quote !== "'" && next !== undefined && (!quote || /[$`"\\\n]/.test(next))) {
      if (next !== '\n') word = (word ?? '') + next
      i++
    } else if (mode !== 'env-argv' && quote !== "'" && ch === '$' && next === '(') {
      const nested = splitPipelineSegments(command, 'substitution', i + 2, depth + 1)
      substitutions.push(nested)
      word = (word ?? '') + '$?'
      i = nested.end
    } else if (mode !== 'env-argv' && quote !== "'" && ch === '`') {
      const backticks = readBacktickScript(command, i + 1, quote === '"')
      const nested = splitPipelineSegments(backticks.script, 'script', 0, depth + 1)
      if (nested.quote) throw new ShellInspectionError(incompleteSubstitution)
      substitutions.push(nested)
      word = (word ?? '') + '$?'
      i = backticks.end
    } else if (quote) {
      if (ch === quote) quote = undefined
      else word += ch
    } else if (ch === "'" || ch === '"') {
      quote = ch
      word ??= ''
      wordQuoted = true
    } else if (ch === '#' && word === undefined) {
      const newline = command.indexOf('\n', i)
      if (newline === -1) break
      i = newline - 1
    } else if (mode !== 'env-argv' && /[;&|()<>\n]/.test(ch)) {
      flushWord()
      const hereString = ch === '<' && next === '<' && command[i + 2] === '<'
      if (mode === 'substitution') {
        if (ch === ')' && parens === 0) return { segments, substitutions, end: i }
        if (ch === '(') parens++
        if (ch === ')') parens--
        if (ch === '<' && next === '<' && !hereString) throw new ShellInspectionError(incompleteSubstitution)
      }
      if (hereString) {
        emit('operator', '<<<')
        i += 2
      } else if (ch === '|' && next !== '|') {
        segments.push([])
        if (next === '&') i++
      } else {
        const operator = ch + (next ?? '')
        if (['||', '&&', '>>', '>|', '>&', '<>'].includes(operator)) {
          emit('operator', operator)
          i++
        } else emit('operator', ch)
      }
    } else if (ch === ' ' || ch === '\t' || ch === '\r' || (mode === 'env-argv' && ch === '\n')) {
      flushWord()
    } else word = (word ?? '') + ch
  }
  flushWord()
  if (mode === 'substitution') throw new ShellInspectionError(incompleteSubstitution)
  return { segments, substitutions, ...(quote ? { quote } : {}), end: command.length }
}

function readBacktickScript(command: string, start: number, inDoubleQuotes: boolean) {
  let script = ''
  for (let i = start; i < command.length; i++) {
    const ch = command[i]!
    if (ch === '`') return { script, end: i }
    const next = command[i + 1]
    if (ch === '\\' && next !== undefined && (/[$`\\\n]/.test(next) || (inDoubleQuotes && next === '"'))) {
      if (next !== '\n') script += next
      i++
    } else script += ch
  }
  throw new ShellInspectionError(incompleteSubstitution)
}

function* shellCommands(segments: readonly ShellToken[][]) {
  for (const segment of segments) {
    let words: string[] = []
    let outputs: string[] = []
    for (let i = 0; i < segment.length; i++) {
      const { kind, text } = segment[i]!
      if (kind === 'word') {
        words.push(text)
      } else if (/^[<>]/.test(text)) {
        const target = segment[i + 1]
        if (target?.kind === 'word') {
          if (text.startsWith('>') || text === '<>') outputs.push(target.text)
          i++
        }
      } else {
        yield { words, outputs }
        words = []
        outputs = []
      }
    }
    yield { words, outputs }
  }
}

const assignment = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/
const shellBinary = (word: string | undefined) => word?.split(/[\\/]/).at(-1)?.replace(/\.exe$/i, '')
const shellPrefixes = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '!', '{'])
const wrapperValueOptions = new Map<string, ReadonlySet<string>>([
  ['sudo', new Set(['-u', '-g', '-h', '-p', '-C', '-R', '-D', '-T', '-r', '-t', '--user', '--group',
    '--host', '--prompt', '--close-from', '--chroot', '--chdir', '--command-timeout', '--role', '--type'])],
  ['env', new Set(['-u', '-C', '-P', '--unset', '--chdir', '--argv0'])],
  ['nice', new Set(['-n', '--adjustment'])],
  ['timeout', new Set(['-k', '-s', '--kill-after', '--signal'])],
  ['xargs', new Set(['-a', '-d', '-E', '-I', '-L', '-n', '-P', '-s', '--arg-file', '--delimiter',
    '--max-lines', '--max-args', '--max-procs', '--max-chars', '--process-slot-var'])],
  ['exec', new Set(['-a'])],
  ['time', new Set(['-f', '-o', '--format', '--output'])],
  ['command', new Set()],
  ['builtin', new Set()],
  ['nohup', new Set()],
])

function splitEnvArgs(value: string | undefined): readonly string[] {
  // env has its own escapes and variable interpolation, not shell expansion.
  if (value === undefined || /\\|\$\{/.test(value)) throw new ShellInspectionError('无法安全解析 env 的拆分参数')
  const { segments, quote } = splitPipelineSegments(value, 'env-argv')
  if (quote) throw new ShellInspectionError('env 的拆分参数包含未闭合的引号')
  return segments[0]!.map(({ text }) => text)
}

function unwrapCommand(parts: readonly string[], onAssignment?: (name: string) => void, stopAtSudo = false): readonly string[] {
  let index = 0
  while (index < parts.length) {
    const word = parts[index]!
    const env = assignment.exec(word)
    if (env || shellPrefixes.has(word)) {
      if (env) onAssignment?.(env[1]!)
      index++
      continue
    }
    const binary = shellBinary(word)!
    const valueOptions = wrapperValueOptions.get(binary)
    if (!valueOptions || (stopAtSudo && binary === 'sudo')) break
    index++
    while (parts[index]?.startsWith('-') && parts[index] !== '-') {
      const option = parts[index++]!
      if (option === '--') break
      if (binary === 'command' && (option === '-v' || option === '-V')) return []
      if (binary === 'env') {
        const attached = /^(?:--split-string=|-[iv0]*S)(.*)$/s.exec(option)?.[1]
        if (option === '--split-string' || attached !== undefined) {
          const value = attached || (option === '--split-string=' ? '' : parts[index++])
          parts = [...parts.slice(0, index), ...splitEnvArgs(value), ...parts.slice(index)]
          continue
        }
      }
      const shortValueAt = option.startsWith('--') ? -1
        : [...option.slice(1)].findIndex((letter) => valueOptions.has(`-${letter}`))
      if (binary === 'env' && shortValueAt >= 0 && option[shortValueAt + 1] === 'P') onAssignment?.('PATH')
      if (valueOptions.has(option) || shortValueAt === option.length - 2) index++
    }
    if (binary === 'timeout') index++ // The duration precedes the wrapped command.
  }
  return parts.slice(index)
}

const shellOptionsWithValue = new Set(['--rcfile', '--init-file', '--emulate'])

function nestedShellScript(binary: string | undefined, args: readonly string[]): string | undefined {
  if (binary === 'eval') return (args[0] === '--' ? args.slice(1) : args).join(' ')
  if (!binary || !['sh', 'bash', 'zsh', 'dash', 'ksh'].includes(binary)) return undefined
  let commandMode = false
  let index = 0
  for (; index < args.length; index++) {
    const arg = args[index]!
    if (arg === '--' || arg === '-') { index++; break }
    if (arg.startsWith('--')) {
      if (shellOptionsWithValue.has(arg)) index++
      continue
    }
    if (!/^[-+][A-Za-z]+$/.test(arg)) break
    for (let i = 1; i < arg.length; i++) {
      if (arg[i] === 'c' && arg[0] === '-') commandMode = true
      if (arg[i] === 'o' || arg[i] === 'O') {
        if (i === arg.length - 1) index++
        break
      }
    }
  }
  return commandMode ? args[index] : undefined
}

type CheckShellCommand = (binary: string | undefined, args: readonly string[], outputs: readonly string[]) => string | undefined
const controlCharacters = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u
const controlReason = '复查命令必须是单行命令，不允许包含换行或控制字符'
const sensitiveEnv = new Set(['LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'NODE_OPTIONS', 'PATH', 'BASH_ENV'])
const declarationBuiltins = new Set(['export', 'declare', 'typeset', 'local', 'readonly'])

function checkSensitiveEnv(name: string) {
  const normalized = name.toUpperCase()
  if (sensitiveEnv.has(normalized)) throw new ShellInspectionError(`复查命令禁止覆盖敏感环境变量 ${normalized}`)
}

function inspectShell(command: string, check: CheckShellCommand, { recheck = false, stopAtSudo = false } = {}): string | undefined {
  function inspectScript(script: string, depth: number) {
    if (recheck && controlCharacters.test(script)) throw new ShellInspectionError(controlReason)
    return inspectSegments(splitPipelineSegments(script, 'script', 0, depth), depth)
  }
  function inspectSegments(parsed: ShellSegments, depth: number): string | undefined {
    if (recheck) {
      if (parsed.quote) throw new ShellInspectionError('复查命令包含未闭合的引号')
      if (parsed.segments.some((segment) => !segment.some(({ kind }) => kind === 'word'))) {
        throw new ShellInspectionError('复查命令包含空命令')
      }
    }
    for (const substitution of parsed.substitutions) {
      const reason = inspectSegments(substitution, depth + 1)
      if (reason) return reason
    }
    for (const { words, outputs } of shellCommands(parsed.segments)) {
      const [executable, ...args] = unwrapCommand(words, recheck ? checkSensitiveEnv : undefined, stopAtSudo)
      const binary = shellBinary(executable)
      if (recheck && binary && declarationBuiltins.has(binary)) {
        for (const arg of args) checkSensitiveEnv(assignment.exec(arg)?.[1] ?? arg)
      }
      const reason = check(binary, args, outputs)
      if (reason) return reason
      const nested = nestedShellScript(binary, args)
      if (nested) {
        const nestedReason = inspectScript(nested, depth + 1)
        if (nestedReason) return nestedReason
      }
    }
    return undefined
  }
  try {
    return inspectScript(command, 0)
  } catch (error) {
    if (error instanceof ShellInspectionError) return error.message
    throw error
  }
}

const rootOrHome = /^(?:\/|~|\$HOME|\$\{HOME\})\/?\*?$/
const gitGlobalValueOptions = new Set(['-C', '-c', '--git-dir', '--work-tree', '--config-env', '--namespace'])

function catastrophicCommandReason(background: boolean): CheckShellCommand {
  return (binary, args) => {
    if (background && binary === 'sudo') return 'Blocked privilege escalation command'
    if (background && binary === 'dd') return 'Blocked raw disk or file copy command'
    const rmIndex = binary === 'rm' ? -1 : args.findIndex((arg, index) =>
      (args[index - 1] === '-exec' || args[index - 1] === '-execdir') && shellBinary(arg) === 'rm')
    if (binary === 'rm' || rmIndex >= 0) {
      const operands = args.slice(rmIndex + 1)
      const recursive = operands.some((arg) => arg === '--recursive' || /^-[a-zA-Z]*[rR]/.test(arg))
      if (recursive && operands.some((arg) => rootOrHome.test(arg))) return 'Blocked catastrophic recursive delete of / or $HOME'
    }
    if (binary === 'git') {
      let sub = 0
      while (args[sub]?.startsWith('-')) sub += gitGlobalValueOptions.has(args[sub]!) ? 2 : 1
      if (args[sub] === 'push' && args.slice(sub + 1).some((arg) => arg === '--force' || /^-[a-z]*f[a-z]*$/.test(arg))) {
        return 'Blocked unapproved git push --force'
      }
    }
    if (binary === 'mkfs' || binary?.startsWith('mkfs.') || (binary === 'diskutil' && args[0] === 'eraseDisk')) {
      return 'Blocked disk formatting command'
    }
    return undefined
  }
}

export function catastrophicBashReason(command: string, background = false): string | undefined {
  return inspectShell(command, catastrophicCommandReason(background), { stopAtSudo: background })
}

const HERDR_SETTINGS_READONLY_BINARIES = new Set([
  'cat', 'head', 'tail', 'less', 'more', 'grep', 'rg', 'ls', 'stat', 'wc', 'file', 'test', '[',
])

function mutatesHerdrSettingsApi(binary: string | undefined, args: readonly string[]): string | undefined {
  if (args.some((arg) => /\/v2\/herdr\/(?:runtime\/ensure|integrations\/install)(?:[/?#]|$)/i.test(arg))) {
    return '托管安装和 Hook 更新请在设置中操作。'
  }
  const touchesSettings = args.some((arg) => /\/v2\/herdr\/settings(?:[/?#]|$)/i.test(arg))
  if (!touchesSettings) return undefined
  if (binary !== 'curl' && binary !== 'wget') {
    return 'Herdr 设置仅允许用户在设置页面修改，禁止助手通过 API 修改。'
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (
      arg === '-d' || arg === '--data' || arg === '--data-raw' || arg === '--data-binary' || arg === '--data-urlencode'
      || arg === '-F' || arg === '--form' || arg === '-T' || arg === '--upload-file' || arg === '--json'
      || arg === '--body-data' || arg === '--body-file' || arg === '--post-data' || arg === '--post-file'
      || arg.startsWith('--data') || arg.startsWith('--form') || arg.startsWith('--json=')
      || arg.startsWith('--body-') || arg.startsWith('--post-')
    ) {
      return 'Herdr 设置仅允许用户在设置页面修改，禁止助手通过 API 修改。'
    }
    if (arg === '-X' || arg === '--request' || arg === '--method') {
      const method = (args[i + 1] ?? '').toUpperCase()
      if (method !== 'GET' && method !== 'HEAD') {
        return 'Herdr 设置仅允许用户在设置页面修改，禁止助手通过 API 修改。'
      }
    } else if (arg.startsWith('--request=') || arg.startsWith('--method=') || /^-X.+/.test(arg)) {
      const method = (arg.includes('=') ? arg.split('=')[1]! : arg.slice(2)).toUpperCase()
      if (method !== 'GET' && method !== 'HEAD') {
        return 'Herdr 设置仅允许用户在设置页面修改，禁止助手通过 API 修改。'
      }
    }
  }
  return undefined
}

const protectedHerdrFile = /herdr-settings\.json\b/i
const protectedHerdrShellReason = 'Herdr 设置仅允许用户修改，禁止助手通过 Shell 修改。'

function herdrCommandReason(binary: string | undefined, args: readonly string[], outputs: readonly string[]): string | undefined {
  if (outputs.some((arg) => protectedHerdrFile.test(arg))) return protectedHerdrShellReason
  const apiReason = mutatesHerdrSettingsApi(binary, args)
  if (apiReason) return apiReason
  if (args.some((arg) => protectedHerdrFile.test(arg))
    && (!binary || !HERDR_SETTINGS_READONLY_BINARIES.has(binary))) {
    return protectedHerdrShellReason
  }
  if (binary !== 'git' && binary !== 'herdr') return undefined
  if (binary === 'herdr' && args.some((arg, index) =>
    (arg === 'pane' && (args[index + 1] === 'send-keys' || args[index + 1] === 'send-text' || args[index + 1] === 'send-input' || args[index + 1] === 'close' || args[index + 1] === 'run'))
    || (arg === 'agent' && ['send-keys', 'prompt', 'start'].includes(args[index + 1] ?? '')))) {
    return '禁止通过 Shell 直接启动 Herdr Agent 或发送输入，请使用 herdr_dispatch 或 herdr_reply。'
  }
  const remove = args.findIndex((arg, index) => arg === 'worktree' && args[index + 1] === 'remove')
  const worktreeTrust = args.findIndex((arg, index) =>
    arg === 'worktree' && (args[index + 1] === 'create' || args[index + 1] === 'open' || args[index + 1] === 'remove'))
  const close = args.findIndex((arg, index) => arg === 'workspace' && args[index + 1] === 'close')
  const hasFlag = (index: number, check: (flag: string) => boolean) => {
    const remaining = args.slice(index + 2)
    const delimiter = remaining.indexOf('--')
    return remaining.slice(0, delimiter === -1 ? remaining.length : delimiter).some(check)
  }
  if (binary === 'herdr' && worktreeTrust >= 0 && hasFlag(worktreeTrust, (arg) => arg === '--trust-repository' || arg.startsWith('--trust-repository='))) {
    return '禁止通过 Shell 直接传入 --trust-repository 绕过启动信任策略。'
  }
  const force = (arg: string) => /^-[a-z]*f[a-z]*$/.test(arg)
    || (binary === 'git' ? /^--f(o(r(ce?)?)?)?$/.test(arg) : arg === '--force')
  if (remove >= 0 && hasFlag(remove, force)) {
    return '强制清理 Worktree 请使用 herdr_cleanup，在聊天中说明会丢失的内容并等待用户二次确认。'
  }
  if (binary === 'herdr' && close >= 0 && hasFlag(close, (arg) => arg === '--group' || arg.startsWith('--group='))) {
    return '批量关闭 Herdr 工作区需要用户操作。'
  }
  return undefined
}

export function herdrLifecycleBashReason(command: string): string | undefined {
  return inspectShell(command.replace(/\r\n/g, '\n'), herdrCommandReason)
}

/** Applies background shell safety fences, not a proof that an arbitrary executable is read-only. */
export function validateReadOnlyRecheckCommand(rawCommand: string): string {
  if (controlCharacters.test(rawCommand)) {
    throw new ValidationError({ message: controlReason })
  }
  const command = rawCommand.trim()
  if (!command) throw new ValidationError({ message: '复查命令不能为空' })
  const catastrophic = catastrophicCommandReason(true)
  const reason = inspectShell(command, (binary, args, outputs) =>
    catastrophic(binary, args, outputs) ?? herdrCommandReason(binary, args, outputs), { recheck: true, stopAtSudo: true })
  if (reason) throw new ValidationError({ message: `复查命令触发安全拦截：${reason}` })
  return command
}

export const validateUnattendedReadOnlyCommand = validateReadOnlyRecheckCommand
