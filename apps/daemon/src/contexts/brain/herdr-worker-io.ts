import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { Schema } from 'effect'
import { HERDR_KEY_PATTERN, HerdrCommandFailure, type HerdrGateway } from '../../platform/herdr-gateway.js'
import { redactHerdrText, sanitizeHerdrExcerpt, stripAnsi } from '../../platform/herdr-redaction.js'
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

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const elapsed = /\b\d+(?:\.\d+)?\s*(?:ms|s|m)\s*$/u
const dynamic = /\b\d+(?:\.\d+)?\s*(?:(?:ms|s|m|tok(?:ens)?|KB|MB)\b|%)/gu

export function herdrScreenFingerprints(raw: string) {
  const lines = stripAnsi(raw).replace(/[\u2800-\u28ff]/gu, '').split('\n')
    .map((line) => line.trimEnd().replace(elapsed, '').trimEnd())
  return {
    screenToken: hash(lines.join('\n').trimEnd()),
    blockHash: hash(lines.slice(-40).map((line) => line.replace(dynamic, '').replace(/[ \t]+/g, ' ').trimEnd()).join('\n').trimEnd()),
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
