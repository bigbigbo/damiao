import type { WorldFactCandidateInput } from '@damiao/contracts'
import type { InferenceTokenUsage } from '../brain/domain.js'
import type { SyncProactivePi } from './delivery.js'
import type { CandidateSnapshot } from './fact-candidates.js'

export interface ProactiveAgentRequest extends Readonly<CandidateSnapshot> {
  readonly startedAt: Date
  readonly prompt: string
  readonly tokenBudget: number
  readonly costBudgetMicroUsd: number
  readonly onUsage: (usage: InferenceTokenUsage) => void
  readonly checkpoint: (note: string) => void
  readonly proposeFact: (draft: WorldFactCandidateInput) => boolean
}

export interface ProactiveAgentBridge {
  run(request: ProactiveAgentRequest, signal: AbortSignal): Promise<{ text: string; name: string }>
  withMainSession<A>(use: (sync: SyncProactivePi) => Promise<A>, signal: AbortSignal): Promise<A>
}
