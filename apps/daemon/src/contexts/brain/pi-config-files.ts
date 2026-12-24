import { randomUUID } from 'node:crypto'
import fs, {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  renameSync, rmSync, writeFileSync, type Stats,
} from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ConflictError } from '@damiao/contracts'
import { Schema } from 'effect'
import lockfile from 'proper-lockfile'
import { Compile } from 'typebox/compile'
import type { AgentHomeLock } from '../../platform/agent-home-lock.js'

export type JsonObject = Record<string, unknown>
export type ModelsFile = JsonObject & { providers: Record<string, JsonObject> }

const AuthEntry = Schema.Union([
  Schema.Struct({
    type: Schema.Literal('api_key'), key: Schema.optionalKey(Schema.String),
    env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
  Schema.Struct({
    type: Schema.Literal('oauth'), access: Schema.String, refresh: Schema.String, expires: Schema.Finite,
  }),
])
export type AuthFile = Record<string, typeof AuthEntry.Type & JsonObject>
const isAuthFile = Schema.is(Schema.Record(Schema.String, AuthEntry))
// Use the pinned SDK's published configuration schema, without projecting away unknown fields.
const sdkRoot = resolve(dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))), '..')
const modelsSchema = Compile(JSON.parse(readFileSync(resolve(sdkRoot, 'schemas/models.schema.json'), 'utf8')))

export function configConflict(file: 'models.json' | 'auth.json' | 'pending-relay-tx.json') {
  return new ConflictError({ message: `${file} 无法安全读取或校验，请先修复该文件。` })
}

const revisionOf = (info: Stats) => `${info.ino}:${info.mtimeMs}:${info.size}`

export function configFileRevision(path: string, file: 'models.json' | 'auth.json'): string {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return ''
  if (!info.isFile()) throw configConflict(file)
  return revisionOf(info)
}

function readSecureFile(path: string) {
  let fd: number
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { raw: null, revision: '' }
    throw error
  }
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) throw new Error('Expected a regular configuration file')
    return {
      raw: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(fd)),
      revision: revisionOf(info),
    }
  } finally { closeSync(fd) }
}

export const readSecureText = (path: string) => readSecureFile(path).raw

const stripBom = (contents: string) => contents.replace(/^\uFEFF/, '')

function parseJsonc(contents: string): unknown {
  const withoutComments = contents.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    (token) => token[0] === '"' ? token : ' ')
  return JSON.parse(withoutComments.replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (token, tail, offset: number) => {
    if (tail === undefined) return token
    let previous = offset - 1
    while (previous >= 0 && /\s/.test(withoutComments[previous]!)) previous--
    return previous < 0 || /[[{,:]/.test(withoutComments[previous]!) ? token : tail
  }))
}

function validatedModels(parsed: unknown): ModelsFile {
  if (!modelsSchema.Check(parsed)) throw configConflict('models.json')
  return parsed as ModelsFile
}

export function parseModels(contents: string | null): ModelsFile {
  return contents === null ? { providers: {} } : validatedModels(JSON.parse(stripBom(contents)))
}

export function parseModelsForDisplay(contents: string | null): { models: ModelsFile; writable: boolean } {
  try { return { models: parseModels(contents), writable: true } }
  catch (error) {
    if (!(error instanceof SyntaxError) || contents === null) throw error
    return { models: validatedModels(parseJsonc(stripBom(contents))), writable: false }
  }
}

export function parseAuth(contents: string | null): AuthFile {
  if (contents === null) return {}
  const parsed = JSON.parse(stripBom(contents)) as unknown
  if (!isAuthFile(parsed)) throw configConflict('auth.json')
  return parsed
}

export function readConfig<A>(path: string, file: 'models.json' | 'auth.json', parse: (raw: string | null) => A) {
  try {
    const file = readSecureFile(path)
    return { ...file, data: parse(file.raw) }
  } catch { throw configConflict(file) }
}

export const configJson = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`

export function writeSecureText(path: string, contents: string | null): string {
  let revision = ''
  if (contents === null) {
    rmSync(path, { force: true })
  } else {
    const temporary = `${path}.${randomUUID()}.tmp`
    const fd = openSync(temporary, 'wx', 0o600)
    try {
      try {
        fchmodSync(fd, 0o600)
        writeFileSync(fd, contents)
        fsyncSync(fd)
        revision = revisionOf(fstatSync(fd))
      } finally { closeSync(fd) }
      renameSync(temporary, path)
    } finally { rmSync(temporary, { force: true }) }
  }
  const directory = openSync(dirname(path), constants.O_RDONLY)
  try { fsyncSync(directory) }
  finally { closeSync(directory) }
  return revision
}

export function lockPiConfig(path: string, fence: AgentHomeLock['Service']) {
  const lockPath = `${path}.lock`
  let compromised = false
  let descriptor: number | undefined
  let owner: Stats | undefined
  const ownsLock = () => {
    const current = lstatSync(lockPath, { throwIfNoEntry: false })
    return current !== undefined && owner?.ino === current.ino && owner.dev === current.dev
  }
  const lost = () => new ConflictError({ message: 'Pi 共享配置锁已丢失，请重试。' })
  return fence.commit(() => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const lockFs = {
      ...fs,
      mkdirSync: ((...args: Parameters<typeof fs.mkdirSync>) => {
        const result = fs.mkdirSync(...args)
        owner = lstatSync(lockPath)
        return result
      }) as typeof fs.mkdirSync,
      utimesSync: (...args: Parameters<typeof fs.utimesSync>) => {
        if (owner && !ownsLock()) throw lost()
        fs.utimesSync(...args)
      },
      // Protect successor locks from both unlock and proper-lockfile's exit handler.
      rmdirSync: (...args: Parameters<typeof fs.rmdirSync>) => {
        if (!owner || ownsLock()) fs.rmdirSync(...args)
      },
    }
    let unlock: () => void
    try {
      unlock = lockfile.lockSync(path, { realpath: false, fs: lockFs, onCompromised: () => { compromised = true } })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ELOCKED') throw error
      throw new ConflictError({ message: 'Pi 正在更新共享配置，请稍后重试。' })
    }
    try { descriptor = openSync(lockPath, constants.O_RDONLY | constants.O_NOFOLLOW) }
    catch (error) { unlock(); throw error }
    return {
      check() {
        if (compromised || !ownsLock()) throw lost()
      },
      release() {
        try { if (!compromised) unlock() }
        finally { if (descriptor !== undefined) closeSync(descriptor) }
      },
    }
  })
}
