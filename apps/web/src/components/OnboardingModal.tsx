import type { EffectiveBrainModel, OnboardingBootstrapSummary } from '@damiao/contracts'
import type { WakeAfterConnection } from '../queries/onboarding.js'
import type { ProviderAuthRuntime } from '../queries/providerAuth.js'
import { IcebreakerRecoveryCard, ReadyToWakeCard } from './OnboardingCards.js'
import { WakeupStageCard } from './WakeupStageCard.js'
import { ModalDialog } from './ui/dialog.js'

type OnboardingStage =
  | { type: 'setup'; runtime: ProviderAuthRuntime; model: EffectiveBrainModel | null; wake?: WakeAfterConnection | undefined }
  | { type: 'consent'; summary: OnboardingBootstrapSummary; modelName: string }
  | { type: 'recovery'; summary: OnboardingBootstrapSummary }

export function OnboardingModal({ open, stage, onClose, onSettings, onStart, onRetry, onSkip }: {
  open: boolean
  stage: OnboardingStage
  onClose: () => void
  onSettings: () => void
  onStart: () => void
  onRetry: () => void
  onSkip: () => void
}) {
  return <ModalDialog open={open} onOpenChange={(next) => { if (!next) onClose() }} title="大喵入门引导"
    description="连接模型，或选择是否发送初次问候。">
    <div className="p-3 sm:p-5">
      {stage.type === 'setup' ? <WakeupStageCard runtime={stage.runtime} model={stage.model}
        wakeAfterConnection={stage.wake} onSettings={onSettings} /> : null}
      {stage.type === 'consent' ? <ReadyToWakeCard preview={stage.summary.preview} modelName={stage.modelName}
        onStart={onStart} onSkip={onSkip} /> : null}
      {stage.type === 'recovery' ? <IcebreakerRecoveryCard summary={stage.summary}
        onRetry={onRetry} onModel={onSettings} onKey={onSettings} onSkip={onSkip} /> : null}
    </div>
  </ModalDialog>
}
