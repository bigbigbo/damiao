import type { EffectiveBrainModel, LocalRuntimesProbeSnapshot, ProviderCatalogItem } from '@damiao/contracts'
import { ArrowLeft, Cable, Cloud, KeyRound, Monitor, Plus, RefreshCw, Search } from 'lucide-react'
import { useState } from 'react'
import { useProviderPanel } from '../hooks/useProviderPanel.js'
import { useLocalRuntimes, type ProviderAuthRuntime } from '../queries/providerAuth.js'
import {
  filterProviders, isActiveSession, providerCanSelect, providerError,
  sharedCredentialFile, wakeupMode, type EndpointDraft, type ProviderAuthState,
} from '../tea/providerAuth.js'
import { CustomProviderDialog, ProviderEndpointForm } from './CustomProviderDialog.js'
import { ProviderAuthInteraction } from './ProviderAuthInteraction.js'
import { ProviderModelPicker } from './ProviderModelPicker.js'
import { CredentialBadges } from './ProviderSourceBadges.js'
import { Button } from './ui/button.js'

const featured = [
  { id: 'anthropic', name: 'Claude', icon: Cloud },
  { id: 'openai', name: 'OpenAI', icon: KeyRound },
  { id: 'github-copilot', name: 'GitHub Copilot', icon: Monitor },
] as const
const filters: readonly { readonly value: ProviderAuthState['filter']; readonly label: string }[] = [
  { value: 'all', label: '全部类型' }, { value: 'configured', label: '已发现凭据' },
  { value: 'oauth', label: '支持 OAuth' }, { value: 'api_key', label: '支持 API Key' },
  { value: 'custom', label: '自定义端点' },
]

type Panel = ReturnType<typeof useProviderPanel>

function ProviderRow({ provider, panel }: { readonly provider: ProviderCatalogItem; readonly panel: Panel }) {
  const { state, login, navigate, dispatch } = panel
  const readOnly = (provider.origin === 'models_json' || provider.origin === 'extension') && !provider.editableCustom
  return <li className="damiao-onboarding-row">
    <div className="min-w-0 space-y-1">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <strong className="wrap-anywhere">{provider.name}</strong><CredentialBadges provider={provider} />
      </div>
      <p className="wrap-anywhere text-[var(--damiao-text-muted)]">{provider.id} · {provider.modelCount} 个模型
        {readOnly ? ' · 只读配置，请在 Pi 中管理' : ''}
      </p>
      {provider.configError ? <p className="text-[var(--damiao-warning-text)]">{provider.configError}</p> : null}
    </div>
    <div className="flex flex-wrap gap-1">
      {providerCanSelect(provider) ? <Button size="xs" disabled={state.busy}
        onClick={() => navigate({ type: 'models', providerId: provider.id })}>选模型</Button> : null}
      {!readOnly && provider.supportsOAuth ? <Button size="xs" variant="ghost" disabled={state.busy}
        onClick={() => login(provider, 'oauth')}>{provider.oauthLoginLabel || 'OAuth 登录'}</Button> : null}
      {!readOnly && provider.supportsApiKeyLogin ? <Button size="xs" variant="ghost" disabled={state.busy}
        onClick={() => login(provider, 'api_key')}>API Key</Button> : null}
      {!readOnly && provider.authStatus.sharedWithPiCli ? <Button size="xs" variant="ghost" disabled={state.busy}
        onClick={() => dispatch({ type: 'confirm', confirmation: { type: 'logout', provider } })}>登出</Button> : null}
      {provider.editableCustom ? <>
        <Button size="xs" variant="ghost" disabled={state.busy}
          onClick={() => navigate({ type: 'custom', provider })}>编辑</Button>
        <Button size="xs" variant="ghost" disabled={state.busy}
          onClick={() => dispatch({ type: 'confirm', confirmation: { type: 'delete', provider } })}>删除</Button>
      </> : null}
    </div>
  </li>
}

type Candidate = LocalRuntimesProbeSnapshot['candidates'][number]
function localDraft(candidate: Candidate, modelId: string): Partial<EndpointDraft> {
  return {
    id: `local-${candidate.runtime}-${candidate.baseUrl.includes('[::1]') ? 'ipv6' : 'ipv4'}`,
    name: `${candidate.runtime === 'ollama' ? 'Ollama' : 'vLLM'} 本机`,
    baseUrl: candidate.baseUrl, modelIds: modelId, api: candidate.api, mode: candidate.authMode,
  }
}

function LocalCandidate({ candidate, onConnect }: {
  readonly candidate: Candidate; readonly onConnect: (draft: Partial<EndpointDraft>) => void
}) {
  const [selected, setSelected] = useState('')
  const model = candidate.models.find(({ id }) => id === selected) ?? candidate.models[0]
  return <div className="damiao-onboarding-row">
    <div className="min-w-0">
      <p className="font-medium">{candidate.runtime === 'ollama' ? 'Ollama' : 'vLLM'}</p>
      <p className="wrap-anywhere font-mono text-[var(--damiao-text-secondary)]">{candidate.baseUrl}</p>
    </div>
    {model ? <div className="flex min-w-0 flex-wrap items-end gap-2">
      <label className="min-w-0 flex-1"><span className="sr-only">{candidate.baseUrl} 的模型</span>
        <select className="damiao-onboarding-field" value={model.id} onChange={(event) => setSelected(event.target.value)}>
          {candidate.models.map(({ id }) => <option key={id} value={id}>{id}</option>)}
        </select>
      </label>
      <Button onClick={() => onConnect(localDraft(candidate, model.id))}>使用本机模型</Button>
    </div> : <p>未发现可选模型，请先在本机服务中加载模型。</p>}
  </div>
}

