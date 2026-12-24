import { Cable, SlidersHorizontal } from 'lucide-react'
import { useState } from 'react'
import type { AuthorizedIcebreakerTarget, CustomProviderApi, CustomProviderAuthMode, EffectiveBrainModel, ProviderCatalogItem } from '@damiao/contracts'
import { useEndpointForm } from '../hooks/useEndpointForm.js'
import { useRelayDisclosure, useWakeAfterConnection, type WakeAfterConnection } from '../queries/onboarding.js'
import { useProviderModels, type ProviderAuthRuntime } from '../queries/providerAuth.js'
import { formatApiError } from '../services/errors.js'
import { probeCost, relayIdPreview, sharedCredentialFile, type EndpointDraft } from '../tea/providerAuth.js'
import { ModelActionFeedback } from './ModelActionFeedback.js'
import { IcebreakerDisclosure } from './OnboardingCards.js'
import { Button } from './ui/button.js'
import { ModalDialog } from './ui/dialog.js'

const APIs: readonly CustomProviderApi[] = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai']
const authModes: readonly { readonly value: CustomProviderAuthMode; readonly label: string }[] = [
  { value: 'stored_key', label: '专用 API Key' },
  { value: 'env_var', label: '环境变量名' },
  { value: 'none', label: '本地无鉴权' },
]

interface EndpointProps {
  readonly runtime: ProviderAuthRuntime
  readonly kind: 'relay' | 'custom'
  readonly editing?: ProviderCatalogItem
  readonly initial?: Partial<EndpointDraft>
  readonly wakeup?: boolean
  readonly effectiveModel?: EffectiveBrainModel | null
  readonly onClose: () => void
  readonly onSaved?: (providerId: string) => void
  readonly wakeAfterConnection?: WakeAfterConnection | undefined
}

