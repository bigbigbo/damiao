import { statSync, accessSync, constants } from 'node:fs'
import { delimiter, resolve } from 'node:path'
import type { ConnectorProbe, ConnectorsConfig } from '@damiao/contracts'
import { Effect } from 'effect'
import type { CommandRunner } from '../../platform/command-runner.js'
import { buildJiraAuthHeader } from './jira-connector.js'

function executable(command: string): string | null {
  const paths = /[/\\]/.test(command) ? [resolve(command)]
    : (process.env.PATH ?? '').split(delimiter).filter(Boolean).flatMap((dir) =>
      (process.platform === 'win32' ? ['', '.exe'] : ['']).map((suffix) => resolve(dir, command + suffix)))
  return paths.find((path) => {
    try {
      accessSync(path, constants.X_OK)
      return statSync(path).isFile()
    } catch { return false }
  }) ?? null
}

type ProbeState = Pick<ConnectorProbe, 'status' | 'detail'>

export async function probeConnectors(config: ConnectorsConfig, runner: CommandRunner['Service'], fetchImpl: typeof fetch) {
  const run = (command: string, args: string[]) => Effect.runPromise(runner.run({
    command, args, timeoutMs: 5_000,
    env: { ...process.env, GH_PROMPT_DISABLED: '1' },
  }))
  const cli = async (
    connector: ConnectorProbe['connector'], tool: string, command: string, installUrl: string,
    check: (path: string) => Promise<ProbeState>,
  ): Promise<ConnectorProbe> => {
    const path = executable(command)
    const base = { connector, tool, path, version: null, installUrl }
    if (!path) return { ...base, status: 'missing', detail: 'Daemon 找不到可执行文件，请检查安装位置和 PATH。' }
    const version = await run(path, ['--version']).then(({ stdout }) => stdout.match(/\b\d+\.\d+(?:\.\d+)?(?:[-.][\w.-]+)?\b/)?.[0] ?? null).catch(() => null)
    if (!version) return { ...base, status: 'error', detail: '无法读取 CLI 版本。' }
    return { ...base, version, ...await check(path).catch((): ProbeState => ({ status: 'error', detail: '检测失败，请在终端核对工具状态。' })) }
  }
  const http = async (
    connector: 'jira' | 'slack', url: string | null, authorization: string | null,
    verified: (response: Response) => Promise<boolean>,
  ): Promise<ConnectorProbe> => {
    const base = { connector, tool: 'HTTP', path: null, version: null, installUrl: null }
    if (!url) return { ...base, status: 'unconfigured', detail: '请先保存 HTTP 配置。' }
    try {
      const response = await fetchImpl(url, {
        headers: { Accept: 'application/json', ...(authorization ? { Authorization: authorization } : {}) },
        redirect: 'error', signal: AbortSignal.timeout(5_000),
      })
      if (response.status === 403) return { ...base, status: 'permission_denied', detail: 'HTTP 403：请检查账号权限。' }
      if (response.status === 401 || (response.ok && !await verified(response))) {
        return { ...base, status: 'needs_login', detail: 'HTTP 身份验证未通过，请检查凭证。' }
      }
      return response.ok
        ? { ...base, status: 'ready', detail: 'HTTP 身份验证通过。' }
        : { ...base, status: 'error', detail: `HTTP ${response.status}` }
    } catch { return { ...base, status: 'error', detail: 'HTTP 检测失败，请检查地址和网络。' } }
  }
  const slackEndpoint = config.slack.endpointUrl?.replace(/\/+$/, '') ?? 'https://slack.com/api'
  return Promise.all([
    cli('github', 'gh', 'gh', 'https://cli.github.com/', async (path) =>
      run(path, ['auth', 'status', '--hostname', 'github.com', '--active']).then(
        (): ProbeState => ({ status: 'ready', detail: 'GitHub 登录正常；仓库权限以同步结果为准。' }),
        (error): ProbeState => error?.exitCode === 1 || error?.exitCode === 4
          ? { status: 'needs_login', detail: '请运行 gh auth login，并检查 GitHub 账号授权。' }
          : { status: 'error', detail: '无法检测 GitHub 登录状态。' },
      )),
    cli('jira', 'twg', 'twg', 'https://developer.atlassian.com/cloud/twg-cli/getting-started/installation/', async (path) => {
      const { stdout } = await run(path, ['doctor', '--output', 'json', '--output-summary', 'none'])
      const data = JSON.parse(stdout)?.data
      if (data?.connectivity?.ok === true) return { status: 'ready', detail: 'TWG 登录正常；Jira 定时同步使用 HTTP 配置。' }
      if (data?.connectivity?.attempted === false) return { status: 'needs_login', detail: 'TWG 未验证登录，请在终端检查登录配置。' }
      return { status: 'error', detail: 'TWG 无法验证账号连通性，请运行 twg doctor。' }
    }),
    http('jira', config.jira.baseUrl ? `${config.jira.baseUrl.replace(/\/+$/, '')}/rest/api/2/myself` : null,
      buildJiraAuthHeader(config.jira), async (response) => {
        const data = await response.json() as { accountId?: string; name?: string; key?: string } | null
        return Boolean(data?.accountId || data?.name || data?.key)
      }),
    http('slack', config.slack.token ? `${slackEndpoint}/auth.test` : null,
      config.slack.token ? `Bearer ${config.slack.token}` : null, async (response) =>
        (await response.json() as { ok?: boolean } | null)?.ok === true),
  ])
}
