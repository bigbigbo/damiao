import type {
  ClientRequestId, ConfirmWorldFactCandidateInput, MessageId, WorldFactCandidate, WorldFactCandidateRef,
  WorldFactCandidateConflict, WorldFactCandidateUnprocessable,
} from '@damiao/contracts'

export type FactCandidateAction = 'confirm' | 'dismiss'
type Feedback = {
  readonly code?: WorldFactCandidateConflict['code'] | WorldFactCandidateUnprocessable['code']
  readonly message: string
}

interface CandidateCommand {
  readonly action: FactCandidateAction
  readonly input: ConfirmWorldFactCandidateInput
}

export interface FactCandidateEntry {
  readonly candidate: WorldFactCandidate
  readonly requestIds?: Partial<Record<FactCandidateAction, ClientRequestId>>
  readonly command?: CandidateCommand
  readonly feedback?: Feedback
}

export type FactCandidateEntries = ReadonlyMap<string, FactCandidateEntry>
export type FactCandidateLoad = 'loading' | 'missing' | 'failed' | 'ready'

export function canUseFactCandidateSnapshot(load: FactCandidateLoad | undefined): boolean {
  return load === 'ready' || load === 'failed'
}

export function batchFactCandidateIds(ids: Iterable<string>): readonly (readonly string[])[] {
  const unique = [...new Set(ids)]
  const batches: string[][] = []
  for (let offset = 0; offset < unique.length; offset += 50) batches.push(unique.slice(offset, offset + 50))
  return batches
}

function mergeSnapshot(entry: FactCandidateEntry | undefined, candidate: WorldFactCandidate): FactCandidateEntry {
  if (!entry) return { candidate }
  const current = entry.candidate
  if (candidate.messageId !== current.messageId || candidate.version < current.version
    || (current.status !== 'pending' && candidate.status !== current.status)
    || (entry.feedback?.code === 'fact_expired' && candidate.status === 'pending')
    || (candidate.version === current.version && candidate.status === current.status)) return entry
  return {
    candidate, command: entry.command,
    feedback: candidate.status === 'expired' && entry.feedback?.code === 'fact_expired' ? entry.feedback : undefined,
  }
}

export function mergeFactCandidateSnapshots(entries: FactCandidateEntries, snapshots: readonly WorldFactCandidate[]): FactCandidateEntries {
  let next: Map<string, FactCandidateEntry> | undefined
  for (const candidate of snapshots) {
    const previous = (next ?? entries).get(candidate.id)
    const merged = mergeSnapshot(previous, candidate)
    if (previous !== merged) (next ??= new Map(entries)).set(candidate.id, merged)
  }
  return next ?? entries
}

function canAct(entry: FactCandidateEntry, action: FactCandidateAction): boolean {
  return entry.candidate.status === 'pending' && !entry.command && entry.feedback?.code !== 'fact_expired'
    && (action !== 'confirm' || entry.feedback?.code !== 'global_fact_protected')
}

export function startFactCandidateCommand(
  entry: FactCandidateEntry, action: FactCandidateAction, clientRequestId: ClientRequestId,
): FactCandidateEntry {
  if (!canAct(entry, action)) return entry
  const id = entry.requestIds?.[action] ?? clientRequestId
  return {
    ...entry,
    requestIds: { ...entry.requestIds, [action]: id },
    command: { action, input: { clientRequestId: id, expectedVersion: entry.candidate.version } },
  }
}

export function factCandidateRejection(body: WorldFactCandidateConflict | WorldFactCandidateUnprocessable): Feedback {
  switch (body.code) {
    case 'global_fact_protected':
      return { code: body.code, message: body.message ?? '同主题已有全局态势，外部线索不会自动覆盖。' }
    case 'fact_board_full':
    case 'fact_expired':
      return { code: body.code, message: body.message }
    case 'candidate_expired':
      return { code: body.code, message: body.message ?? '这条线索已过确认期限。' }
    case 'candidate_not_pending':
      return { code: body.code, message: body.message ?? '这条线索已处理，已同步最新状态。' }
    case 'version_conflict':
      return { code: body.code, message: body.message ?? '线索状态已更新，请核对最新内容后再操作。' }
  }
}

export function settleFactCandidateCommand(
  entry: FactCandidateEntry,
  command: CandidateCommand,
  outcome: { readonly candidate?: WorldFactCandidate; readonly feedback?: Feedback },
): FactCandidateEntry {
  if (entry.command?.input.clientRequestId !== command.input.clientRequestId) return entry
  const { candidate, feedback } = outcome
  const latest = candidate ? mergeSnapshot(entry, candidate) : entry
  const responseVersion = candidate?.version ?? command.input.expectedVersion
  const feedbackIsCurrent = responseVersion === latest.candidate.version
    && (!candidate || candidate.status === latest.candidate.status)
  return { ...latest, command: undefined, feedback: feedbackIsCurrent ? feedback : latest.feedback }
}

const loadErrors = { missing: '找不到这条线索的最新状态。', failed: '暂时无法读取线索状态，请稍后刷新。' }

export function projectFactCandidate(
  ref: WorldFactCandidateRef, messageId: MessageId, entry: FactCandidateEntry | undefined, load: FactCandidateLoad,
) {
  const current = entry?.candidate.messageId === messageId ? entry : undefined
  const candidate = current?.candidate
  const resolved = candidate && candidate.status !== 'pending'
  const loadError = !resolved && (load === 'failed' || load === 'missing') ? loadErrors[load]
    : !current && load === 'ready' ? loadErrors.missing : undefined
  const status = current?.feedback?.code === 'fact_expired' ? 'expired'
    : resolved ? candidate.status
      : candidate && load !== 'missing' ? 'pending'
        : loadError ? 'error'
          : 'loading'
  return {
    status,
    sourceLabel: candidate?.sourceLabel ?? ref.sourceLabel,
    summary: candidate?.summary ?? ref.summary,
    expiresAt: candidate?.expiresAt ?? ref.expiresAt,
    candidateExpiresAt: candidate?.candidateExpiresAt,
    existingSummary: candidate?.existingSummary,
    version: candidate?.version,
    busy: Boolean(current?.command),
    canConfirm: Boolean(current && canUseFactCandidateSnapshot(load) && canAct(current, 'confirm')),
    canDismiss: Boolean(current && canUseFactCandidateSnapshot(load) && canAct(current, 'dismiss')),
    error: current?.feedback?.message ?? loadError,
  } as const
}
