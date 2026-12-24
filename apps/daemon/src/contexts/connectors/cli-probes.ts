import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { delimiter, resolve } from 'node:path'
import type { LocalCliProbeItem, LocalCliProbesSnapshot } from '@damiao/contracts'
import { Context, Effect, Layer } from 'effect'
import { CommandError, CommandRunner } from '../../platform/command-runner.js'
import { findHerdrExecutable, makeHerdrGateway, type HerdrGateway } from '../../platform/herdr-gateway.js'
import { normalizedExecutablePath } from '../../platform/executable-path.js'
import { runWithTimeout } from './store-utils.js'

const TIMEOUT_MS = 3_000
const XCODE_TOOLS_INSTALL_URL = 'https://developer.apple.com/documentation/xcode/installing-the-command-line-tools'

const LOCAL_CLIS = [
  { id: 'gh', name: 'GitHub CLI', installUrl: 'https://cli.github.com/' },
  { id: 'herdr', name: 'Herdr Agent Orchestrator', installUrl: 'https://herdr.dev/' },
  { id: 'kubectl', name: 'Kubernetes CLI', installUrl: 'https://kubernetes.io/docs/tasks/tools/' },
  { id: 'docker', name: 'Docker CLI', installUrl: 'https://docs.docker.com/get-docker/' },
  { id: 'aws', name: 'AWS CLI', installUrl: 'https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html' },
  { id: 'gcloud', name: 'Google Cloud CLI', installUrl: 'https://cloud.google.com/sdk/docs/install' },
  { id: 'az', name: 'Azure CLI', installUrl: 'https://learn.microsoft.com/cli/azure/install-azure-cli' },
  { id: 'git', name: 'Git', installUrl: 'https://git-scm.com/downloads' },
  { id: 'node', name: 'Node.js', installUrl: 'https://nodejs.org/download/' },
  { id: 'python3', name: 'Python 3', installUrl: 'https://www.python.org/downloads/' },
] as const

const CODING_CLI_VERSION_ONLY = [
  { id: 'claude', name: 'Claude Code', authHint: '在终端运行 claude 按提示完成登录' },
  { id: 'codex', name: 'Codex', authHint: '在终端运行 codex login' },
  { id: 'cursor-agent', name: 'Cursor Agent', authHint: '按 Cursor Agent 文档完成登录' },
  { id: 'agy', name: 'Antigravity', authHint: '按 Antigravity CLI 提示完成登录' },
  { id: 'gemini', name: 'Gemini CLI', authHint: '在终端运行 gemini 按提示登录' },
  { id: 'opencode', name: 'OpenCode', authHint: '在终端运行 opencode 连接提供方' },
  { id: 'copilot', name: 'GitHub Copilot', authHint: '在终端运行 copilot 完成登录' },
] as const

type Cli = { readonly id: string; readonly name: string; readonly installUrl: string | null }

export type LocalCliExecutableLookup = (command: string) => Promise<string | null>

async function executable(command: string): Promise<string | null> {
  if (command === 'herdr') return findHerdrExecutable()
  const paths = normalizedExecutablePath().split(delimiter).flatMap((directory) =>
    (process.platform === 'win32' ? ['', '.exe'] : ['']).map((suffix) => resolve(directory, command + suffix)))
  const matches = await Promise.all(paths.map(async (path) => {
    try {
      await access(path, constants.X_OK)
      return (await stat(path)).isFile() ? path : null
    } catch {
      return null
    }

  }))
  return matches.find((path) => path !== null) ?? null
}

export async function installedCodingCliIds() {
  const found = await Promise.all(CODING_CLI_VERSION_ONLY.map(async ({ id }) => await executable(id) ? id : null))
  return found.filter((id) => id !== null)
}

function firstLine(text: string): string | null {
  return text.trim().split(/\r?\n/, 1)[0]?.trim().slice(0, 300) || null
}

