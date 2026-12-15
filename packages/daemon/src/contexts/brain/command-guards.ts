import { ValidationError } from '@damiao/contracts'

/** The filesystem root or the home directory itself, with an optional trailing slash or glob; subdirectories do not match. */
const ROOT_OR_HOME = /^(?:\/|~|\$HOME|\$\{HOME\})\/?\*?$/

/** True when any `rm` in the command recursively deletes the root or the home directory, whatever the flag order or prefix. */
function deletesRootOrHome(command: string): boolean {
  return command.split(/[;&|\n]+/).some((segment) => {
    const words = segment.trim().split(/\s+/).map((word) => word.replace(/^["']|["']$/g, ''))
    const rmIndex = words.indexOf('rm')
    if (rmIndex === -1) return false
    const args = words.slice(rmIndex + 1)
    const recursive = args.some((arg) => arg === '--recursive' || /^-[a-zA-Z]*[rR]/.test(arg))
    return recursive && args.some((arg) => !arg.startsWith('-') && ROOT_OR_HOME.test(arg))
  })
}

export function catastrophicBashReason(command: string): string | undefined {
  if (deletesRootOrHome(command)) return 'Blocked catastrophic recursive delete of / or $HOME'
  if (/\bgit\s+push\b[^\n;|&]*\s(?:--force(?!-with-lease)|-f\b)/.test(command)) return 'Blocked unapproved git push --force'
  if (/\b(?:mkfs|diskutil\s+eraseDisk)\b/.test(command)) return 'Blocked disk formatting command'
  return undefined
}

const shellPrefixes = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '!'])
const wrapperValueOptions = new Map<string, ReadonlySet<string>>([
  ['sudo', new Set(['-u', '-g', '-h', '-p', '-C', '-R', '-D', '-T', '-r', '-t', '--user', '--group',
    '--host', '--prompt', '--close-from', '--chroot', '--chdir', '--command-timeout', '--role', '--type'])],
  ['env', new Set(['-u', '-C', '--unset', '--chdir', '--argv0'])],
  ['nice', new Set(['-n', '--adjustment'])],
  ['timeout', new Set(['-k', '-s', '--kill-after', '--signal'])],
  ['xargs', new Set(['-a', '-d', '-E', '-I', '-L', '-n', '-P', '-s', '--arg-file', '--delimiter',
    '--max-lines', '--max-args', '--max-procs', '--max-chars', '--process-slot-var'])],
  ['exec', new Set(['-a'])],
  ['time', new Set(['-f', '-o', '--format', '--output'])],
  ['command', new Set()],
  ['nohup', new Set()],
])

function unwrapCommand(parts: readonly string[]): readonly string[] {
  let index = 0
  while (index < parts.length) {
    const word = parts[index]!
    if (shellPrefixes.has(word) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      index++
      continue
    }
    const binary = word.split('/').at(-1)!
    const valueOptions = wrapperValueOptions.get(binary)
    if (!valueOptions) break
    index++
    while (parts[index]?.startsWith('-') && parts[index] !== '-') {
      const option = parts[index++]!
      if (option === '--') break
      if (binary === 'command' && (option === '-v' || option === '-V')) return []
      const shortValueAt = option.startsWith('--') ? -1
        : [...option.slice(1)].findIndex((letter) => valueOptions.has(`-${letter}`))
      if (valueOptions.has(option) || shortValueAt === option.length - 2) index++
    }
    if (binary === 'timeout') index++ // The duration precedes the wrapped command.
  }
  return parts.slice(index)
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

export function herdrLifecycleBashReason(command: string): string | undefined {
  // Keep quoted paths and literal text together while considering each command in a pipeline.
  const tokens = command.replace(/\\\r?\n/g, '').match(/"(?:\\.|[^"\\])*"|'[^']*'|[^\s;&|()<>`"']+|[;&|()<>`\n]/g) ?? []
  let parts: string[] = []
  let redirectOut = false
  for (const token of [...tokens, ';']) {
    if (!/^[;&|()<>`\n]$/.test(token)) {
      const unquoted = token.replace(/^["']|["']$/g, '')
      if (redirectOut) {
        redirectOut = false
        if (protectedHerdrFile.test(unquoted)) {
          return protectedHerdrShellReason
        }
      }
      parts.push(unquoted)
      continue
    }
    if (token === '>') {
      redirectOut = true
      continue
    }
    if (token === '|' && redirectOut) {
      // Handle `>|` clobber redirection.
      continue
    }
    redirectOut = false
    const [executable, ...args] = unwrapCommand(parts)
    const binary = executable?.split(/[\\/]/).at(-1)?.replace(/\.exe$/i, '')
    parts = []
    if (binary === 'eval') {
      const reason = herdrLifecycleBashReason((args[0] === '--' ? args.slice(1) : args).join(' '))
      if (reason) return reason
    }
    if (binary && ['sh', 'bash', 'zsh'].includes(binary)) {
      const script = args.findIndex((arg) => /^-[a-z]*c[a-z]*$/.test(arg))
      if (script >= 0 && args[script + 1]) {
        const reason = herdrLifecycleBashReason(args[script + 1]!)
        if (reason) return reason
      }
    }
    const apiReason = mutatesHerdrSettingsApi(binary, args)
    if (apiReason) return apiReason
    if (args.some((arg) => protectedHerdrFile.test(arg))
      && (!binary || !HERDR_SETTINGS_READONLY_BINARIES.has(binary))) {
      return protectedHerdrShellReason
    }
    if (binary !== 'git' && binary !== 'herdr') continue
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
  }
  return undefined
}

const SAFE_READONLY_BINARIES = new Set([
  'cat', 'head', 'tail', 'grep', 'rg', 'egrep', 'fgrep', 'ls', 'stat', 'wc',
  'jq', 'cut', 'tr', 'sort', 'uniq', 'awk', 'sed', 'find', 'pwd', 'date', 'echo', 'printf',
  'git', 'gh', 'curl', 'herdr', 'test', '[',
])

const ALLOWED_GIT_SUBCOMMANDS = new Set([
  'status', 'log', 'show', 'diff', 'rev-parse', 'ls-remote', 'branch', 'tag', 'describe',
])

const ALLOWED_GH_GROUPS = new Map<string, ReadonlySet<string>>([
  ['pr', new Set(['view', 'list', 'checks', 'diff', 'status'])],
  ['issue', new Set(['view', 'list', 'status'])],
  ['run', new Set(['view', 'list'])],
  ['release', new Set(['view', 'list'])],
  ['repo', new Set(['view'])],
])

const ALLOWED_HERDR_GROUPS = new Map<string, ReadonlySet<string>>([
  ['agent', new Set(['list', 'read'])],
  ['pane', new Set(['list', 'read'])],
])

/** Global options allowed before the subcommand; `-c`, `--config-env`, `--git-dir`, `--work-tree`, `--exec-path` can run or redirect anything. */
const GIT_GLOBAL_FLAGS = new Set(['--no-pager', '-P', '--no-optional-locks', '--literal-pathspecs'])
const GIT_REF_VALUE_FLAGS = new Set(['--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--sort', '--format'])
const GIT_REF_QUERY_FLAGS = {
  branch: new Set(['--list', '-l', '--show-current', '-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose', '--abbrev',
    '--no-abbrev', '--color', '--no-color', '--column', '--no-column']),
  tag: new Set(['--list', '-l', '-n', '--color', '--no-color', '--column', '--no-column']),
} as const

/**
 * `git branch <name>` and `git tag <name>` create refs, so both only run in query mode: listing flags, value flags such
 * as `--contains <commit>`, and name patterns only together with `--list`.
 */
function validateReadOnlyGitRefQuery(sub: 'branch' | 'tag', args: readonly string[]) {
  const listing = args.some((arg) => arg === '--list' || arg === '-l')
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!
    const name = arg.split('=', 1)[0]!
    if (GIT_REF_VALUE_FLAGS.has(name)) {
      if (!arg.includes('=') && args[index + 1] !== undefined && !args[index + 1]!.startsWith('-')) index += 1
      continue
    }
    if (GIT_REF_QUERY_FLAGS[sub].has(name) || (sub === 'tag' && /^-n\d+$/.test(arg))) continue
    if (!arg.startsWith('-') && listing) continue
    throw new ValidationError({ message: `复查命令中的 git ${sub} 只允许只读查询（收到 "${arg}"）` })
  }
}

function validateReadOnlyGit(args: readonly string[]) {
  let index = 0
  while (index < args.length && args[index]!.startsWith('-')) {
    const flag = args[index]!
    if (flag === '-C' && args[index + 1] !== undefined) {
      index += 2
      continue
    }
    if (!GIT_GLOBAL_FLAGS.has(flag)) throw new ValidationError({ message: `复查命令禁止使用 git 全局选项 ${flag}` })
    index += 1
  }
  const sub = args[index] ?? ''
  if (!ALLOWED_GIT_SUBCOMMANDS.has(sub)) {
    throw new ValidationError({ message: `复查命令仅允许只读 git 子命令（收到 "${sub}"）` })
  }
  const rest = args.slice(index + 1)
  if (rest.some((arg) => arg === '--output' || arg.startsWith('--output='))) {
    throw new ValidationError({ message: '复查命令禁止 git --output 写文件' })
  }
  if (sub === 'branch' || sub === 'tag') validateReadOnlyGitRefQuery(sub, rest)
}

function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < segment.length) {
        current += segment[i + 1]!
        i += 1
        continue
      }
      if (ch === quote) {
        quote = null
        continue
      }
      current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (quote) {
    throw new ValidationError({ message: '复查命令包含未闭合的引号' })
  }
  if (current) tokens.push(current)
  return tokens
}

function stripUnquotedStrings(command: string): string {
  let out = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        i += 1
        continue
      }
      if (ch === quote) quote = null
      else if (quote === '"' && (ch === '$' || ch === '`')) out += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    out += ch
  }
  return out
}

/**
 * Validates that an unattended background recheck command is strictly read-only
 * and passes the catastrophic bash guard. Throws ValidationError on any violation.
 */
export function validateReadOnlyRecheckCommand(rawCommand: string): string {
  const command = rawCommand.trim()
  if (!command) {
    throw new ValidationError({ message: '复查命令不能为空' })
  }
  if (/[\u0000-\u0008\u000B-\u001F\u007F]/.test(command) || command.includes('\n')) {
    throw new ValidationError({ message: '复查命令必须是单行只读命令，不允许包含换行或控制字符' })
  }

  const catastrophic = catastrophicBashReason(command)
  if (catastrophic) {
    throw new ValidationError({ message: `复查命令触发安全拦截：${catastrophic}` })
  }

  const unquoted = stripUnquotedStrings(command)
  if (/`|\$\(/.test(unquoted)) {
    throw new ValidationError({ message: '复查命令禁止使用命令替换 $(...) 或反引号' })
  }
  if (/[><]/.test(unquoted)) {
    throw new ValidationError({ message: '复查命令禁止包含文件重定向符号 > 或 <' })
  }
  if (/;|&&|\|\||&(?!&)/.test(unquoted)) {
    throw new ValidationError({ message: '复查命令只允许使用只读管道 |，禁止使用 ;、&&、|| 或后台 & 串联' })
  }

  const pipeSegments = command.split('|').map((s) => s.trim()).filter(Boolean)
  if (pipeSegments.length === 0) {
    throw new ValidationError({ message: '复查命令不能为空' })
  }

  for (const segment of pipeSegments) {
    const tokens = tokenizeSegment(segment)
    if (tokens.length === 0) continue

    // Skip leading KEY=VALUE env assignments if non-dangerous
    let cmdIdx = 0
    while (cmdIdx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[cmdIdx]!)) {
      const envName = tokens[cmdIdx]!.split('=')[0]!.toUpperCase()
      if (['LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'NODE_OPTIONS', 'PATH', 'BASH_ENV'].includes(envName)) {
        throw new ValidationError({ message: `复查命令禁止覆盖敏感环境变量 ${envName}` })
      }
      cmdIdx += 1
    }

    const binaryRaw = tokens[cmdIdx]
    if (!binaryRaw) {
      throw new ValidationError({ message: '复查命令缺少可执行程序' })
    }
    const binary = binaryRaw.split('/').at(-1)!
    const args = tokens.slice(cmdIdx + 1)

    if (!SAFE_READONLY_BINARIES.has(binary)) {
      throw new ValidationError({
        message: `复查命令仅允许只读检查工具（收到 "${binary}"），禁止在无人值守复查中执行写操作或脚本解释器`,
      })
    }

    if (binary === 'sed' && args.some((a) => a === '--in-place' || /^-[a-zA-Z]*i/.test(a))) {
      throw new ValidationError({ message: '复查命令禁止使用 sed -i 原地修改文件' })
    }

    if (binary === 'find' && args.some((a) => ['-delete', '-exec', '-execdir', '-ok', '-fprint', '-fls'].includes(a))) {
      throw new ValidationError({ message: '复查命令中的 find 禁止携带 -delete 或 -exec 等副作用参数' })
    }

    if (binary === 'uniq') validateReadOnlyUniq(args)

    if (binary === 'git') validateReadOnlyGit(args)

    if (binary === 'gh') {
      const group = args[0] ?? ''
      if (group === 'api') {
        const hasWriteFlag = args.slice(1).some((a, idx, rest) => {
          if (a === '-f' || a === '-F' || a === '--field' || a === '--raw-field' || a === '--input') return true
          if (a === '-X' || a === '--method') {
            const m = (rest[idx + 1] ?? '').toUpperCase()
            return m !== 'GET' && m !== 'HEAD'
          }
          if (a.startsWith('--method=') || a.startsWith('-X')) {
            const val = a.includes('=') ? a.split('=')[1]! : a.slice(2)
            return val.toUpperCase() !== 'GET' && val.toUpperCase() !== 'HEAD'
          }
          return false
        })
        if (hasWriteFlag) {
          throw new ValidationError({ message: '复查命令中的 gh api 仅允许只读 GET 请求' })
        }
      } else {
        const sub = args[1] ?? ''
        const allowedSubs = ALLOWED_GH_GROUPS.get(group)
        if (!allowedSubs || !allowedSubs.has(sub)) {
          throw new ValidationError({ message: `复查命令仅允许只读 gh 查询（如 gh pr view/checks，收到 "gh ${group} ${sub}"）` })
        }
      }
    }

    if (binary === 'curl') {
      for (let i = 0; i < args.length; i += 1) {
        const arg = args[i]!
        if (
          arg === '-d' || arg === '--data' || arg === '--data-raw' || arg === '--data-binary'
          || arg === '-F' || arg === '--form' || arg === '-T' || arg === '--upload-file'
          || arg === '-o' || arg === '--output' || arg === '-O'
          || arg.startsWith('--data') || arg.startsWith('--form') || arg.startsWith('--output=')
        ) {
          throw new ValidationError({ message: `复查命令中的 curl 禁止携带写数据或落盘参数 (${arg})` })
        }
        if (arg === '-X' || arg === '--request') {
          const method = (args[i + 1] ?? '').toUpperCase()
          if (method !== 'GET' && method !== 'HEAD') {
            throw new ValidationError({ message: `复查命令中的 curl 仅允许 GET/HEAD 请求（收到 ${method}）` })
          }
        }
      }
    }

    if (binary === 'herdr') {
      const group = args[0] ?? ''
      if (group !== 'status') {
        const sub = args[1] ?? ''
        const allowed = ALLOWED_HERDR_GROUPS.get(group)
        if (!allowed || !allowed.has(sub)) {
          throw new ValidationError({ message: `复查命令中的 herdr 仅允许 status 或 agent/pane list|read` })
        }
      }
    }
  }

  return command
}

const UNIQ_VALUE_FLAGS = new Set(['-f', '-s', '-w', '--skip-fields', '--skip-chars', '--check-chars'])
const UNIQ_SAFE_FLAGS = new Set([
  '-c', '-d', '-D', '-i', '-u', '-z',
  '--count', '--repeated', '--all-repeated', '--ignore-case', '--unique', '--zero-terminated',
])

/** POSIX/BSD/GNU `uniq [options] [input [output]]` writes to its second positional argument. */
function validateReadOnlyUniq(args: readonly string[], strictFlags = false) {
  let positional = 0
  let afterDelimiter = false
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (!afterDelimiter && arg === '--') {
      afterDelimiter = true
      continue
    }
    if (!afterDelimiter && arg.startsWith('-') && arg !== '-') {
      if (UNIQ_VALUE_FLAGS.has(arg)) {
        if (args[i + 1] === undefined) throw new ValidationError({ message: `复查命令中的 uniq 选项 ${arg} 缺少参数` })
        i += 1
        continue
      }
      if (/^-(?:[fsw]\d+|[cdDiuz]+)$/.test(arg)
        || /^--(?:skip-fields|skip-chars|check-chars)=\d+$/.test(arg)
        || (!strictFlags && /^--(?:all-repeated|group)(?:=[a-z-]+)?$/.test(arg))
        || UNIQ_SAFE_FLAGS.has(arg)) {
        continue
      }
      if (strictFlags) {
        throw new ValidationError({ message: `无人值守续跑中的 uniq 不允许选项 ${arg}` })
      }
      continue
    }
    positional += 1
    if (positional > 1) {
      throw new ValidationError({ message: '复查命令中的 uniq 禁止指定输出文件参数' })
    }
  }
}

const UNATTENDED_LOCAL_READS = new Set(['cat', 'head', 'tail', 'grep', 'ls', 'stat', 'wc', 'cut', 'tr', 'pwd', 'echo', 'printf', 'test', '['])
const UNATTENDED_GIT_READS = new Set(['rev-parse', 'describe', 'log', 'show', 'diff'])

/** An autonomous hop cannot inherit shell expansion, interpreters, or general HTTP and connector clients. */
export function validateUnattendedReadOnlyCommand(raw: string): string {
  const command = validateReadOnlyRecheckCommand(raw)
  if (/[\\$`*?~{}!#]/u.test(stripUnquotedStrings(command)) || command.includes('\\')) {
    throw new ValidationError({ message: '无人值守续跑仅允许字面参数，请为包含特殊字符的参数加单引号。' })
  }
  for (const segment of command.split('|')) {
    const [binary, ...args] = tokenizeSegment(segment)
    if (binary && UNATTENDED_LOCAL_READS.has(binary)) continue
    if (binary === 'uniq') {
      validateReadOnlyUniq(args, true)
      continue
    }
    if (binary === 'git') {
      const offset = args[0] === '-C' && args[1] !== undefined ? 2 : 0
      const [sub, ...rest] = args.slice(offset)
      const sep = rest.indexOf('--')
      const optionArgs = sep === -1 ? rest : rest.slice(0, sep)
      if (sub && UNATTENDED_GIT_READS.has(sub)
        && optionArgs.every((arg) => !arg.startsWith('-') || /^--(?:no-ext-diff|no-textconv|oneline|stat|name-only|name-status|format=.*|max-count=\d+|verify|short|show-toplevel)$/u.test(arg) || /^-\d+$/u.test(arg))
        && (!['log', 'show', 'diff'].includes(sub) || optionArgs.includes('--no-ext-diff') && optionArgs.includes('--no-textconv'))) continue
    }
    if (binary === 'gh' && args[0] !== 'api'
      && args.slice(2).every((arg) => !arg.startsWith('-') || /^(?:-R|--(?:repo|json|limit|state|branch)(?:=[^\s]+)?)$/u.test(arg))) continue
    throw new ValidationError({ message: '无人值守续跑只允许受限的只读命令，请使用读取工具或请求用户处理。' })
  }
  return command
}
