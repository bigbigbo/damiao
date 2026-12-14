import { randomUUID } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const appId = process.env.DAMIAO_APP_ID ?? ''
const version = process.env.DAMIAO_APP_VERSION ?? ''
const dataDir = process.env.DAMIAO_APP_DATA_DIR ?? process.cwd()
const entryPath = process.env.DAMIAO_APP_ENTRY ?? ''
const permissions = JSON.parse(process.env.DAMIAO_APP_PERMISSIONS ?? '[]')

const stateFile = join(dataDir, 'app-state.json')
const kvFile = join(dataDir, 'kv-store.json')
let stateWriteChain = Promise.resolve()

function enqueueWrite(task) {
  const next = stateWriteChain.then(task)
  stateWriteChain = next.catch(() => {})
  return next
}

async function readJsonFile(filePath, fallback) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'))
  } catch (error) {
    if (error && error.code === 'ENOENT') return fallback
    throw error
  }
}

async function atomicWriteJsonFile(filePath, value) {
  const tempPath = `${filePath}.${randomUUID()}.tmp`
  try {
    await writeFile(tempPath, JSON.stringify(value, null, 2), { mode: 0o600 })
    await rename(tempPath, filePath)
  } finally {
    await rm(tempPath, { force: true }).catch(() => {})
  }
}

function mergeItemsByDedupeKey(existingItems, incomingItems, dedupeKeyField = 'id') {
  const keyName = String(dedupeKeyField || 'id')
  const map = new Map()
  const anonymous = []
  const ingest = (list) => {
    if (!Array.isArray(list)) return
    for (const item of list) {
      if (item && typeof item === 'object' && !Array.isArray(item) && item[keyName] !== undefined && item[keyName] !== null) {
        const k = String(item[keyName])
        const prev = map.get(k)
        map.set(k, prev ? { ...prev, ...item } : item)
      } else {
        anonymous.push(item)
      }
    }
  }
  ingest(existingItems)
  ingest(incomingItems)
  return [...map.values(), ...anonymous]
}

const storageApi = Object.freeze({
  async get(key) {
    const map = await readJsonFile(kvFile, {})
    return Object.prototype.hasOwnProperty.call(map, String(key)) ? map[String(key)] : null
  },
  set(key, value) {
    return enqueueWrite(async () => {
      const map = await readJsonFile(kvFile, {})
      map[String(key)] = value === undefined ? null : value
      await atomicWriteJsonFile(kvFile, map)
      return value
    })
  },
  delete(key) {
    return enqueueWrite(async () => {
      const map = await readJsonFile(kvFile, {})
      const existed = Object.prototype.hasOwnProperty.call(map, String(key))
      delete map[String(key)]
      await atomicWriteJsonFile(kvFile, map)
      return existed
    })
  },
})

function send(message) {
  if (typeof process.send === 'function' && process.connected) {
    process.send(message)
  }
}

process.on('uncaughtException', (error) => {
  send({
    type: 'fatal',
    message: error instanceof Error ? error.message : String(error),
  })
  process.exit(1)
})

process.on('unhandledRejection', (reason) => {
  send({
    type: 'fatal',
    message: reason instanceof Error ? reason.message : String(reason),
  })
  process.exit(1)
})

let callCounter = 0
const pendingHostCalls = new Map()

function sendHostRpc(payload) {
  const callId = `host-${++callCounter}`
  return new Promise((resolve, reject) => {
    pendingHostCalls.set(callId, { resolve, reject })
    send({ ...payload, callId })
  })
}

let handler = null

async function boot() {
  try {
    if (!entryPath) {
      throw new Error('Missing DAMIAO_APP_ENTRY')
    }
    const mod = await import(pathToFileURL(entryPath).href)
    const candidate = typeof mod.default === 'function'
      ? mod.default
      : typeof mod.handle === 'function'
        ? mod.handle
        : null
    if (!candidate) {
      throw new Error('Mini-App serverEntry must export a default or named handle(req, ctx) function')
    }
    handler = candidate
    send({ type: 'ready' })
  } catch (error) {
    send({
      type: 'startup_error',
      message: error instanceof Error ? error.message : String(error),
    })
    process.exit(1)
  }
}

process.on('message', async (message) => {
  if (!message || typeof message !== 'object') return

  if (message.type === 'host_result' || message.type === 'gate_result') {
    const waiter = pendingHostCalls.get(message.callId)
    if (!waiter) return
    pendingHostCalls.delete(message.callId)
    if (message.ok) {
      waiter.resolve(message.type === 'gate_result' ? message.pending : message.result)
    } else {
      waiter.reject(new Error(message.error || 'Host IPC call rejected'))
    }
    return
  }

  if (message.type === 'request') {
    const requestId = message.id
    if (!handler) {
      send({ type: 'response', id: requestId, ok: false, error: 'Worker handler is not initialized' })
      return
    }

    const readState = () => readJsonFile(stateFile, null)
    const writeState = (nextState) => enqueueWrite(async () => {
      const normalized = nextState === undefined ? null : nextState
      await atomicWriteJsonFile(stateFile, normalized)
      return normalized
    })

    const ctx = Object.freeze({
      appId,
      version,
      dataDir,
      permissions: Object.freeze([...permissions]),
      readState,
      writeState,
      getState: readState,
      setState: writeState,
      mergeItemsByDedupeKey,
      upsertStateItems(incomingItems, options = {}) {
        const keyField = options.dedupeKeyField || 'id'
        const itemsField = options.itemsField || 'items'
        return enqueueWrite(async () => {
          const current = (await readJsonFile(stateFile, null)) || {}
          const baseObj = current && typeof current === 'object' && !Array.isArray(current) ? current : {}
          const merged = mergeItemsByDedupeKey(baseObj[itemsField] || [], incomingItems, keyField)
          const next = { ...baseObj, [itemsField]: merged, updatedAt: new Date().toISOString() }
          await atomicWriteJsonFile(stateFile, next)
          return next
        })
      },
      storage: storageApi,
      kv: storageApi,
      callHost(capability, params = null) {
        return sendHostRpc({
          type: 'host_call',
          requestId,
          capability: String(capability),
          params,
        })
      },
      requestExternalWrite(proposal = {}) {
        return sendHostRpc({
          type: 'gate_request',
          requestId,
          proposal,
        })
      },
    })

    try {
      const result = await handler(message.req, ctx)
      if (result && typeof result === 'object' && 'status' in result && 'body' in result) {
        send({
          type: 'response',
          id: requestId,
          ok: true,
          status: typeof result.status === 'number' ? result.status : 200,
          body: result.body === undefined ? null : result.body,
        })
      } else {
        send({
          type: 'response',
          id: requestId,
          ok: true,
          status: 200,
          body: result === undefined ? null : result,
        })
      }
    } catch (error) {
      send({
        type: 'response',
        id: requestId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
})

void boot()