async function probeCli(
  cli: Cli,
  runner: CommandRunner['Service'],
  lookup: LocalCliExecutableLookup,
  platform: NodeJS.Platform,
  hasXcodeTools: () => Promise<boolean>,
  timeoutMs = TIMEOUT_MS,
): Promise<LocalCliProbeItem> {
  const item = { ...cli, command: cli.id }
  let path: string | null = null
  let version: string | null = null
  let phase = '查找可执行文件'
  try {
    return await runWithTimeout(async (signal): Promise<LocalCliProbeItem> => {
      path = await lookup(cli.id)
      signal.throwIfAborted()
      if (!path) return { ...item, path, version, status: 'missing', detail: '未在 PATH 中找到。' }

      if (platform === 'darwin' && (cli.id === 'git' || cli.id === 'python3') && path === `/usr/bin/${cli.id}`) {
        phase = '检查 Xcode 命令行工具'
        if (!await hasXcodeTools()) {
          return { ...item, path, version, status: 'missing', detail: '需要安装 Xcode 命令行工具', installUrl: XCODE_TOOLS_INSTALL_URL }
        }
        signal.throwIfAborted()
      }

      const command = path
      const run = (args: readonly string[]) => Effect.runPromise(runner.run({
        command,
        args,
        timeoutMs,
        env: { ...process.env, PATH: normalizedExecutablePath(), GH_PROMPT_DISABLED: '1' },
      }), { signal })
      phase = '读取版本'
      const output = await run(cli.id === 'kubectl' ? ['version', '--client'] : ['--version'])
      version = firstLine(output.stdout) ?? firstLine(output.stderr)
      if (!version) return { ...item, path, version, status: 'error', detail: '版本命令未返回内容。' }

      let detail = '已安装。'
      if (cli.id === 'gh') {
        phase = '检查 GitHub 登录'
        await run(['auth', 'status', '--hostname', 'github.com'])
        detail = '已登录 github.com。'
      } else if (cli.id === 'kubectl') {
        phase = '读取 Kubernetes 上下文'
        const context = firstLine((await run(['config', 'current-context'])).stdout)
        if (!context) return { ...item, path, version, status: 'needs_login', detail: '未设置 Kubernetes 上下文。' }
        detail = `当前上下文：${context}`
      }
      return { ...item, path, version, status: 'ready', detail }
    }, timeoutMs, cli.id)
  } catch (error) {
    if (version !== null && error instanceof CommandError && error.exitCode === 1) {
      if (cli.id === 'gh') return { ...item, path, version, status: 'needs_login', detail: '需要登录 github.com。' }
      if (cli.id === 'kubectl' && /current-context is not set/i.test(error.stderr)) {
        return { ...item, path, version, status: 'needs_login', detail: '未设置 Kubernetes 上下文。' }
      }
    }
    return { ...item, path, version, status: 'error', detail: `${phase}失败或超时。` }
  }
}

export async function probeLocalClis(
  runner: CommandRunner['Service'],
  lookup: LocalCliExecutableLookup = executable,
  platform: NodeJS.Platform = process.platform,
  herdr?: HerdrGateway['Service'],
): Promise<LocalCliProbesSnapshot> {
  let xcodeTools: Promise<boolean> | undefined
  const hasXcodeTools = () => xcodeTools ??= runWithTimeout(
    (signal) => Effect.runPromise(runner.run({ command: '/usr/bin/xcode-select', args: ['-p'], timeoutMs: TIMEOUT_MS }), { signal }),
    TIMEOUT_MS,
    'xcode-select',
  ).then(() => true, () => false)
  const herdrGateway = herdr ?? makeHerdrGateway(runner, () => lookup('herdr'))
  const items = await Promise.all(LOCAL_CLIS.map(async (cli): Promise<LocalCliProbeItem> => {
    if (cli.id !== 'herdr') return probeCli(cli, runner, lookup, platform, hasXcodeTools)
    const { state, binaryPath: path, version, detail } = await herdrGateway.probeStatus()
    return {
      ...cli, command: cli.id, path, version, detail,
      status: state === 'absent' ? 'missing' : state,
    }
  }))
  return { items, checkedAt: new Date().toISOString() }
}

export function probeCodingClis(runner: CommandRunner['Service'], lookup = executable): Promise<LocalCliProbeItem[]> {
  return Promise.all(CODING_CLI_VERSION_ONLY.map(async ({ authHint, ...cli }): Promise<LocalCliProbeItem> => {
    const item = await probeCli({ ...cli, installUrl: null }, runner, lookup, process.platform, async () => true, 2_000)
    return item.status === 'missing'
      ? { ...item, authState: 'not_applicable', authHint: null }
      : { ...item, authState: 'unknown', authHint }
  }))
}

const CODING_CLI_TTL_MS = 5 * 60_000

export function makeCodingCliProbe(runner: CommandRunner['Service'], now = Date.now) {
  let cached: readonly LocalCliProbeItem[] | undefined
  let freshUntil = 0
  let pending: Promise<readonly LocalCliProbeItem[]> | undefined
  return {
    probe(refresh = false) {
      if (pending) return pending
      if (!refresh && cached && now() < freshUntil) return Promise.resolve(cached)
      pending = probeCodingClis(runner).then((next) => {
        freshUntil = now() + CODING_CLI_TTL_MS
        return cached = next
      }).finally(() => { pending = undefined })
      return pending
    },
  }
}

export class CodingCliProbe extends Context.Service<CodingCliProbe, ReturnType<typeof makeCodingCliProbe>>()('@damiao/daemon/CodingCliProbe') {
  static readonly layer = Layer.effect(this, Effect.map(CommandRunner, (runner) => makeCodingCliProbe(runner)))
}
