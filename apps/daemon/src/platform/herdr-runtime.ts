import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, open, stat } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { HerdrRuntimeSnapshot } from '@damiao/contracts'
import { daemonAssets } from './assets.js'
import { normalizedExecutablePath } from './executable-path.js'
import { chmod, copyFile, mkdir, mkdtemp, rename, rm, writeFile } from './fenced-files.js'
import { sanitizeHerdrExcerpt } from './herdr-redaction.js'
import { readHerdrSettings, type HerdrSettings } from './herdr-settings.js'
import { HerdrCommandFailure, makeHerdrSocketClient, resolveHerdrSocketPath } from './herdr-socket-client.js'

const VERSION = '0.9.5'
// GitHub release tag v0.9.5, assets[].digest. The Unix assets are raw executables.
type ReleaseAsset = { name: string; sha256: string }
export const herdrReleaseAssets: Readonly<Record<string, ReleaseAsset>> = {
  'darwin-arm64': { name: 'herdr-macos-aarch64', sha256: 'fb77c2232a05a8035421382c894392f4174e4e38a18e48af3dd0290157c3a7e2' },
  'darwin-x64': { name: 'herdr-macos-x86_64', sha256: '5fb0a908ec7f6745e3e245738b06bfad56c46391c391ab3c0955fbead01f1369' },
  'linux-arm64': { name: 'herdr-linux-aarch64', sha256: '17d7536f2da50859523680ef279dffcac8e4a235f4e46fe8da6c2ec44141897c' },
  'linux-x64': { name: 'herdr-linux-x86_64', sha256: '14d9e8bc8b4a9e0118d77c32266f76d461f09b40342eb23752960bd89f59929d' },
  'win32-x64': { name: 'herdr-windows-x86_64.zip', sha256: 'd2c6c9c971c43a0bfdde8c692a9a1a7a45c3e4807cd01ae45662b4734fac1cbf' },
}
const license = fileURLToPath(new URL('herdr/LICENSE', daemonAssets))
const preservedEnv = new Set(['HERDR_BIN_PATH', 'HERDR_SOCKET_PATH'])

export function stripHerdrCallerContext(env: NodeJS.ProcessEnv) {
  for (const key of Object.keys(env)) {
    if (key.startsWith('HERDR_') && !preservedEnv.has(key)) delete env[key]
  }
}

export function buildHerdrExecEnv(source = process.env): NodeJS.ProcessEnv {
  const env = { ...source }
  stripHerdrCallerContext(env)
  env.PATH = normalizedExecutablePath(env.PATH ?? '/usr/bin:/bin')
  return env
}

async function executable(path: string) {
  try {
    await access(path, constants.X_OK)
    return (await stat(path)).isFile()
  } catch { return false }
}

type Binary = { path: string; source: NonNullable<HerdrRuntimeSnapshot['source']> }
async function findBinary(env: NodeJS.ProcessEnv, name: string, configured?: string | null, managed?: string): Promise<Binary | null> {
  const candidates: Binary[] = []
  for (const path of [env.HERDR_BIN_PATH, configured]) {
    if (path && isAbsolute(path)) candidates.push({ path, source: 'custom' })
  }
  for (const directory of (env.PATH ?? '').split(delimiter).filter(isAbsolute)) {
    candidates.push({ path: join(directory, name), source: 'system' })
  }
  if (managed) candidates.push({ path: managed, source: 'managed' })
  const matches = await Promise.all(candidates.map(({ path }) => executable(path)))
  return candidates[matches.indexOf(true)] ?? null
}

export async function findHerdrExecutable(env = buildHerdrExecEnv()) {
  return (await findBinary(env, process.platform === 'win32' ? 'herdr.exe' : 'herdr'))?.path ?? null
}

export const managedHerdrPath = (directory: string, platform: string = process.platform) =>
  join(directory, 'bin', platform === 'win32' ? 'herdr.exe' : 'herdr')

const maxReleaseBytes = 128 * 1024 * 1024