export function ProviderAuthPanel({ runtime, wakeup = false, addMode = false, effectiveModel = null, wakeAfterConnection }: {
  readonly runtime: ProviderAuthRuntime
  readonly wakeup?: boolean
  readonly addMode?: boolean
  readonly effectiveModel?: EffectiveBrainModel | null
  readonly wakeAfterConnection?: import('../queries/onboarding.js').WakeAfterConnection | undefined
}) {
  const panel = useProviderPanel(runtime)
  const { state, view, navigate, dispatch } = panel
  const [local, setLocal] = useState<Partial<EndpointDraft> | undefined>()
  const home = () => { setLocal(undefined); navigate({ type: 'home' }) }
  const onboarding = wakeup && !addMode && effectiveModel?.modelReady !== true
  const guided = wakeup || addMode
  const endpointOpen = view.type === 'relay' || view.type === 'custom'
  const endpointInline = endpointOpen && guided && (view.type === 'relay' || !view.provider)
  const inWorkspace = view.type !== 'session' && view.type !== 'models' && (!guided || view.type === 'home')
  const pendingChoice = onboarding && wakeupMode(effectiveModel, runtime.providers) === 'choose_model'
  const showDiscovery = guided && !pendingChoice
  const probes = useLocalRuntimes(runtime.api, runtime.enabled && showDiscovery)
  const active = runtime.sessions.filter(isActiveSession)
  const session = view.type === 'session' ? runtime.sessions.find(({ sessionId }) => sessionId === view.id) : undefined
  const rows = filterProviders(runtime.providers, state)
  const onSaved = (providerId: string) => navigate({ type: 'models', providerId })

  function openFeatured(id: string) {
    const provider = runtime.providers.find((item) => item.id === id)
    if (!provider) return
    if (providerCanSelect(provider)) onSaved(provider.id)
    else if (provider.supportsOAuth) panel.login(provider, 'oauth')
    else if (provider.supportsApiKeyLogin) panel.login(provider, 'api_key')
  }

  return <section className="min-w-0 space-y-3 text-xs" aria-label="提供方与凭据">
    {state.feedback ? <p role="alert" data-error-kind={state.feedback.kind} className="text-[var(--damiao-danger-text)]">{state.feedback.text}</p> : null}
    {runtime.sessionError ? <p role="status">暂未取得最新授权状态：{providerError(runtime.sessionError).text}</p> : null}
    {state.confirmation ? <div className="damiao-onboarding-note space-y-2" role="alert">
      <p>{state.confirmation.type === 'overwrite' ? '替换凭据' : state.confirmation.type === 'logout' ? '移除凭据并登出' : '删除端点配置'}：
        {state.confirmation.provider.name}。此操作可能影响使用 {runtime.catalog?.sharedAuthFileLabel ?? sharedCredentialFile} 的 Pi CLI。</p>
      <div className="flex flex-wrap gap-2">
        <Button disabled={state.busy} onClick={() => dispatch({ type: 'confirm', confirmation: null })}>取消</Button>
        <Button variant="danger" disabled={state.busy} onClick={panel.confirm}>
          {state.confirmation.type === 'overwrite' ? '确认替换共享凭据' : state.confirmation.type === 'logout' ? '确认登出' : '确认删除'}
        </Button>
      </div>
    </div> : null}
    {!inWorkspace ? <div className="flex flex-wrap items-center gap-2">
      <Button size="xs" variant="ghost" onClick={home} disabled={state.busy}><ArrowLeft size={14} strokeWidth={1.5} />返回提供方</Button>
      <strong>{session ? runtime.providers.find(({ id }) => id === session.providerId)?.name ?? session.providerId
        : view.type === 'relay' ? '接入中转站' : view.type === 'custom' ? '自定义端点' : '选择生效模型'}</strong>
    </div> : null}
    {view.type === 'session' ? session ? <>
      <ProviderAuthInteraction session={session} busy={state.busy} onCancel={() => panel.cancel(session)}
        onRespond={(value) => panel.respond(session, value)} />
      {session.warning ? <Button size="xs" disabled={state.busy} onClick={panel.refresh}>
        <RefreshCw size={14} strokeWidth={1.5} />刷新凭据与模型
      </Button> : null}
      {session.status === 'succeeded' || session.status === 'synced_with_warning' ?
        <ProviderModelPicker key={session.sessionId} runtime={runtime} preferred={session.providerId}
          initialModel={session.autoSelectedModel?.modelId} wakeup={onboarding} connected wakeAfterConnection={onboarding ? wakeAfterConnection : undefined} /> : null}
    </> : <p role="status">该授权会话已不可用，请返回后重新发起。</p> : null}
    {view.type === 'models' ? <ProviderModelPicker key={view.providerId} runtime={runtime} preferred={view.providerId} wakeup={onboarding}
      wakeAfterConnection={onboarding ? wakeAfterConnection : undefined} /> : null}
    {endpointOpen ? (
      endpointInline
        ? <ProviderEndpointForm key={view.type} kind={view.type} runtime={runtime} initial={local}
          wakeup={onboarding} effectiveModel={effectiveModel} onClose={home} onSaved={onSaved}
          wakeAfterConnection={onboarding ? wakeAfterConnection : undefined} />
        : <CustomProviderDialog kind={view.type} runtime={runtime} editing={view.type === 'custom' ? view.provider : undefined}
          effectiveModel={effectiveModel} onClose={home} onSaved={onSaved} />
    ) : null}
    {inWorkspace ? <>
      {active.length ? <div className="flex flex-wrap items-center gap-2">
        <span>进行中的授权：</span>{active.map((item) => <Button key={item.sessionId} size="xs"
          onClick={() => navigate({ type: 'session', id: item.sessionId })}>
          {item.providerId} · {item.method === 'oauth' ? 'OAuth' : 'API Key'}
        </Button>)}
      </div> : null}
      {pendingChoice ? <ProviderModelPicker runtime={runtime} wakeup wakeAfterConnection={wakeAfterConnection} /> : null}
      {showDiscovery ? <>
        {probes.data?.candidates.length ? <div className="space-y-2">
          <h3 className="font-semibold">桌边发现的本机服务</h3>
          {probes.data.candidates.map((candidate) => <LocalCandidate key={candidate.baseUrl} candidate={candidate} onConnect={(draft) => {
            setLocal(draft)
            navigate({ type: 'custom' })
          }} />)}
        </div> : null}
        {probes.isError ? <p role="status" className="text-[var(--damiao-text-muted)]">暂未完成本机探测，仍可手动添加端点。</p> : null}
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" aria-label="常用提供方">
          {featured.map(({ id, name, icon: Icon }) => {
            const provider = runtime.providers.find((item) => item.id === id)
            return <Button key={id} className="h-auto min-h-12 flex-col gap-1 whitespace-normal py-2"
              disabled={state.busy || !provider || !(provider.supportsOAuth || provider.supportsApiKeyLogin || providerCanSelect(provider))}
              onClick={() => openFeatured(id)}><Icon size={16} strokeWidth={1.5} />{name}</Button>
          })}
          <Button className="h-auto min-h-12 flex-col gap-1 whitespace-normal py-2" disabled={state.busy}
            onClick={() => navigate({ type: 'relay' })}><Cable size={16} strokeWidth={1.5} />接入中转站</Button>
        </div>
      </> : null}
      <div className="flex flex-wrap items-end gap-2">
        <label className="min-w-32 flex-1">
          <span className="sr-only">搜索提供方</span>
          <span className="relative block">
            <Search className="pointer-events-none absolute left-2.5 top-2.5" size={14} strokeWidth={1.5} />
            <input type="search" className="damiao-onboarding-field pl-8!" value={state.search}
              placeholder="搜索内置提供方或自定义端点" onChange={(event) => dispatch({ type: 'search', value: event.target.value })} />
          </span>
        </label>
        <label><span className="sr-only">筛选提供方</span>
          <select className="damiao-onboarding-field" value={state.filter}
            onChange={(event) => dispatch({ type: 'filter', value: event.target.value as ProviderAuthState['filter'] })}>
            {filters.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <Button disabled={state.busy} onClick={panel.refresh}><RefreshCw size={14} strokeWidth={1.5} />刷新</Button>
      </div>
      {runtime.catalogLoading ? <p role="status">正在读取提供方与凭据…</p> : null}
      {runtime.catalogError || runtime.catalog?.modelsJsonError ? <p role="alert" className="text-[var(--damiao-warning-text)]">
        {runtime.catalogError ? providerError(runtime.catalogError).text : runtime.catalog?.modelsJsonError}
      </p> : null}
      {!runtime.catalogLoading && !rows.length ? <p>没有匹配的提供方。</p> : null}
      {rows.length ? <ul aria-label="提供方列表" className="max-h-64 space-y-1 overflow-y-auto overscroll-contain">
        {rows.map((provider) => <ProviderRow key={provider.id} provider={provider} panel={panel} />)}
      </ul> : null}
      <div className="flex flex-wrap gap-2">
        {!showDiscovery ? <Button disabled={state.busy} onClick={() => navigate({ type: 'relay' })}><Cable size={14} strokeWidth={1.5} />接入中转站</Button> : null}
        <Button disabled={state.busy || runtime.catalogLoading || Boolean(runtime.catalogError)}
          onClick={() => { setLocal(undefined); navigate({ type: 'custom' }) }}><Plus size={14} strokeWidth={1.5} />新增自定义端点</Button>
      </div>
    </> : null}
  </section>
}
