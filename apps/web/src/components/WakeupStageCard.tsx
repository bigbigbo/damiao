import type { EffectiveBrainModel } from '@damiao/contracts'
import { Moon, Settings2 } from 'lucide-react'
import type { ProviderAuthRuntime } from '../queries/providerAuth.js'
import type { WakeAfterConnection } from '../queries/onboarding.js'
import { wakeupMode } from '../tea/providerAuth.js'
import { ProviderAuthPanel } from './ProviderAuthPanel.js'
import { Button } from './ui/button.js'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card.js'

export function WakeupStageCard({ runtime, model, onSettings, wakeAfterConnection }: {
  readonly runtime: ProviderAuthRuntime
  readonly model: EffectiveBrainModel | null
  readonly onSettings: () => void
  readonly wakeAfterConnection?: WakeAfterConnection | undefined
}) {
  const choose = wakeupMode(model, runtime.providers) === 'choose_model'
  const ready = model?.modelReady === true
  return <Card className="damiao-wakeup-stage mx-auto w-full max-w-2xl" data-testid="wakeup-stage-card" data-mode={ready ? 'ready' : choose ? 'choose_model' : 'connect'}>
    <CardHeader className="flex flex-row items-start gap-3">
      <span className="damiao-wakeup-mark"><Moon size={20} strokeWidth={1.5} /></span>
      <div className="min-w-0 space-y-1">
        <CardTitle className="text-base">{ready ? '模型配置' : '唤醒桌边的大喵'}</CardTitle>
        <CardDescription>
          {ready ? '大脑已连接，可以直接在输入框开始对话。'
            : choose ? '发现可用凭据。选定一个模型，或继续接入其他提供方。'
              : model?.authStatus === 'auth_missing' ? '当前模型缺少凭据。连接提供方后即可继续。'
                : model?.authStatus === 'model_missing' ? '当前模型已找不到，请连接或选择一个可用模型。'
                  : '先为大喵接一颗大脑。本机服务、常用提供方和自定义端点都可以。'}
        </CardDescription>
      </div>
    </CardHeader>
    <CardContent className="space-y-3">
      <ProviderAuthPanel runtime={runtime} wakeup={!ready} addMode={ready} effectiveModel={model} wakeAfterConnection={wakeAfterConnection} />
      <div className="flex justify-end">
        <Button size="xs" variant="ghost" onClick={onSettings}><Settings2 size={14} strokeWidth={1.5} />模型设置</Button>
      </div>
    </CardContent>
  </Card>
}
