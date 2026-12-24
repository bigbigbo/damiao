import type { DiscoveredModel, EffectiveBrainModel } from '@damiao/contracts'
import { Popover } from '@base-ui/react/popover'
import { ChevronDown, Cpu, Plus, Settings2 } from 'lucide-react'
import { useState } from 'react'
import { useModelAction } from '../hooks/useModelAction.js'
import { useUpdateBrainModel } from '../queries/hooks.js'
import type { ProviderAuthRuntime } from '../queries/providerAuth.js'
import { modelTarget, shortModelName, targetKey } from '../tea/modelSettings.js'
import { probeCost, providerCanSelect } from '../tea/providerAuth.js'
import { ModelActionFeedback } from './ModelActionFeedback.js'
import { ProviderAuthPanel } from './ProviderAuthPanel.js'
import { Button } from './ui/button.js'
import { ModalDialog } from './ui/dialog.js'

export function BrainModelQuickChip({ model, models, runtime, onSettings, onAdd }: {
  readonly model: EffectiveBrainModel | null
  readonly models: readonly DiscoveredModel[]
  readonly runtime: ProviderAuthRuntime
  readonly onSettings: () => void
  readonly onAdd?: () => void
}) {
  const [addOpen, setAddOpen] = useState(false)
  const target = model?.modelReady === true ? modelTarget(model) : null
  const action = useModelAction(runtime.api, targetKey(target))
  const select = useUpdateBrainModel(runtime.api)
  const configured = new Set(runtime.providers.filter(providerCanSelect).map(({ id }) => id))
  const options = models.filter(({ provider, id }) =>
    configured.has(provider) || (target?.provider === provider && target.modelId === id))
  const label = shortModelName(model, models)
  return <><Popover.Root>
    <Popover.Trigger className="damiao-model-chip" title={target ? `${target.provider} / ${target.modelId}` : label}>
      <Cpu size={14} strokeWidth={1.5} className="shrink-0" />
      <span className="truncate">{label}</span><ChevronDown size={12} strokeWidth={1.5} className="shrink-0" />
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner side="top" align="start" sideOffset={8} className="z-30">
        <Popover.Popup className="w-[min(340px,calc(100vw-2rem))] space-y-2 rounded-xl border border-[var(--damiao-border-default)] bg-[var(--damiao-bg-panel)] p-3 text-xs shadow-[var(--damiao-shadow-modal)]">
          <Popover.Title className="text-sm font-semibold">当前大脑</Popover.Title>
          {options.length ? <label className="block space-y-1">
            <span className="block">快速切换模型</span>
            <select className="damiao-onboarding-field" value={targetKey(target)} disabled={select.isPending}
              onChange={(event) => {
                const option = options.find(({ provider, id }) => targetKey({ provider, modelId: id }) === event.target.value)
                if (option) {
                  const choice = { provider: option.provider, modelId: option.id }
                  void action.run({ test: false, target: choice, save: async () => {
                    await select.mutateAsync(choice)
                    return choice
                  } })
                }
              }}>
              {!options.some(({ provider, id }) => provider === target?.provider && id === target.modelId)
                ? <option value={targetKey(target)} disabled>{label}</option> : null}
              {options.map(({ provider, id, name }) => {
                const key = targetKey({ provider, modelId: id })
                return <option key={key} value={key}>{name} · {provider}</option>
              })}
            </select>
          </label> : <p className="text-[var(--damiao-text-muted)]">尚无可切换的模型。请先连接提供方。</p>}
          {target ? <p className="text-[var(--damiao-text-muted)]">{probeCost}</p> : null}
          <ModelActionFeedback state={action.state} />
          <div className="flex flex-wrap gap-1">
            {target ? <Button size="xs" disabled={action.busy} onClick={() => void action.run({ target, test: true })}>测试连通性</Button> : null}
            <Popover.Close render={<Button size="xs" variant="ghost" />} onClick={onAdd ?? (() => setAddOpen(true))}>
              <Plus size={14} strokeWidth={1.5} />新增提供方
            </Popover.Close>
            <Popover.Close render={<Button size="xs" variant="ghost" />} onClick={onSettings}>
              <Settings2 size={14} strokeWidth={1.5} />模型设置
            </Popover.Close>
          </div>
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>
    <ModalDialog open={addOpen} onOpenChange={setAddOpen} title="新增提供方">
      {addOpen ? <div className="min-h-0 overflow-y-auto p-4"><ProviderAuthPanel runtime={runtime} effectiveModel={model} addMode /></div> : null}
    </ModalDialog>
  </>
}
