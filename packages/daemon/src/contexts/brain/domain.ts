import {
  type AIConversationSearchResult, type ConversationSearchInput,
  type AssistantSoul, type GenerateOrchestrationDraftInput, type GenerateOrchestrationDraftResult, type HerdrAvailabilityState, type DecisionId, type DomainError, type JsonValue, type Message, type MessageId, type SourceId, type ThreadId,
} from '@damiao/contracts'
import { Context, Schema, type Effect, type PubSub } from 'effect'

export interface TurnContext {
  message: Message
  threadSummary?: string | null
  quotedMessage?: { role: 'user' | 'assistant'; content: string }
  history: readonly Message[]
}

export interface BrainTurn {
  content: string
  refs: readonly JsonValue[]
}

export interface TurnProposal {
  kind: 'external_write' | 'app_enable'
  details: { readonly [key: string]: JsonValue }
  expiresAt: string
}

export type PendingDecision = { status: 'pending_decision'; decisionId: DecisionId }
export type BrainResult =
  | PendingDecision
  | { status: 'answered'; messageId: MessageId }
  | { status: 'acknowledged'; messageId: MessageId }

export type BrainActivityPhase = 'thinking' | 'tool' | 'replying' | 'compacting'

export interface BrainActivityStep {
  readonly id: string
  readonly kind: 'tool' | 'steer' | 'compaction'
  readonly toolName?: string
  readonly label: string
  readonly status: 'running' | 'done' | 'error'
  readonly durationMs?: number
}

export interface BrainDelta {
  readonly messageId: MessageId
  readonly threadId: ThreadId | null
  readonly text: string
  readonly thinkingDelta?: string
  readonly phase?: BrainActivityPhase
  readonly step?: BrainActivityStep
}

export interface ActiveBrainSessionControls {
  steer(text: string): Promise<boolean>
  abort(): Promise<void>
}

export interface BrainTool {
  name: string
  description: string
  stepLabel?: string
  parameters: Schema.Constraint
  jsonSchema?: Record<string, unknown>
  /** The tool can be mounted in an unattended inspection turn. */
  readOnly?: true
  /** When true, returning `{ __endProactiveTurn: true }` from execute settles the session immediately. */
  endsTurnOnCompletion?: boolean
  execute(input: unknown, signal?: AbortSignal): Promise<JsonValue>
}

export interface BrainMiniAppGate {
  proposeDecision(input: {
    readonly kind: 'external_write' | 'app_enable'
    readonly content: string
    readonly details: { readonly [key: string]: JsonValue }
  }): Promise<PendingDecision>
  recordRef(ref: JsonValue): void
}

export interface InferenceTokenUsage {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly total: number
  readonly effective: number
}

export interface BackgroundReadOnlyGuard {
  readonly allowFullTools: boolean
  readonly allowedWritePaths: readonly string[]
  readonly unattended?: boolean
  readonly onReadOnlyInspection?: () => void
}

export interface HerdrPromptEnvironment {
  readonly state: HerdrAvailabilityState
  readonly skillEnabled: boolean
  readonly binaryPath?: string | null
  readonly orchestration?: string
}

export interface InferenceRequest {
  herdrEnvironment?: HerdrPromptEnvironment
  soul?: AssistantSoul
  cwd: string
  instructions: string
  context: TurnContext
  tools: readonly BrainTool[]
  onDelta(text: string): void
  onActivity?(activity: {
    readonly thinkingDelta?: string
    readonly phase?: BrainActivityPhase
    readonly step?: BrainActivityStep
  }): void
  onSessionReady?(controls: ActiveBrainSessionControls): () => void
  /** A tool already committed an outcome the caller will surface even if inference fails. */
  hasCommittedToolOutcome?(): boolean
  /** Compact in-memory session for background work (never opens main session JSONL). */
  sessionMode?: 'persistent' | 'ephemeral'
  modelOverride?: { readonly provider: string; readonly modelId: string }
  thinkingOverride?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'
  /** Disables all built-in, custom, MCP, and skill tools (used by memory consolidation). */
  disableAllTools?: boolean
  customToolsOnly?: boolean
  excludeMcpConnectorIds?: ReadonlySet<SourceId>
  coordinationPrompt?: { readonly prompt: string }
  scheduledQuery?: { readonly instructions: string }
  readOnlyGuard?: BackgroundReadOnlyGuard
  /**
   * Absolute paths the user keeps (`library/` and promoted artifacts) that this turn must not
   * overwrite or delete. Read on every tool call so a file promoted mid-turn is protected at once.
   */
  assetGuard?: { readonly protectedPaths: () => readonly string[] }
  /** Tokens this call may still spend; once reached, no further model request (tool continuation) is made. */
  tokenBudget?: number
  /**
   * Reply cap, set in the provider request (lowered or added). A model whose API cannot carry one is refused before
   * anything is sent; as a backstop the reply is cut once its bytes pass it.
   */
  maxOutputTokens?: number
  onUsage?(usage: InferenceTokenUsage): void
}

/** `InferenceError.message` when a call stopped because its `tokenBudget` ran out. */
export const TOKEN_BUDGET_EXHAUSTED_MESSAGE = 'INFERENCE_TOKEN_BUDGET_EXHAUSTED'

export class InferenceError extends Schema.TaggedError<InferenceError>()(
  'InferenceError', { message: Schema.String },
) {}

export type ConversationSearchCompletion =
  (instructions: string, prompt: string, signal: AbortSignal) => Effect.Effect<string, InferenceError>
export type PrepareConversationSearch =
  (cwd: string, signal: AbortSignal) => Effect.Effect<ConversationSearchCompletion | undefined, InferenceError>

export class BrainInference extends Context.Service<BrainInference, {
  readonly completeAttention?: (role: 'judge' | 'phrase' | 'fallback') => import('../attention/render.js').PhraseLine
  readonly prepareConversationSearch?: PrepareConversationSearch
  infer(request: InferenceRequest): Effect.Effect<string, InferenceError>
  /** Whether the model `infer` runs on enforces `maxOutputTokens` on the provider side; absent means it cannot. */
  capsOutput?(): Effect.Effect<boolean>
}>()('@damiao/daemon/BrainInference') {}

export class BrainService extends Context.Service<BrainService, {
  run(id: MessageId): Effect.Effect<BrainResult, DomainError | InferenceError>
  searchConversations(input: ConversationSearchInput, signal?: AbortSignal): Effect.Effect<AIConversationSearchResult, DomainError>
  generateOrchestrationDraft(input: GenerateOrchestrationDraftInput): Effect.Effect<GenerateOrchestrationDraftResult, InferenceError>
  deltas: PubSub.PubSub<BrainDelta>
  activeTurns(): number
  activeMessages(): readonly MessageId[]
  abortTurn(input?: {
    readonly threadId?: ThreadId | null
    readonly messageId?: MessageId | null
  }): Effect.Effect<{ readonly aborted: boolean; readonly messageId: MessageId | null }>
}>()('@damiao/daemon/BrainService') {}
