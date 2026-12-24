import { useState } from 'react'
import { useModelAction } from '../hooks/useModelAction.js'
import { useUpdateBrainModel } from '../queries/hooks.js'
import { useProviderModels, type ProviderAuthRuntime } from '../queries/providerAuth.js'
import { formatApiError } from '../services/errors.js'
import { targetKey } from '../tea/modelSettings.js'
import { probeCost, providerCanSelect } from '../tea/providerAuth.js'
import { CredentialBadges } from './ProviderSourceBadges.js'
import { ModelActionFeedback } from './ModelActionFeedback.js'
import { Button } from './ui/button.js'

import { useIcebreakerCandidate, useWakeAfterConnection, type WakeAfterConnection } from '../queries/onboarding.js'
import { IcebreakerDisclosure } from './OnboardingCards.js'

export function ProviderModelPicker({ runtime, preferred, initialModel, wakeup, connected, wakeAfterConnection }: {
  readonly runtime: ProviderAuthRuntime
  readonly preferred?: string
  readonly initialModel?: string
  readonly wakeup?: boolean
  readonly wakeAfterConnection?: WakeAfterConnection | undefined
  readonly connected?: boolean
}) {
  const ready = runtime.providers.filter(providerCanSelect)
  const [selection, setSelection] = useState<{ provider: string; modelId: string } | null>(null)
  const provider = ready.find(({ id }) => id === (selection?.provider ?? preferred))
    ?? (preferred ? undefined : ready[0])
  const models = useProviderModels(runtime.api, provider?.id)
  const modelList = models.data?.models ?? []
  const selected = modelList.find(({ id }) => id === (selection?.provider === provider?.id ? selection?.modelId : initialModel))
    ?? modelList[0]
  const target = provider && selected ? { provider: provider.id, modelId: selected.id } : null
  const preview = useIcebreakerCandidate(runtime.api, target, Boolean(wakeup && wakeAfterConnection))
  const wake = useWakeAfterConnection(runtime.api)
  const authorized = preview?.fetchBindable ? preview.authorizedTarget : null
  const updateModel = useUpdateBrainModel(runtime.api)
  const action = useModelAction(runtime.api, targetKey(target))
  const save = (mode: 'save' | 'test' | 'wake') => {
    if (!target) return
    void action.run({ test: mode === 'test', target, save: async () => {
      await updateModel.mutateAsync(target)
      if (mode === 'wake' && authorized && wakeAfterConnection) {
        void wake(target, wakeAfterConnection, authorized).catch(wakeAfterConnection.reportError)
      }
      return target
    } })
  }

  if (!provider) return <p className="damiao-onboarding-note">
    {runtime.catalogLoading ? '正在检查已发现的凭据…' : '已发现的凭据暂时没有可选模型。请刷新提供方，或检查凭据与端点配置。'}
  </p>

  return <div className="damiao-onboarding-note space-y-2" data-testid="provider-model-picker">
    <div className="flex flex-wrap items-center gap-2">
      <strong>{provider.name}</strong><CredentialBadges provider={provider} />
    </div>
    <fieldset disabled={action.busy} className="grid min-w-0 gap-2 sm:grid-cols-2">
      {!preferred ? <label className="space-y-1">
        <span className="block">已发现凭据的提供方</span>
        <select className="damiao-onboarding-field" value={provider.id}
          onChange={(event) => setSelection({ provider: event.target.value, modelId: '' })}>
          {ready.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>
      </label> : null}
      <label className="space-y-1"><span className="block">选择生效模型</span>
        <select className="damiao-onboarding-field" disabled={!modelList.length} value={selected?.id ?? ''}
          onChange={(event) => setSelection({ provider: provider.id, modelId: event.target.value })}>
          {!modelList.length ? <option value="">{models.isPending ? '正在读取模型…' : '没有可选模型'}</option> : null}
          {modelList.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>
      </label>
    </fieldset>
    {models.isError ? <p role="alert">{formatApiError(models.error)}</p> : null}
    {wakeup && wakeAfterConnection && authorized ? <>
      <p className="break-all text-[var(--damiao-text-muted)]">{authorized.targetOriginAndPath}</p>
      <IcebreakerDisclosure preview={preview} />
    </> : <p className="text-[var(--damiao-text-muted)]">{probeCost}</p>}
    <ModelActionFeedback state={action.state} />
    <div className="flex flex-wrap justify-end gap-2">
      <Button disabled={!target || action.busy} onClick={() => save('save')}>
        {wakeup && !connected && !authorized ? '仅保存模型' : '仅保存配置'}
      </Button>
      <Button variant="default" disabled={!target || action.busy}
        onClick={() => save(wakeup && wakeAfterConnection && authorized ? 'wake' : 'test')}>
        {action.busy ? '正在处理…' : wakeup && wakeAfterConnection && authorized ? '连接并唤醒大喵'
          : wakeup && !connected ? '保存并测试连通性' : connected ? '连接并测试' : '保存并测试'}
      </Button>
    </div>
  </div>
}