async function download(url: string, fetchRelease: typeof fetch): Promise<Uint8Array> {
  const response = await fetchRelease(url, { signal: AbortSignal.timeout(60_000) })
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`HTTP ${response.status}`)
  }
  const tooLarge = () => new HerdrCommandFailure('download_too_large', 'Herdr 安装包超过 128 MiB。')
  if (Number(response.headers.get('Content-Length')) > maxReleaseBytes) {
    await response.body.cancel().catch(() => {})
    throw tooLarge()
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return Buffer.concat(chunks, total)
      total += value.byteLength
      if (total > maxReleaseBytes) throw tooLarge()
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

async function extractWindows(archive: string, destination: string) {
  await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    'Expand-Archive -LiteralPath $env:DAMIAO_HERDR_ARCHIVE -DestinationPath $env:DAMIAO_HERDR_DEST -ErrorAction Stop'], {
    env: { ...process.env, DAMIAO_HERDR_ARCHIVE: archive, DAMIAO_HERDR_DEST: destination }, timeout: 30_000,
  })
}

type SpawnedServer = { detail(): string | Promise<string> }

async function spawnServer(binary: string, env: NodeJS.ProcessEnv, directory: string): Promise<SpawnedServer> {
  const logDir = join(directory, 'herdr-runtime')
  await mkdir(logDir, { recursive: true, mode: 0o700 })
  const endpoint = createHash('sha256').update(env.HERDR_SOCKET_PATH!).digest('hex').slice(0, 12)
  const path = join(logDir, `startup-${endpoint}.log`)
  const stderr = await open(path, constants.O_CREAT | constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600)
  let errorMessage = ''
  try {
    const child = spawn(binary, ['server'], { env, detached: true, windowsHide: true, stdio: ['ignore', 'ignore', stderr.fd] })
    child.on('error', (error) => { errorMessage = error.message })
    child.unref()
  } finally {
    await stderr.close()
  }
  return {
    async detail() {
      const log = await open(path, 'r')
      try {
        const buffer = Buffer.alloc(8192)
        const { size } = await log.stat()
        const { bytesRead } = await log.read(buffer, 0, buffer.length, Math.max(0, size - buffer.length))
        return sanitizeHerdrExcerpt(errorMessage || buffer.toString('utf8', 0, bytesRead), { maxLines: 8, maxBytes: 1200 })
      } finally { await log.close() }
    },
  }
}

type RuntimeOptions = {
  platform?: string; arch?: string; env?: () => NodeJS.ProcessEnv
  asset?: ReleaseAsset; download?: (url: string) => Promise<Uint8Array>; extract?: typeof extractWindows
  fetchRelease?: typeof fetch
  spawnServer?: (binary: string, env: NodeJS.ProcessEnv, directory: string) => SpawnedServer | Promise<SpawnedServer>
  startupMs?: number
}

type Binding = { settings: HerdrSettings; env: NodeJS.ProcessEnv }
const absent = (error: unknown) => error instanceof HerdrCommandFailure && error.code === 'server_not_running'

