import type { EffectiveBrainModel } from '@damiao/contracts'
import { Moon, Settings2 } from 'lucide-react'
import type { Ref } from 'react'
import type { ProviderAuthRuntime } from '../queries/providerAuth.js'
import type { WakeAfterConnection } from '../queries/onboarding.js'
import { wakeupMode } from '../tea/providerAuth.js'
import { ProviderAuthPanel } from './ProviderAuthPanel.js'
import { Button } from './ui/button.js'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card.js'

export function WakeupStageCard({ runtime, model, compact = false, focusRef, onExpand, onDismiss, onSettings, wakeAfterConnection }: {
  readonly runtime: ProviderAuthRuntime
  readonly model: EffectiveBrainModel | null
  readonly compact?: boolean
  readonly focusRef?: Ref<HTMLDivElement>
  readonly onExpand?: () => void
  readonly onDismiss?: () => void
  readonly onSettings: () => void
  readonly wakeAfterConnection?: WakeAfterConnection | undefined
}) {
  const choose = wakeupMode(model, runtime.providers) === 'choose_model'
  const ready = model?.modelReady === true
  return <Card className="damiao-wakeup-stage mx-auto w-full max-w-2xl" data-testid="wakeup-stage-card" data-mode={ready ? 'ready' : choose ? 'choose_model' : 'connect'}>
    <div ref={focusRef} tabIndex={-1} className="rounded-[inherit] focus-visible:outline-2 focus-visible:outline-[var(--damiao-focus-color)]">
      <CardHeader className="flex flex-row items-start gap-3">
        <span className="damiao-wakeup-mark"><Moon size={20} strokeWidth={1.5} /></span>
        <div className="min-w-0 space-y-1">
          <CardTitle className="text-base">{ready ? '模型配置' : '唤醒桌边的大喵'}</CardTitle>
          <CardDescription>
            {compact ? '草稿、图片和引用会留在原处。准备好时，再连接大脑。'
              : ready ? '大脑已连接，可以直接在输入框开始对话。'
                : choose ? '发现可用凭据。选定一个模型，或继续接入其他提供方。'
                  : model?.authStatus === 'auth_missing' ? '当前模型缺少凭据。连接提供方后即可继续。'
                    : model?.authStatus === 'model_missing' ? '当前模型已找不到，请连接或选择一个可用模型。'
                      : '先为大喵接一颗大脑。本机服务、常用提供方和自定义端点都可以。'}
          </CardDescription>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <div hidden={compact}>
          <ProviderAuthPanel runtime={runtime} wakeup={!ready} addMode={ready} effectiveModel={model} wakeAfterConnection={wakeAfterConnection} />
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {compact ? <Button size="xs" onClick={onExpand}>展开连接选项</Button> : null}
          {ready && onDismiss ? <Button size="xs" onClick={onDismiss}>返回主对话</Button> : null}
          <Button size="xs" variant="ghost" onClick={onSettings}><Settings2 size={14} strokeWidth={1.5} />模型设置</Button>
        </div>
      </CardContent>
    </div>
  </Card>
}
