import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { Effect, Schema } from 'effect'
import { HERDR_KEY_PATTERN, HerdrCommandFailure, type HerdrGateway } from '../../platform/herdr-gateway.js'
import { redactHerdrText, sanitizeHerdrExcerpt, stripAnsi } from '../../platform/herdr-redaction.js'
import type { Connection, SqliteStore } from '../../platform/sqlite-store.js'
import type { WorkerRow } from './herdr-ledger.js'
import { sendPrompt, type DispatchPrompt } from './herdr-send-prompt.js'

type Gateway = HerdrGateway['Service']
export type LiveHerdrAgent = Awaited<ReturnType<Gateway['getAgent']>>
export type ReadGates = Map<string, { live: LiveHerdrAgent; screenToken: string }>
type Identity = Pick<WorkerRow, 'paneId' | 'agentName' | 'terminalId' | 'agentSessionId' | 'origin'>

export function matchesHerdrWorker(worker: Identity, agent: Pick<LiveHerdrAgent, 'paneId' | 'name'> & Partial<Pick<LiveHerdrAgent, 'terminalId' | 'agentSessionId'>>) {
  return agent.paneId === worker.paneId && (agent.name === worker.agentName || (worker.origin === 'adopted' && agent.name === null && worker.agentName === agent.paneId)) && Boolean(agent.terminalId)
    && (!worker.terminalId || worker.terminalId === agent.terminalId)
    && (!worker.agentSessionId || worker.agentSessionId === agent.agentSessionId)
}

export async function verifyHerdrWorker(gateway: Gateway, worker: WorkerRow, signal?: AbortSignal, expected?: LiveHerdrAgent) {
  if (!worker.paneId || !worker.terminalId || worker.state === 'exited') throw new HerdrCommandFailure('worker_exited')
  const live = await gateway.getAgent(worker.paneId, signal)
  if (!matchesHerdrWorker(worker, live)) throw new HerdrCommandFailure('worker_exited', 'Herdr 工位身份已变化。')
  if (expected && !isDeepStrictEqual(expected, live)) throw new HerdrCommandFailure('rejected', '工位状态已变化，请重新读取。')
  return live
}

export function dispatchWithFence<A>(store: SqliteStore['Service'], fence: (db: Connection) => void, send: () => Promise<A>, signal?: AbortSignal) {
  return Effect.runPromise(store.read((db) => {
    // Initiate the gateway call with the fence still held, without awaiting I/O in SQLite.
    signal?.throwIfAborted()
    fence(db)
    return { pending: send() }
  })).then(({ pending }) => pending)
}

const amount = String.raw`\d+(?:\.\d+)?`
const duration = `${amount}[ \t]*(?:ms|h|m|s)`
const elapsed = new RegExp(`^${duration}(?:[ \t]+${duration}){0,3}$`, 'u')
const clock = /^\d{2}:[0-5]\d:[0-5]\d$/u
const counter = new RegExp(`^${amount}(?:[kKmMbB]?[ \t]+tok(?:ens?)?|[ \t]*[KMGT]i?B|[ \t]*%)$`, 'u')
const sessionUsage = new RegExp(`^(Session:[ \t]+)${amount}([ \t]+AIC[ \t]+used)$`, 'u')
const spinner = /^[ \t]*[\u2801-\u28ff](?:[ \t]+|$)/u
const focus = /^[ \t]*[>❯›▶][ \t]*/u
const optionPrefix = /^[ \t]*(?:\d+、[ \t]*|(?:\d+[.):]|[A-Za-z][.)]|\((?:\d+|[A-Za-z])\)|\[[^\]\r\n]{1,2}\]|[-+*●○◉◌◯◦•✓✔✗✕☑☐→▸▹◆◇])[ \t]+)/u
const separator = /((?<!\S)[·|](?!\S))/u
const reading = '\0' // Not present in ANSI-stripped screen text.
const isTime = (value: string) => value.length <= 128 && (elapsed.test(value) || clock.test(value))
const isReading = (field: string) => field.length <= 128 && field.split(',').every((part) => {
  const value = part.trim()
  return isTime(value) || counter.test(value)
})
function normalizeField(field: string, counters = true) {
  const value = field.trim()
  if (value.length > 128) return field
  if (counters ? isReading(value) : isTime(value)) return reading
  const usage = sessionUsage.exec(value)
  return usage ? `${usage[1]}${reading}${usage[2]}` : field
}
function normalizeHerdrScreenLine(raw: string): string {
  const line = raw.trimEnd()
  const body = line.replace(spinner, '')
  const decoration = body === line ? '' : '\x01'
  const focused = focus.exec(body)?.[0] ?? ''
  const option = focused + (optionPrefix.exec(body.slice(focused.length))?.[0] ?? '')
  if (option) {
    // Inside a menu label, only a padded right-hand time column is telemetry.
    const label = body.slice(option.length)
    if (/[·|…]|\.\.\./u.test(label)) return line
    const columns = label.split(/([ \t]{2,}|\t)/u)
    const last = columns.at(-1)!
    return !decoration && columns.length > 2 && !isReading(label) && isTime(last)
      ? option + columns.slice(0, -2).join('') + reading : line
  }
  const fields = body.split(separator)
  if (fields.length >= 5 && body.trimStart().startsWith('|') && body.endsWith('|')) return decoration + body
  return decoration + fields.map((field, index) => {
    if (index % 2) return field
    if (index || decoration || fields.length === 1) return normalizeField(field)
    // A middle dot can introduce a timed status, but a pipe can introduce a data column.
    return fields[1] === '·' && !body.includes('|') ? normalizeField(field, false) : field
  }).join('')
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
export function herdrScreenFingerprints(raw: string) {
  const rows = stripAnsi(raw).split('\n')
  const last = rows.findLastIndex((line) => Boolean(line.trim()))
  const circle = /^[ \t]*[○●◉◌◯◦•][ \t]+/u
  if (circle.test(rows[last] ?? '') && !rows.slice(0, last).some((line) => circle.test(line.replace(focus, '')))) {
    const end = rows.findLastIndex((line, i) => i < last && Boolean(line.trim()))
    const numbered = /^[ \t]*(?:[>❯›▶][ \t]*)?\d+(?:[.):][ \t]+|、[ \t]*)\S/u
    if (end > 0 && numbered.test(rows[end - 1]) && numbered.test(rows[end])) {
      const [head, mark, field] = rows[last].split(/((?<!\.)\.{3}|…|(?<!\S)[·|])(?=[ \t])/u, 3)
      if (mark !== '|' && field && isTime(field.trim())) {
        rows[last] = head + mark + reading + rows[last].slice(head.length + mark.length + field.length)
      }
    }
  }
  const lines = rows.map(normalizeHerdrScreenLine)
  return {
    screenToken: hash(lines.join('\n').trimEnd()),
    blockHash: hash(lines.slice(-40).map((line) => line.replace(/[ \t]+/g, ' ')).join('\n').trimEnd()),
  }
}