export function makeHerdrRuntime(directory: string, options: RuntimeOptions = {}) {
  const platform = options.platform ?? process.platform
  const windows = platform === 'win32'
  const name = windows ? 'herdr.exe' : 'herdr'
  const bin = join(directory, 'bin')
  const managed = managedHerdrPath(directory, platform)
  const context = new AsyncLocalStorage<Binding>()
  const starting = new Map<string, Promise<void>>()
  let installing: Promise<void> | undefined

  async function withEndpoint<T>(run: (binding: Binding) => Promise<T>): Promise<T> {
    const current = context.getStore()
    if (current) return run(current)
    const settings = await readHerdrSettings(directory)
    const env = options.env ? { ...options.env() } : buildHerdrExecEnv()
    stripHerdrCallerContext(env)
    if (settings.socketMode === 'isolated') {
      env.XDG_CONFIG_HOME = join(directory, 'herdr-runtime', 'config')
      env.XDG_STATE_HOME = join(directory, 'herdr-runtime', 'state')
      delete env.HERDR_SOCKET_PATH
    }
    // Bind CLI and RPC to the same endpoint even when run from a pane.
    env.HERDR_SOCKET_PATH = resolveHerdrSocketPath(env, platform)
    const binding = { settings, env }
    return context.run(binding, () => run(binding))
  }

  function install(): Promise<void> {
    return installing ??= installPinned().finally(() => { installing = undefined })
  }

  async function installPinned() {
    const asset = options.asset ?? herdrReleaseAssets[`${platform}-${options.arch ?? process.arch}`]
    if (!asset) throw new HerdrCommandFailure('unsupported_platform', '当前平台没有可安装的托管 Herdr。')
    let bytes: Uint8Array
    try {
      const url = `https://github.com/herdrdev/herdr/releases/download/v${VERSION}/${asset.name}`
      bytes = await (options.download ? options.download(url) : download(url, options.fetchRelease ?? fetch))
    } catch (error) {
      if (error instanceof HerdrCommandFailure) throw error
      throw new HerdrCommandFailure('download_failed', '无法下载托管 Herdr，请检查网络连接后重试。')
    }
    if (createHash('sha256').update(bytes).digest('hex') !== asset.sha256) {
      throw new HerdrCommandFailure('checksum_mismatch', 'Herdr 安装包 SHA-256 校验失败。')
    }
    await mkdir(bin, { recursive: true, mode: 0o700 })
    const temp = await mkdtemp(join(bin, '.herdr-'))
    try {
      const payload = join(temp, 'payload')
      await mkdir(payload)
      const binary = join(payload, name)
      if (asset.name.endsWith('.zip')) {
        const archive = join(temp, 'herdr.zip')
        await writeFile(archive, bytes)
        await (options.extract ?? extractWindows)(archive, payload)
      } else {
        await writeFile(binary, bytes, { mode: 0o755 })
      }
      if (!windows) await chmod(binary, 0o755)
      if (!(await executable(binary))) throw new HerdrCommandFailure('invalid_asset', '安装包内缺少 Herdr 可执行文件。')
      await copyFile(license, join(payload, 'LICENSE'))
      if (windows) {
        // The pinned Windows asset ships its ConPTY runtime and notices beside herdr.exe.
        for (const sidecar of ['THIRD-PARTY-NOTICES', 'conpty']) {
          const destination = join(bin, sidecar)
          try {
            await stat(destination)
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
            await rename(join(payload, sidecar), destination)
          }
        }
      }
      const notices = join(bin, 'herdr-license')
      await mkdir(notices, { recursive: true })
      await rename(join(payload, 'LICENSE'), join(notices, 'LICENSE'))
      await rename(binary, managed)
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  }

  function resolveBinary({ settings, env }: Binding) {
    return findBinary(env, name, settings.binaryPath, managed)
  }

  async function ensure(force = false, installManaged = false) {
    return withEndpoint(async (binding) => {
      if (installManaged) await install()
      const { env, settings } = binding
      const endpoint = env.HERDR_SOCKET_PATH!
      const socket = makeHerdrSocketClient(() => resolveHerdrSocketPath(env, platform), platform)
      const ping = async (timeoutMs = 300) => {
        try {
          const reply = await socket.request('ping', {}, { timeoutMs })
          if (reply.type !== 'pong') throw new HerdrCommandFailure('invalid_response')
          return true
        } catch (error) {
          if (absent(error)) return false
          throw error
        }
      }
      if (await ping()) return
      if (!force && !settings.autoStartServer) throw new HerdrCommandFailure('server_not_running', 'Herdr 自动启动已关闭。')
      const current = starting.get(endpoint)
      if (current) return current
      const task = (async () => {
        await delay(75)
        if (await ping()) return
        let binary = await resolveBinary(binding)
        if (!binary) {
          await install()
          binary = await resolveBinary(binding)
        }
        if (!binary) throw new HerdrCommandFailure('absent', '找不到 Herdr 可执行文件。')
        if (await ping()) return
        const server = await (options.spawnServer ?? spawnServer)(binary.path, env, directory)
        const until = Date.now() + (options.startupMs ?? 5_000)
        while (Date.now() < until) {
          try {
            if (await ping(Math.min(300, until - Date.now()))) return
          } catch (error) {
            if (!(error instanceof HerdrCommandFailure) || !['timeout', 'unexpected_eof'].includes(error.code)) throw error
          }
          if (Date.now() < until) await delay(Math.min(100, until - Date.now()))
        }
        throw new HerdrCommandFailure('startup_failed', await server.detail() || 'Herdr 服务在 5 秒内未就绪。')
      })().finally(() => starting.delete(endpoint))
      starting.set(endpoint, task)
      await task
    })
  }

  return { withEndpoint, resolveBinary, ensure }
}

export type HerdrRuntime = ReturnType<typeof makeHerdrRuntime>
