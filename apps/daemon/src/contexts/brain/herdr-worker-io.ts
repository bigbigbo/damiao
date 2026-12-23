import { createHash } from 'node:crypto'
import { Schema } from 'effect'
import { HERDR_KEY_PATTERN, HerdrCommandFailure, type HerdrGateway } from '../../platform/herdr-gateway.js'
import { sanitizeHerdrExcerpt, stripAnsi } from '../../platform/herdr-redaction.js'
import type { WorkerRow } from './herdr-ledger.js'
import { sendPrompt, type DispatchPrompt } from './herdr-send-prompt.js'

type Gateway = HerdrGateway['Service']
export type LiveHerdrAgent = Awaited<ReturnType<Gateway['getAgent']>>
type Identity = Pick<WorkerRow, 'paneId' | 'agentName' | 'terminalId' | 'agentSessionId' | 'origin'>

export function matchesHerdrWorker(worker: Identity, agent: Pick<LiveHerdrAgent, 'paneId' | 'name'> & Partial<Pick<LiveHerdrAgent, 'terminalId' | 'agentSessionId'>>) {
  return agent.paneId === worker.paneId && (agent.name === worker.agentName || (worker.origin === 'adopted' && agent.name === null && worker.agentName === agent.paneId)) && Boolean(agent.terminalId)
    && (!worker.terminalId || worker.terminalId === agent.terminalId)
    && (!worker.agentSessionId || worker.agentSessionId === agent.agentSessionId)
}

export async function verifyHerdrWorker(gateway: Gateway, worker: WorkerRow, signal?: AbortSignal) {
  if (!worker.paneId || !worker.terminalId || worker.state === 'exited') throw new HerdrCommandFailure('worker_exited')
  const live = await gateway.getAgent(worker.paneId, signal)
  if (!matchesHerdrWorker(worker, live)) throw new HerdrCommandFailure('worker_exited', 'Herdr 工位身份已变化。')
  return live
}

const amount = String.raw`\d+(?:\.\d+)?`
const duration = `${amount}[ \t]*(?:ms|h|m|s)`
const elapsed = new RegExp(`^${duration}(?:[ \t]+${duration}){0,3}$`, 'u')
const clock = /^\d{2}:[0-5]\d:[0-5]\d$/u
const counter = new RegExp(`^${amount}(?:[kKmMbB]?[ \t]+tok(?:ens?)?|[ \t]*[KMGT]i?B|[ \t]*%)$`, 'u')
const sessionUsage = new RegExp(`^(Session:[ \t]+)${amount}([ \t]+AIC[ \t]+used)$`, 'u')
const spinner = /^[ \t]*[\u2801-\u28ff](?:[ \t]+|$)/u
const optionPrefix = /^[ \t]*(?:[>❯›▶][ \t]*)?(?:\d+[.):]|[A-Za-z][.)]|\[[ A-Za-z0-9]\]|[-+*])[ \t]+|^[ \t]*[>❯›▶][ \t]*/u
const separator = /((?<!\S)[·|](?!\S))/u
const reading = '\0' // Not present in ANSI-stripped screen text.
const isTime = (value: string) => elapsed.test(value) || clock.test(value)
const isReading = (field: string) => field.length <= 128 && field.split(',').every((part) => {
  const value = part.trim()
  return isTime(value) || counter.test(value)
})
function normalizeField(field: string) {
  const value = field.trim()
  if (isReading(value)) return reading
  const usage = value.length <= 128 && sessionUsage.exec(value)
  return usage ? `${usage[1]}${reading}${usage[2]}` : field
}
function normalizeHerdrScreenLine(raw: string): string {
  const line = raw.trimEnd()
  const body = line.replace(spinner, '')
  const decoration = body === line ? '' : '\x01'
  const option = optionPrefix.exec(body)
  if (option) {
    // Inside a menu label, only a padded right-hand time column is telemetry.
    const label = body.slice(option[0].length)
    const columns = label.split(/([ \t]{2,}|\t)/u)
    const last = columns.at(-1)!
    return !decoration && columns.length > 2 && !isReading(label) && last.length <= 128 && isTime(last)
      ? option[0] + columns.slice(0, -2).join('') + reading : line
  }
  const fields = body.split(separator)
  if (fields.length > 5 && body.trimStart().startsWith('|') && body.endsWith('|')) return decoration + body
  return decoration + fields.map((field, index) =>
    index % 2 || (!index && !decoration && fields.length > 1) ? field : normalizeField(field)).join('')
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
export function herdrScreenFingerprints(raw: string) {
  const lines = stripAnsi(raw).split('\n').map(normalizeHerdrScreenLine)
  return {
    screenToken: hash(lines.join('\n').trimEnd()),
    blockHash: hash(lines.slice(-40).map((line) => line.replace(/[ \t]+/g, ' ')).join('\n').trimEnd()),
  }
}

export async function readHerdrWorker(gateway: Gateway, worker: WorkerRow, lines: number, signal?: AbortSignal) {
  await verifyHerdrWorker(gateway, worker, signal)
  const paneId = worker.paneId!
  const [visible, recent] = await Promise.all([gateway.readVisiblePane(paneId, 60, signal), gateway.readPane(paneId, lines, signal)])
  await verifyHerdrWorker(gateway, worker, signal)
  return { ...herdrScreenFingerprints(visible), visible: sanitizeHerdrExcerpt(visible, { maxLines: 60, maxBytes: 6000 }),
    recent: sanitizeHerdrExcerpt(recent, { maxLines: lines, maxBytes: 8000 }) }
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
