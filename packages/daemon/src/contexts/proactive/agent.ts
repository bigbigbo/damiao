import type { InferenceTokenUsage } from '../brain/domain.js'
import type { SyncProactivePi } from './delivery.js'

export interface ProactiveAgentRequest {
  readonly runId: string
  readonly prompt: string
  readonly tokenBudget: number
  readonly costBudgetMicroUsd: number
  readonly onUsage: (usage: InferenceTokenUsage) => void
  readonly checkpoint: (note: string) => void
}

export interface ProactiveAgentBridge {
  run(request: ProactiveAgentRequest, signal: AbortSignal): Promise<{ text: string; name: string }>
  withMainSession<A>(use: (sync: SyncProactivePi) => Promise<A>, signal: AbortSignal): Promise<A>
}
