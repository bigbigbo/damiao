import { pathToFileURL } from 'node:url'

const appId = process.env.DAMIAO_APP_ID ?? ''
const version = process.env.DAMIAO_APP_VERSION ?? ''
const dataDir = process.env.DAMIAO_APP_DATA_DIR ?? process.cwd()
const entryPath = process.env.DAMIAO_APP_ENTRY ?? ''
const permissions = JSON.parse(process.env.DAMIAO_APP_PERMISSIONS ?? '[]')

let stateWriteChain = Promise.resolve()

function enqueueWrite(task) {
  const next = stateWriteChain.then(task)
  stateWriteChain = next.catch(() => {})
  return next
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

  if (message.type === 'host_result' || message.type === 'gate_result' || message.type === 'storage_result') {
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

    const storage = (operation) => sendHostRpc({ type: 'storage_call', requestId, operation })
    const readState = () => storage({ type: 'readState' })
    const writeState = (value) => enqueueWrite(() => storage({ type: 'writeState', value: value ?? null }))
    const storageApi = Object.freeze({
      get: (key) => storage({ type: 'get', key: String(key) }),
      set: (key, value) => enqueueWrite(async () => {
        await storage({ type: 'set', key: String(key), value: value ?? null })
        return value
      }),
      delete: (key) => enqueueWrite(() => storage({ type: 'delete', key: String(key) })),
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
          const current = (await readState()) || {}
          const baseObj = current && typeof current === 'object' && !Array.isArray(current) ? current : {}
          const merged = mergeItemsByDedupeKey(baseObj[itemsField] || [], incomingItems, keyField)
          const next = { ...baseObj, [itemsField]: merged, updatedAt: new Date().toISOString() }
          return storage({ type: 'writeState', value: next })
        })
      },
      storage: storageApi,
      kv: storageApi,
      files: Object.freeze({
        readJson: (name) => storage({ type: 'readJson', name }),
        writeJson: (name, value) => enqueueWrite(() => storage({ type: 'writeJson', name, value })),
      }),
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