export function ProviderEndpointForm({ runtime, kind, editing, initial, wakeup, effectiveModel, onClose, onSaved, wakeAfterConnection }: EndpointProps) {
  const relay = kind === 'relay'
  const { draft, change, setActivate, saved, validation, feedback, busy, submit, sharedChangeConfirmed, setSharedChangeConfirmed } =
    useEndpointForm(runtime, kind, initial ?? {}, Boolean(wakeup && effectiveModel?.modelReady !== true), editing?.id)
  const [referenceProvider, setReferenceProvider] = useState('')
  const reference = useProviderModels(runtime.api, referenceProvider || undefined)
  const referenceModels = reference.data?.models.filter(({ api }) => APIs.some((value) => value === api)) ?? []
  const disclosure = useRelayDisclosure(runtime.api, Boolean(wakeup && wakeAfterConnection && draft.activate && !editing && !saved))
  const wake = useWakeAfterConnection(runtime.api)
  const wakeEnabled = wakeup && wakeAfterConnection && draft.activate && !editing && !saved && disclosure

  function submitPrimary() {
    if (!wakeEnabled || !wakeAfterConnection || !disclosure) return submit(true)
    const onActivate = (target: AuthorizedIcebreakerTarget | null) => {
      const url = new URL(draft.baseUrl.trim())
      if (!wakeAfterConnection.canWake()) return
      if (!target || target.targetOriginAndPath !== `${url.origin}${url.pathname.replace(/\/+$/, '')}`
        || JSON.stringify(target.disclosedPayload) !== JSON.stringify(disclosure)) {
        wakeAfterConnection.reportError(new Error('配置已保存，请查看实际连接的外发摘要后再唤醒。'))
        return
      }
      void wake({ provider: target.provider, modelId: target.modelId }, wakeAfterConnection, target).catch(wakeAfterConnection.reportError)
    }
    submit(false, onActivate)
  }

  const activationChoice = <label className="flex items-center gap-2">
    <input type="checkbox" checked={draft.activate} onChange={(event) => setActivate(event.target.checked)} />设为当前大脑
  </label>
  const protocolSelection = <label className="block space-y-1">
    <span className="block">API 协议</span>
    <select className="damiao-onboarding-field" value={draft.api}
      disabled={Boolean(draft.baseModelRef)} onChange={(e) => change({ api: e.target.value as CustomProviderApi })}>
      {APIs.map((api) => <option key={api} value={api}>{api}</option>)}
    </select>
  </label>

  return <form className="space-y-3 text-xs" onSubmit={(event) => {
    event.preventDefault()
    if (wakeEnabled) submit(false)
    else submitPrimary()
  }} autoComplete="off">
    {relay ? <div className="damiao-onboarding-note flex gap-2">
      <Cable size={16} strokeWidth={1.5} className="shrink-0" />
      <span>中转使用独立提供方与专用凭据，不会改写内置提供方地址或复用它的凭据。</span>
    </div> : editing ? <p className="damiao-onboarding-note">
      现有地址和凭据不会回填。请重新填写端点信息；保存会替换 Pi Agent Home 中的此项配置。
    </p> : null}
    {!saved ? <fieldset disabled={busy} className="min-w-0 space-y-3">
      {!relay ? <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1"><span className="block">提供方标识</span>
          <input className="damiao-onboarding-field" value={draft.id} readOnly={Boolean(editing)} maxLength={64}
            onChange={(e) => change({ id: e.target.value })} placeholder="local-example" />
        </label>
        <label className="space-y-1"><span className="block">显示名称</span>
          <input className="damiao-onboarding-field" value={draft.name} maxLength={80} onChange={(e) => change({ name: e.target.value })} />
        </label>
      </div> : null}
      <label className="block space-y-1"><span className="block">Base URL</span>
        <input className="damiao-onboarding-field" value={draft.baseUrl} maxLength={2048}
          onChange={(e) => change({ baseUrl: e.target.value })} placeholder="https://gateway.example.invalid/v1" spellCheck={false} />
      </label>
      <fieldset className="space-y-1">
        <legend>{relay ? '专用凭据' : '鉴权方式'}</legend>
        <div className="flex flex-wrap gap-x-3 gap-y-1">
          {authModes.filter(({ value }) => !relay || value !== 'none').map(({ value, label }) => <label key={value} className="inline-flex items-center gap-1.5">
            <input type="radio" checked={draft.mode === value} onChange={() => change({ mode: value })} />{label}
          </label>)}
        </div>
        {draft.mode !== 'none' ? <input className="damiao-onboarding-field" autoComplete="off" value={draft.credential}
          aria-label={draft.mode === 'stored_key' ? '输入专用 API Key' : '输入环境变量名'} maxLength={draft.mode === 'stored_key' ? 4096 : 128}
          type={draft.mode === 'stored_key' ? 'password' : 'text'} spellCheck={false}
          placeholder={draft.mode === 'env_var' ? 'EXAMPLE_RELAY_API_KEY' : undefined}
          onChange={(e) => change({ credential: e.target.value })} /> : null}
      </fieldset>
      <label className="block space-y-1"><span className="block">{relay ? '模型 ID' : '模型 ID（每行一个）'}</span>
        {relay ? <input className="damiao-onboarding-field" value={draft.modelIds} maxLength={200}
          onChange={(e) => change({ modelIds: e.target.value })} spellCheck={false} /> :
          <textarea className="damiao-onboarding-field min-h-16" value={draft.modelIds} maxLength={20_100}
            onChange={(e) => change({ modelIds: e.target.value })} rows={3} spellCheck={false} />}
      </label>
      {relay ? <details className="space-y-2">
        <summary className="cursor-pointer text-[var(--damiao-text-secondary)]">
          <SlidersHorizontal className="mx-1 inline" size={14} strokeWidth={1.5} />高级选项：标识与协议 / 能力基准
        </summary>
        <label className="block space-y-1"><span className="block">提供方标识（默认自动分配）</span>
          <input className="damiao-onboarding-field" value={draft.id} maxLength={64}
            placeholder={relayIdPreview(draft.modelIds)} onChange={(e) => change({ id: e.target.value })} />
        </label>
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="space-y-1"><span className="block">能力基准提供方</span>
            <select className="damiao-onboarding-field" value={referenceProvider} onChange={(e) => {
              setReferenceProvider(e.target.value)
              change({ baseModelRef: null })
            }}>
              <option value="">不使用基准</option>
              {runtime.providers.filter(({ modelCount }) => modelCount > 0).map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>
          {referenceProvider ? <label className="space-y-1"><span className="block">能力基准模型</span>
            <select className="damiao-onboarding-field" value={draft.baseModelRef?.modelId ?? ''} onChange={(e) => {
              const model = referenceModels.find(({ id }) => id === e.target.value)
              change({ baseModelRef: model ? { provider: referenceProvider, modelId: model.id } : null })
            }}>
              <option value="">{reference.isPending ? '正在加载…' : '选择模型'}</option>
              {referenceModels.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label> : null}
        </div>
        {reference.isError ? <p role="alert">{formatApiError(reference.error)}</p> : null}
        {draft.baseModelRef ? <p>协议：{referenceModels.find(({ id }) => id === draft.baseModelRef?.modelId)?.api}。仅继承模型能力参数。</p> : protocolSelection}
        {activationChoice}
      </details> : <>{protocolSelection}{activationChoice}</>}
      {editing ? <label className="flex items-start gap-2">
        <input type="checkbox" checked={sharedChangeConfirmed} onChange={(event) => setSharedChangeConfirmed(event.target.checked)} />
        确认替换现有配置及可能与 Pi CLI 共享的凭据（{sharedCredentialFile}）。
      </label> : null}
    </fieldset> : <p className="damiao-onboarding-note">已保存：{saved.provider} / {saved.modelId}</p>}
    {wakeEnabled ? <IcebreakerDisclosure draft={disclosure} /> : <p className="text-[var(--damiao-text-muted)]">{probeCost}</p>}
    {validation ? <p role="alert" className="text-[var(--damiao-danger-text)]">{validation}</p> : null}
    <ModelActionFeedback state={feedback} />
    <div className="flex flex-wrap justify-end gap-2">
      <Button variant="ghost" disabled={busy} onClick={onClose}>{saved ? '完成' : '取消'}</Button>
      {!saved ? <Button disabled={busy} onClick={() => submit(false)}>仅保存配置</Button> : null}
      {saved && onSaved ? <Button disabled={busy} onClick={() => onSaved(saved.provider)}>选择生效模型</Button> : null}
      <Button variant="default" type={wakeEnabled ? 'button' : 'submit'} disabled={busy}
        onClick={wakeEnabled ? submitPrimary : undefined}>
        {busy ? '正在处理…' : saved ? '测试连通性' : wakeEnabled ? '连接并唤醒大喵' : draft.activate ? '连接并测试' : '保存并测试'}
      </Button>
    </div>
  </form>
}

export function CustomProviderDialog(props: EndpointProps) {
  const models = useProviderModels(props.runtime.api, props.editing?.id)
  const { editing } = props
  return <ModalDialog open title={props.kind === 'relay' ? '接入中转站' : editing ? '编辑自定义端点' : '新增自定义端点'}
    onOpenChange={(open) => { if (!open) props.onClose() }}>
    <div className="min-h-0 overflow-y-auto p-4 sm:p-5">
      {editing && !models.data ? <p role={models.isError ? 'alert' : 'status'}>
        {models.isError ? formatApiError(models.error) : '正在读取现有模型…'}
      </p> : <ProviderEndpointForm {...props} initial={editing ? {
        ...props.initial, id: editing.id, name: editing.name,
        mode: editing.customAuthMode ?? 'stored_key', modelIds: models.data?.models.map(({ id }) => id).join('\n') ?? '',
        api: APIs.find((api) => api === models.data?.models[0]?.api) ?? 'openai-completions',
      } : props.initial} />}
    </div>
  </ModalDialog>
}
