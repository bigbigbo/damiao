import {
  ConflictError, NotFoundError,
  type AdvanceLastSeen, type AnswerDecision, type Bootstrap, type Command, type CreateDecision, type CreateMessage, type CreateThread,
  type ConversationSearchInput, type ConversationSearchResult,
  type Decision, type DecisionId, type DomainError, type EventSeq, type LastSeen,
  type CapabilitySuggestionRef,
  type Message, type MessageId, type MessagePage, type MessageReadReceipt, type MessageResult, type PageQuery,
  type RenameThread, type Thread, type ThreadId, type ThreadPage, type ThreadStatus,
} from '@damiao/contracts'
import { Context, type Effect } from 'effect'
import type { BrainTurn, PendingDecision, TurnContext, TurnProposal } from '../brain/domain.js'

type Result<Value> = Effect.Effect<Value, DomainError>

export class Conversation extends Context.Service<Conversation, {
  bootstrap(query: PageQuery): Result<Bootstrap>
  messages(query: PageQuery): Result<MessagePage>
  search(input: ConversationSearchInput): Result<ConversationSearchResult>
  messageBookmarkSource(id: MessageId): Result<{ message: Message; threadTitle: string | null }>
  postMessage(input: CreateMessage): Result<MessageResult>
  threads(status?: ThreadStatus): Result<Thread[]>
  openSideChat(input: CreateThread): Result<Thread>
  closeSideChat(id: ThreadId, input: Command): Result<Thread>
  reopenSideChat(id: ThreadId, input: Command): Result<Thread>
  renameSideChat(id: ThreadId, input: RenameThread): Result<Thread>
  thread(id: ThreadId, query: PageQuery): Result<ThreadPage>
  reply(id: ThreadId, input: CreateMessage): Result<MessageResult>
  pendingDecisions(): Result<Decision[]>
  decision(id: DecisionId): Result<Decision>
  propose(input: CreateDecision): Result<Decision>
  answer(id: DecisionId, input: AnswerDecision): Result<Decision>
  brainContext(id: MessageId): Result<TurnContext>
  coordinationContext(id: MessageId): Result<TurnContext>
  acknowledgeMessage(message: Message, options?: { note?: string }): Result<MessageReadReceipt>
  saveBrainReply(message: Message, reply: BrainTurn, options?: {
    countOnboardingTurn?: true; capabilitySuggestion?: CapabilitySuggestionRef | undefined
  }): Result<MessageId>
  saveBrainProposal(message: Message, reply: BrainTurn, proposal: TurnProposal): Result<PendingDecision>
  advanceLastSeen(input: AdvanceLastSeen): Result<LastSeen>
}>()('@damiao/daemon/Conversation') {}

export function required<Value>(value: Value | undefined, entity: string): Value {
  if (value === undefined) throw new NotFoundError({ message: `${entity} not found` })
  return value
}

export function checkVersion(actual: number, expected: number) {
  if (actual !== expected) {
    throw new ConflictError({ message: `Expected version ${expected}, current version is ${actual}` })
  }
}

export function checkLastSeen(state: LastSeen, input: AdvanceLastSeen, cursor: EventSeq) {
  checkVersion(state.version, input.expectedVersion)
  if (input.seq > cursor || input.seq < state.userLastSeenSeq) {
    throw new ConflictError({ message: 'Last seen must be between the saved sequence and the current cursor' })
  }
}

export function checkReply(thread: Thread | null, expectedVersion: number) {
  checkVersion(thread?.version ?? 0, expectedVersion)
  if (thread?.status === 'closed') throw new ConflictError({ message: 'Thread is closed' })
}

export function checkThreadStatusChange(thread: Thread, expectedVersion: number, status: ThreadStatus) {
  checkVersion(thread.version, expectedVersion)
  if (thread.status === status) {
    throw new ConflictError({ message: status === 'open' ? 'Thread is already open' : 'Thread is closed' })
  }
}

export function checkAnswer(decision: Decision, input: AnswerDecision, now: number) {
  checkVersion(decision.version, input.expectedVersion)
  if (decision.status !== 'pending') throw new ConflictError({ message: 'Decision is no longer pending' })
  if (input.status === 'approved' && decision.expiresAt !== null && Date.parse(decision.expiresAt) <= now) {
    throw new ConflictError({ message: 'Decision has expired' })
  }
}
