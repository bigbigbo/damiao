import type {
  AssetKind,
  AssetScope,
  Bootstrap,
  BrainActivityStep,
  EffectiveBrainModel,
  EventSeq,
  LastSeen,
  ThreadId,
  TurnBlock,
} from '@damiao/contracts'

export interface WorkspaceMetaSnapshot {
  readonly cursorSeq: EventSeq
  readonly lastSeen: LastSeen
  readonly brief: Bootstrap['brief']
  readonly enabledMiniApps: Bootstrap['enabledMiniApps']
  readonly effectiveBrainModel: EffectiveBrainModel | null
  readonly activeBrainMessages?: readonly string[]
  readonly brainQueue?: Bootstrap['brainQueue']
}

export type StreamingActivityStep = BrainActivityStep

export interface StreamingDraft {
  readonly id: string
  readonly threadId: ThreadId | null
  readonly content: string
  readonly thinking?: string
  readonly phase?: 'thinking' | 'tool' | 'replying' | 'compacting'
  readonly steps?: ReadonlyArray<StreamingActivityStep>
  readonly blocks?: readonly TurnBlock[]
  readonly finalTextId?: string
  readonly settledBy?: string
  readonly updatedAt: string
}

export interface MiniAppUpdateNotice {
  readonly appId: string
  readonly seq: EventSeq
  readonly action: string | null
  readonly version: string | null
  readonly updatedAt: string
}

export interface AssetListFilters {
  readonly q?: string
  readonly scope?: AssetScope
  readonly kind?: AssetKind
  readonly threadId?: string
  readonly limit?: number
}

export const threadReplyMutationKey = (threadId: ThreadId | null) => ['threadReply', threadId] as const
export const factCandidateBatchKey = (ids: readonly string[]) => [...queryKeys.proactiveFactCandidates, 'batch', ids] as const

export const queryKeys = {
  meta: ['meta'] as const,
  timeline: ['timeline'] as const,
  threads: ['threads'] as const,
  archivedThreads: ['archivedThreads'] as const,
  thread: (threadId: ThreadId) => ['thread', threadId] as const,
  conversationSearch: ['conversationSearch'] as const,
  decisions: ['decisions'] as const,
  decisionDetails: ['decision'] as const,
  decision: (id: string) => ['decision', id] as const,
  streaming: ['streaming'] as const,
  settledBrainTurns: ['settledBrainTurns'] as const,
  onboarding: ['onboarding'] as const,
  miniAppUi: (appId: string) => ['miniAppUi', appId] as const,
  miniAppUpdates: ['miniAppUpdates'] as const,
  readReceipts: ['readReceipts'] as const,
  brainFailures: ['brainFailures'] as const,
  brainModelSettings: ['brainModelSettings'] as const,
  providers: ['providers'] as const,
  providerModels: (id: string) => ['providers', 'models', id] as const,
  providerAuthSessions: ['providerAuthSessions'] as const,
  localRuntimes: ['localRuntimes'] as const,
  assistantSoul: ['assistantSoul'] as const,
  schedules: ['schedules'] as const,
  liveActivity: ['liveActivity'] as const,
  proactive: ['proactive'] as const,
  proactiveState: ['proactive', 'state'] as const,
  proactiveFactCandidates: ['proactive', 'factCandidates'] as const,
  proactiveFeeds: ['proactive', 'feeds'] as const,
  proactiveRuns: ['proactive', 'runs'] as const,
  coldIndex: ['coldIndex'] as const,
  v2Connectors: ['v2Connectors'] as const,
  v2Sensors: ['v2Sensors'] as const,
  v2Plugins: ['v2Plugins'] as const,
  composioStatus: ['composioStatus'] as const,
  cliProbes: ['cliProbes'] as const,
  capabilities: ['capabilities'] as const,
  herdrStatus: ['herdrStatus'] as const,
  orchestration: ['orchestration'] as const,
  /** Every asset cache hangs off this prefix so one mutation can invalidate list, preview and capsules. */
  assets: ['assets'] as const,
  assetList: (filters: AssetListFilters) => ['assets', 'list', filters] as const,
  assetContent: (assetId: string) => ['assets', 'content', assetId] as const,
  messageBookmarks: ['assets', 'message-bookmarks'] as const,
  chatAssets: (threadId: ThreadId | null) => ['assets', 'chat', threadId ?? 'main'] as const,
}
