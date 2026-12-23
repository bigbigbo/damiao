import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { JsonValue, ValidationError, type JsonValue as Json } from '@damiao/contracts'
import { Schema } from 'effect'

const Key = Schema.String
const File = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,122}\.json$/))
const operation = Schema.Union([
  Schema.Struct({ type: Schema.Literal('readState') }),
  Schema.Struct({ type: Schema.Literal('writeState'), value: JsonValue }),
  Schema.Struct({ type: Schema.Literal('get'), key: Key }),
  Schema.Struct({ type: Schema.Literal('set'), key: Key, value: JsonValue }),
  Schema.Struct({ type: Schema.Literal('delete'), key: Key }),
  Schema.Struct({ type: Schema.Literal('readJson'), name: File }),
  Schema.Struct({ type: Schema.Literal('writeJson'), name: File, value: JsonValue }),
])

export const decodeStorageOperation = Schema.decodeUnknownSync(operation, { onExcessProperty: 'error' })

function readJson(path: string): Json {
  let fd: number
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  try {
    if (!fstatSync(fd).isFile()) throw new ValidationError({ message: 'Mini-App storage requires a regular JSON file.' })
    return JSON.parse(readFileSync(fd, 'utf8')) as Json
  } finally { closeSync(fd) }
}

function writeJson(path: string, value: Json): Json {
  const tmp = `${path}.${randomUUID()}.tmp`
  const fd = openSync(tmp, 'wx', 0o600)
  try {
    try { writeFileSync(fd, JSON.stringify(value, null, 2)) } finally { closeSync(fd) }
    renameSync(tmp, path)
  } finally { rmSync(tmp, { force: true }) }
  return value
}

/** Call only inside the host write fence, including the directory check and final rename. */
export function applyStorageOperation(directory: string, input: typeof operation.Type): Json {
  if (realpathSync(directory) !== directory) throw new ValidationError({ message: 'Invalid Mini-App data directory.' })
  const state = join(directory, 'app-state.json')
  if (input.type === 'readState') return readJson(state)
  if (input.type === 'writeState') return writeJson(state, input.value)
  if (input.type === 'readJson' || input.type === 'writeJson') {
    if (['app-state.json', 'kv-store.json'].includes(input.name.toLowerCase())) {
      throw new ValidationError({ message: 'Use the state or key/value API for reserved files.' })
    }
    const path = join(directory, input.name)
    return input.type === 'readJson' ? readJson(path) : writeJson(path, input.value)
  }

  const path = join(directory, 'kv-store.json')
  const value = readJson(path)
  const map = value && typeof value === 'object' && !Array.isArray(value) ? { ...value as Record<string, Json> } : {}
  const existed = Object.hasOwn(map, input.key)
  if (input.type === 'get') return existed ? map[input.key]! : null
  if (input.type === 'set') {
    writeJson(path, { ...map, [input.key]: input.value })
    return input.value
  }
  delete map[input.key]
  writeJson(path, map)
  return existed
}
