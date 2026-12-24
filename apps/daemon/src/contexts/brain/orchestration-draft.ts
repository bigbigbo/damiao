import { maxOrchestrationChars } from '@damiao/contracts'
import { orchestrationDraftSystemPrompt, orchestrationDraftUserPrompt } from '@damiao/prompts'
import { Effect } from 'effect'
import { DaemonConfig } from '../../platform/config.js'
import type { CodingCliProbe } from '../connectors/cli-probes.js'
import { syntheticBackgroundMessage } from './background-turns.js'
import { InferenceError, type BrainInference, type BrainService } from './domain.js'
import type { OrchestrationPreferences } from './orchestration-prefs.js'

export function makeOrchestrationDraftGenerator({ config, engine, codingClis, orchestration }: {
  readonly config: DaemonConfig['Service']
  readonly engine: BrainInference['Service']
  readonly codingClis: CodingCliProbe['Service']
  readonly orchestration: OrchestrationPreferences
}): BrainService['Service']['generateOrchestrationDraft'] {
  const { directory } = config
  // Drafts open a separate in-memory Pi session with its own settings and no tools.
  return ({ prompt, currentMarkdown }) => Effect.gen(function* () {
    const clis = yield* Effect.promise(() => codingClis.probe())
    const content = currentMarkdown ?? (yield* Effect.try({
      try: () => orchestration.promptContent(),
      catch: () => new InferenceError({ message: '无法读取编排偏好。' }),
    }))
    const request = orchestrationDraftUserPrompt.render({
      localClis: clis.map(({ command, status, authState }) => ({
        name: command, status, ...(authState !== undefined && { authState }),
      })),
      currentMarkdown: content,
      request: prompt,
    })
    const response = yield* engine.infer({
      cwd: directory,
      instructions: orchestrationDraftSystemPrompt.render({}),
      context: { message: syntheticBackgroundMessage(request), history: [] },
      tools: [], sessionMode: 'ephemeral', disableAllTools: true, thinkingOverride: 'off', onDelta() {},
    }).pipe(
      Effect.provideService(DaemonConfig, config),
      Effect.timeout('45 seconds'),
      Effect.mapError((error) => error instanceof InferenceError
        ? error : new InferenceError({ message: '生成编排草稿超时，请重试。' })),
    )
    const draft = response.trim().replace(/^```(?:markdown|md)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i, '$1').trim()
    if (!draft) return yield* new InferenceError({ message: '模型未返回有效草稿，请重试。' })
    if (draft.length > maxOrchestrationChars) {
      return yield* new InferenceError({
        message: `生成的草稿超过 ${maxOrchestrationChars} 字符上限（当前 ${draft.length} 字符），请精简内容或需求后重试。`,
      })
    }
    const approvalFlags = /(?<![\w-])--(?:dangerously-skip-permissions|dangerously-bypass-approvals-and-sandbox|force)(?![\w-])/g
    const suppliedFlags = new Set(`${content}\n${prompt}`.match(approvalFlags) ?? [])
    if (draft.match(approvalFlags)?.some((flag) => !suppliedFlags.has(flag))) {
      return yield* new InferenceError({ message: '模型加入了未指定的免审批参数，请重试。' })
    }
    return { draft }
  })
}