export async function readHerdrWorker(gateway: Gateway, worker: WorkerRow, lines: number, signal?: AbortSignal, gates?: ReadGates) {
  gates?.delete(worker.id)
  const before = await verifyHerdrWorker(gateway, worker, signal)
  const [visible, recent] = await Promise.all([gateway.readVisiblePane(before.paneId, 60, signal), gateway.readPane(before.paneId, lines, signal)])
  const live = await verifyHerdrWorker(gateway, worker, signal, before)
  const screen = { ...herdrScreenFingerprints(visible), visible: sanitizeHerdrExcerpt(visible, { maxLines: 60, maxBytes: 6000 }),
    recent: sanitizeHerdrExcerpt(recent, { maxLines: lines, maxBytes: 8000 }) }
  gates?.set(worker.id, { live, screenToken: screen.screenToken })
  return screen
}

const within = (root: string, path: string) => {
  const distance = relative(root, path)
  return distance !== '..' && !distance.startsWith(`..${sep}`) && !isAbsolute(distance)
}

async function canonicalRoots(roots: readonly string[]) {
  return (await Promise.all(roots.map((root) => realpath(root).catch(() => null)))).filter((root) => root !== null)
}

export async function authorizedHerdrDirectory(directory: string, roots: readonly string[], cwd: string | null) {
  if (!cwd || !isAbsolute(cwd)) return false
  const [home, path, allowed] = await Promise.all([realpath(directory), realpath(cwd), canonicalRoots(roots)]).catch(() => [])
  return Boolean(home && path && !within(home, path) && allowed?.some((root) => within(root, path)))
}

export async function readHerdrFile(directory: string, roots: readonly string[], input: string) {
  const forbidden = () => new HerdrCommandFailure('forbidden_path', '文件须位于会话授权目录内。')
  if (!isAbsolute(input)) throw forbidden()
  const [path, home, allowed] = await Promise.all([realpath(input), realpath(directory), canonicalRoots(roots)])
  const artifactRoot = join(home, 'artifacts')
  const artifact = within(artifactRoot, path)
  const envFile = (file: string) => file.split(sep).some((part) => part.startsWith('.env'))
  if (envFile(path) || envFile(input) || (!artifact && (within(home, path) || !allowed.some((root) => within(root, path))))) throw forbidden()
  const limit = 64 * 1024
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!(await file.stat()).isFile() || await realpath(path) !== path) throw forbidden()
    const bytes = Buffer.alloc(limit)
    const { bytesRead } = await file.read(bytes, 0, limit, 0)
    return redactHerdrText(bytes.toString('utf8', 0, bytesRead))
  } finally { await file.close() }
}

export const nonblankHerdrText = Schema.String.check(Schema.makeFilter((text) => text.trim().length > 0 && !text.includes('\0')))
export const herdrInput = [
  Schema.Struct({ keys: Schema.Array(Schema.String.check(Schema.isPattern(HERDR_KEY_PATTERN))).check(Schema.isMinLength(1), Schema.isMaxLength(16)) }),
  Schema.Struct({ text: nonblankHerdrText, submit: Schema.optionalKey(Schema.Boolean) }),
] as const
export type HerdrInput = (typeof herdrInput)[number]['Type']

export function sendHerdrInput(gateway: Gateway, paneId: string, input: HerdrInput, signal?: AbortSignal) {
  return gateway.sendPaneInput(paneId, 'keys' in input ? { keys: input.keys }
    : { text: input.text, keys: input.submit === false ? undefined : ['Enter'] }, signal)
}

export function promptHerdrWorker(gateway: Gateway, live: LiveHerdrAgent, text: string, signal?: AbortSignal, dispatch?: DispatchPrompt) {
  return sendPrompt(gateway, live.paneId, text, signal, live.status !== 'working', dispatch)
}

export function herdrPromptState(before: LiveHerdrAgent, after: LiveHerdrAgent) {
  if (after.status === 'working') return 'working'
  if (after.status === 'blocked') return 'needs_input'
  if (['idle', 'done'].includes(after.status) && (
    (after.completionSeq !== null && (before.completionSeq === null || after.completionSeq > before.completionSeq))
    || (after.status === 'done' && before.status !== 'done')
  )) return 'completed'
  return null
}
