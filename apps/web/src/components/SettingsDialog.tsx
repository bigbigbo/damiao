import {
  defaultAssistantName,
  type BrainModelSettings,
  type EffectiveBrainModel,
  type EventSeq,
  type SourceId,
  type Thread,
  type ThreadId,
  type ThinkingLevel,
} from '@damiao/contracts'
import {
  BellRing,
  Cat,
  Cpu,
  KeyRound,
  Puzzle,
  Plug,
  Radio,
  RefreshCw,
  RotateCcw,
  Save,
  Shield,
  SquareTerminal,
} from 'lucide-react'
import { useId, useMemo, useReducer, useState, type FormEvent } from 'react'
import { useModelAction } from '../hooks/useModelAction.js'
import type { SettingsTab } from '../machines/workspaceMachine.js'
import {
  useBrainModelSettings,
  useUpdateBrainModel,
} from '../queries/hooks.js'
import type { ProviderAuthRuntime } from '../queries/providerAuth.js'
import type { ApiClient } from '../services/api.js'
import type { ConversationNotifications } from '../services/conversationNotifications.js'
import { formatApiError } from '../services/errors.js'
import {
  describeBrainModelSource,
  formatEffectiveBrainModelLabel,
  formatShortTime,
} from '../services/payloads.js'
import {
  CHAT_FONT_SIZE_LABELS,
  CHAT_FONT_SIZE_PIXELS,
  CHAT_FONT_SIZES,
  useChatFontSize,
} from '../services/chatFontSize.js'
import { THEME_MODE_LABELS, THEME_MODES, useTheme } from '../services/theme.js'
import {
  groupModelsByProvider, initModelSettings, modelTarget, resetModelCommand, selectModelDefaults, selectModelForm,
  selectModelSettings, targetKey, updateModelSettings,
} from '../tea/modelSettings.js'
import { probeCost } from '../tea/providerAuth.js'
import { selectSettingsContent, selectSettingsNavigation, type SettingsNavigation } from '../tea/settingsNavigation.js'
import { ConnectorsSettingsPanel } from './ConnectorsSettingsPanel.js'
import { DataPrivacySettingsPanel } from './DataPrivacySettingsPanel.js'
import { HerdrSettingsPanel } from './HerdrSettingsPanel.js'
import { ProactiveSettings } from './ProactiveSettings.js'
import { SkillsSettingsPanel } from './SkillsSettingsPanel.js'
import { SensorsSettingsPanel } from './SensorsSettingsPanel.js'
import { NotificationSettings } from './NotificationSettings.js'
import { SoulSettingsPanel } from './SoulSettingsPanel.js'
import { ModelActionFeedback } from './ModelActionFeedback.js'
import { ProviderAuthPanel } from './ProviderAuthPanel.js'
import { CredentialBadges } from './ProviderSourceBadges.js'

export { ConnectorsSettingsPanel } from './ConnectorsSettingsPanel.js'
import { Badge } from './ui/badge.js'
import { Button } from './ui/button.js'
import { Select } from './ui/select.js'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card.js'
import { ModalDialog } from './ui/dialog.js'
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs.js'

export interface SettingsDialogProps {
  readonly open: boolean
  readonly activeTab: SettingsTab
  readonly focusConnectorId?: SourceId | null
  readonly api: ApiClient
  readonly connectionState: string
  readonly cursorSeq: EventSeq | null
  readonly hasToken: boolean
  readonly assistantName?: string
  readonly effectiveBrainModel?: EffectiveBrainModel | null
  readonly providerRuntime?: ProviderAuthRuntime
  readonly notifications: ConversationNotifications
  readonly onOpenChange: (open: boolean) => void
  readonly onSelectTab: (tab: SettingsTab, focusConnectorId?: SourceId | null) => void
  readonly onUpdateToken: (token: string) => void
  readonly onClearToken: () => void
  readonly onForceResync: () => void
  readonly onOpenThread: (id: ThreadId) => void
  readonly onReopenThread: (thread: Thread) => Promise<unknown>
}

const THINKING_LEVEL_OPTIONS: ReadonlyArray<{
  readonly value: ThinkingLevel | null
  readonly label: string
}> = [
  { value: null, label: '跟随默认' },
  { value: 'minimal', label: 'minimal' },
  { value: 'low', label: 'low' },
  { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' },
  { value: 'xhigh', label: 'xhigh' },
]

export interface ModelSettingsPanelProps {
  readonly api: ApiClient
  readonly hasToken: boolean
  readonly connectionState: string
  readonly cursorSeq: EventSeq | null
  readonly fallbackEffectiveBrainModel?: EffectiveBrainModel | null
  readonly settingsOverride?: BrainModelSettings | null
  readonly providerRuntime?: ProviderAuthRuntime
  readonly onUpdateToken: (token: string) => void
  readonly onClearToken: () => void
  readonly onForceResync: () => void
}

export function ModelSettingsPanel({
  api,
  hasToken,
  connectionState,
  cursorSeq,
  fallbackEffectiveBrainModel = null,
  settingsOverride,
  providerRuntime,
  onUpdateToken,
  onClearToken,
  onForceResync,
}: ModelSettingsPanelProps) {
  const settingsQuery = useBrainModelSettings(api, hasToken && settingsOverride === undefined)
  const updateBrainModelMutation = useUpdateBrainModel(api)

  const settings = settingsOverride !== undefined ? settingsOverride : (settingsQuery.data ?? null)
  const { effectiveModel, brainConfig, models } = selectModelSettings(settings, fallbackEffectiveBrainModel)
  const groupedModels = useMemo(() => groupModelsByProvider(models), [models])
  const baseline = useMemo(
    () => selectModelDefaults(brainConfig, effectiveModel, groupedModels),
    [brainConfig?.provider, brainConfig?.modelId, brainConfig?.thinkingLevel, brainConfig?.updatedAt,
      effectiveModel?.provider, effectiveModel?.modelId, groupedModels],
  )
  const [state, dispatch] = useReducer(updateModelSettings, baseline, initModelSettings)
  if (state.baseline !== baseline) dispatch({ type: 'defaultsChanged', baseline })
  const { selectedProvider, selectedModelId, selectedThinkingLevel, modelFeedback, tokenInput } = state
  const { providerOptions, modelsForSelectedProvider, activeDiscoveredModel, modelCommand, token } = selectModelForm(state, groupedModels)
  const target = effectiveModel?.modelReady === true ? modelTarget(effectiveModel) : null
  const currentProvider = providerRuntime?.providers.find(({ id }) => id === effectiveModel?.provider)
  const test = useModelAction(api, targetKey(target))

  async function submitModel(reset: boolean) {
    const command = reset ? resetModelCommand : modelCommand
    if (!command) {
      dispatch({ type: 'feedback', feedback: { tone: 'error', text: '请先选择有效的模型提供方与模型 ID。' } })
      return
    }
    dispatch({ type: 'feedback', feedback: null })
    try {
      const result = await updateBrainModelMutation.mutateAsync(command)
      const label = formatEffectiveBrainModelLabel(result.effectiveBrainModel)
      const text = reset ? `已恢复跟随 Pi 全局默认：${label}。` : `已保存秘书模型配置：${label}，下一轮对话立即生效。`
      dispatch({ type: 'feedback', feedback: { tone: 'ok', text } })
    } catch (error) {
      dispatch({ type: 'feedback', feedback: { tone: 'error', text: formatApiError(error) } })
    }
  }

  function handleSaveToken(event: FormEvent) {
    event.preventDefault()
    if (!token) return
    onUpdateToken(token)
    dispatch({ type: 'tokenChanged', value: '' })
  }

  return (
    <div className="space-y-4">
      <Card data-testid="brain-model-config-card">
        <CardHeader className="pb-2.5">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <CardTitle className="flex items-center gap-1.5">
                <Cpu className="h-4 w-4 text-[var(--damiao-text-muted)]" strokeWidth={1.5} />
                <span>秘书模型配置</span>
              </CardTitle>
              <CardDescription>
                动态指定秘书使用的主模型与思考强度；清空后自动回退至 Pi 全局默认设置。
              </CardDescription>
            </div>
            {effectiveModel ? (
              <Badge
                variant={effectiveModel.source === 'configured' ? 'dark' : 'outline'}
                data-testid="brain-model-source-badge"
              >
                {describeBrainModelSource(effectiveModel.source)}
              </Badge>
            ) : null}
          </div>
        </CardHeader>

        <CardContent className="space-y-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--damiao-border-default)] bg-[var(--damiao-surface-recessed)]/80 px-3 py-2.5">
            <div className="min-w-0">
              <div className="text-[11px] text-[var(--damiao-text-muted)]">当前生效模型</div>
              <div
                data-testid="effective-brain-model-label"
                className="mt-0.5 truncate font-mono text-xs font-semibold text-[var(--damiao-text-primary)]"
              >
                {formatEffectiveBrainModelLabel(effectiveModel)}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Badge variant="outline" className="font-mono text-[10px]">
                思考强度: {effectiveModel?.thinkingLevel ?? '默认'}
              </Badge>
              {brainConfig?.updatedAt ? (
                <span className="font-mono text-[10px] text-[var(--damiao-text-muted)]">
                  更新于 {formatShortTime(brainConfig.updatedAt)}
                </span>
              ) : null}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">{effectiveModel?.modelReady === true ? '模型已就绪'
              : effectiveModel?.modelReady === false ? '模型未就绪' : '模型状态尚未确认'}</Badge>
            {currentProvider ? <CredentialBadges provider={currentProvider} /> : null}
            <Button size="xs" disabled={!hasToken || !target || test.busy || updateBrainModelMutation.isPending}
              onClick={() => void test.run({ test: true, target })}>测试连通性</Button>
          </div>
          {target ? <p className="text-[var(--damiao-text-muted)]">{probeCost}</p> : null}
          <ModelActionFeedback state={test.state} />

          {settingsQuery.isError && !settings ? (
            <div className="rounded-md border border-[var(--damiao-danger-border)] bg-[var(--damiao-danger-surface)]/70 px-3 py-2 text-xs text-[var(--damiao-danger-text)]">
              模型列表加载失败：{formatApiError(settingsQuery.error)}
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-[var(--damiao-text-secondary)]">模型提供方 (Provider)</span>
                <Select
                  aria-label="模型提供方"
                  data-testid="brain-provider-select"
                  value={selectedProvider || null}
                  onValueChange={(provider) => dispatch({ type: 'providerSelected', provider, groups: groupedModels })}
                  disabled={!hasToken || updateBrainModelMutation.isPending || !providerOptions.length}
                  size="md"
                  className="font-mono"
                  placeholder="没有可用提供方"
                  options={providerOptions.map((provider) => ({ value: provider, label: provider }))}
                />
            </label>

            <label className="space-y-1">
              <span className="text-[11px] font-medium text-[var(--damiao-text-secondary)]">秘书模型 (Model)</span>
                <Select
                  aria-label="秘书模型"
                  data-testid="brain-model-select"
                  value={modelsForSelectedProvider.length ? selectedModelId || null : null}
                  onValueChange={(id) => dispatch({ type: 'modelChanged', id, selected: true })}
                  disabled={!hasToken || updateBrainModelMutation.isPending || !modelsForSelectedProvider.length}
                  size="md"
                  className="font-mono"
                  placeholder={modelsForSelectedProvider.length ? '请选择' : '没有可选模型'}
                  options={[
                    ...(modelsForSelectedProvider.length && selectedModelId && !activeDiscoveredModel
                      ? [{ value: selectedModelId, label: `${selectedModelId}（不可用）`, disabled: true }] : []),
                    ...modelsForSelectedProvider.map((model) => ({
                      value: model.id, label: `${model.name} (${model.id})${model.reasoning ? ' · 推理' : ''}`,
                    })),
                  ]}
                />
            </label>
          </div>

          {activeDiscoveredModel ? (
            <div className="rounded-md border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-card)] px-3 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-[var(--damiao-text-primary)]">{activeDiscoveredModel.name}</span>
                <Badge variant="outline" className="text-[10px]">
                  {activeDiscoveredModel.reasoning ? '支持思考强度' : '非推理模型'}
                </Badge>
              </div>
              {activeDiscoveredModel.recommendedFor ? (
                <p className="mt-1 text-[11px] leading-4 text-[var(--damiao-text-secondary)]">
                  适用建议：{activeDiscoveredModel.recommendedFor}
                </p>
              ) : null}
              {activeDiscoveredModel.strengths.length > 0 ? (
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {activeDiscoveredModel.strengths.map((item) => (
                    <Badge key={item} variant="default" className="text-[10px]">
                      {item}
                    </Badge>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="space-y-1.5">
            <div className="text-[11px] font-medium text-[var(--damiao-text-secondary)]">思考强度 (Thinking Level)</div>
            <div
              role="radiogroup"
              aria-label="思考强度"
              className="flex flex-wrap gap-1.5"
            >
              {THINKING_LEVEL_OPTIONS.map((option) => {
                const active = selectedThinkingLevel === option.value
                return (
                  <button
                    key={option.label}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    data-testid={`thinking-level-${option.value ?? 'default'}`}
                    disabled={!hasToken || updateBrainModelMutation.isPending}
                    onClick={() => dispatch({ type: 'thinkingChanged', level: option.value })}
                    className={`rounded-md border px-2.5 py-1 font-mono text-[11px] transition-colors cursor-pointer ${
                      active
                        ? 'border-[var(--damiao-choice-bg)] bg-[var(--damiao-choice-bg)] text-[var(--damiao-choice-text)]'
                        : 'border-[var(--damiao-border-default)] bg-[var(--damiao-surface-card)] text-[var(--damiao-text-secondary)] hover:bg-[var(--damiao-surface-subtle)]'
                    }`}
                  >
                    {option.label}
                  </button>
                )
              })}
            </div>
            {activeDiscoveredModel && !activeDiscoveredModel.reasoning && selectedThinkingLevel !== null ? (
              <p className="text-[11px] text-[var(--damiao-text-muted)]">
                所选模型未开启推理深度参数，后端运行时将自动忽略思考强度以避免请求报错。
              </p>
            ) : null}
          </div>

          {modelFeedback ? (
            <div
              className={`rounded-md border px-2.5 py-1.5 text-xs ${
                modelFeedback.tone === 'ok'
                  ? 'border-[var(--damiao-success-border)] bg-[var(--damiao-success-surface)]/70 text-[var(--damiao-success-text)]'
                  : 'border-[var(--damiao-danger-border)] bg-[var(--damiao-danger-surface)]/70 text-[var(--damiao-danger-text)]'
              }`}
            >
              {modelFeedback.text}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-0.5">
            <Button
              variant="outline"
              size="sm"
              data-testid="reset-brain-model-button"
              disabled={!hasToken || updateBrainModelMutation.isPending}
              onClick={() => void submitModel(true)}
            >
              <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span>恢复默认</span>
            </Button>
            <Button
              variant="default"
              size="sm"
              data-testid="save-brain-model-button"
              disabled={
                !hasToken
                || updateBrainModelMutation.isPending
                || !modelCommand
              }
              onClick={() => void submitModel(false)}
            >
              <Save className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span>{updateBrainModelMutation.isPending ? '保存中...' : '保存配置'}</span>
            </Button>
          </div>
        </CardContent>
      </Card>

      {providerRuntime ? <Card>
        <CardHeader>
          <CardTitle>提供方与凭据</CardTitle>
          <CardDescription>连接内置模型、本机服务或自定义端点。共享凭据也可能被 Pi CLI 使用。</CardDescription>
        </CardHeader>
        <CardContent><ProviderAuthPanel runtime={providerRuntime} effectiveModel={effectiveModel} /></CardContent>
      </Card> : null}

      <Card>
        <CardHeader className="pb-2.5">
          <CardTitle className="flex items-center gap-1.5">
            <KeyRound className="h-4 w-4 text-[var(--damiao-text-muted)]" strokeWidth={1.5} />
            <span>本机 Daemon 连接与凭证</span>
          </CardTitle>
          <CardDescription>
          访问凭证保存在当前站点的浏览器存储中，仅通过请求头发送。
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-xs">
          <div className="grid grid-cols-2 gap-3 rounded-md border border-[var(--damiao-border-default)] bg-[var(--damiao-surface-recessed)]/70 p-2.5">
            <div>
              <div className="text-[11px] text-[var(--damiao-text-muted)]">当前状态机</div>
              <div className="mt-0.5 font-mono text-[var(--damiao-text-primary)]">{connectionState}</div>
            </div>
            <div>
              <div className="text-[11px] text-[var(--damiao-text-muted)]">已同步事件游标</div>
              <div className="mt-0.5 font-mono text-[var(--damiao-text-primary)]">
                {cursorSeq !== null ? `#${cursorSeq}` : '未初始化'}
              </div>
            </div>
          </div>

          <form onSubmit={handleSaveToken} className="flex flex-wrap items-center gap-2">
            <input
              id="settings-daemon-token"
              name="daemon-token"
              aria-label="新的本机访问 Token"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={tokenInput}
              onChange={(event) => dispatch({ type: 'tokenChanged', value: event.target.value })}
              placeholder="粘贴新的 ~/.damiao/token"
              className="damiao-field h-8 min-w-0 basis-full px-2.5 font-mono text-xs sm:min-w-[200px] sm:flex-1"
            />
            <Button type="submit" variant="default" size="sm" disabled={!token}>
              应用并重连
            </Button>
            <Button variant="outline" size="sm" onClick={onForceResync} disabled={!hasToken}>
              <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span>重拉快照</span>
            </Button>
            <Button variant="danger" size="sm" onClick={onClearToken} disabled={!hasToken}>
              清除凭证
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  )
}

const SEGMENTED_GROUP_CLASS =
  'inline-flex gap-0.5 rounded-lg border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-subtle)] p-0.5'

const SEGMENTED_PILL_CLASS =
  'flex min-h-9 items-center justify-center whitespace-nowrap rounded-md px-2.5 text-xs font-medium text-[var(--damiao-text-secondary)] hover:text-[var(--damiao-text-primary)] peer-checked:bg-[var(--damiao-surface-active-pill)] peer-checked:text-[var(--damiao-text-primary)] peer-checked:shadow-[var(--damiao-shadow-pill)] peer-focus-visible:outline-2 peer-focus-visible:-outline-offset-2 peer-focus-visible:outline-[var(--damiao-focus-color)] dark:peer-checked:bg-[var(--damiao-choice-bg)] md:min-h-7'

function AppearanceSettings() {
  const { mode, setMode } = useTheme()
  const { size, px, setSize } = useChatFontSize()
  const themeLabelId = useId()
  const fontSizeLabelId = useId()

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-2 border-b border-[var(--damiao-border-hairline)] px-3 py-2 sm:px-5">
      <div className="flex flex-wrap items-center justify-between gap-2 max-sm:w-full">
        <span id={themeLabelId} className="text-xs font-medium">外观</span>
        <div role="radiogroup" aria-labelledby={themeLabelId} className={SEGMENTED_GROUP_CLASS}>
          {THEME_MODES.map((option) => (
            <label key={option} className="relative cursor-pointer">
              <input
                type="radio"
                name={themeLabelId}
                value={option}
                checked={mode === option}
                onChange={() => setMode(option)}
                className="peer sr-only"
              />
              <span className={SEGMENTED_PILL_CLASS}>
                {THEME_MODE_LABELS[option]}
              </span>
            </label>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 max-sm:w-full">
        <div className="flex items-center gap-1.5">
          <span id={fontSizeLabelId} className="text-xs font-medium">聊天字号</span>
          <span
            data-testid="chat-font-size-value"
            aria-live="polite"
            className="rounded-md bg-[var(--damiao-surface-subtle)] px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-[var(--damiao-text-muted)]"
          >
            {px}px
          </span>
        </div>
        <div
          role="radiogroup"
          aria-labelledby={fontSizeLabelId}
          data-testid="chat-font-size-radiogroup"
          className={SEGMENTED_GROUP_CLASS}
        >
          {CHAT_FONT_SIZES.map((option) => (
            <label key={option} className="relative cursor-pointer">
              <input
                type="radio"
                name={fontSizeLabelId}
                value={option}
                aria-label={`${CHAT_FONT_SIZE_LABELS[option]}，${CHAT_FONT_SIZE_PIXELS[option]} 像素`}
                checked={size === option}
                onChange={() => setSize(option)}
                className="peer sr-only"
              />
              <span className={SEGMENTED_PILL_CLASS}>
                {CHAT_FONT_SIZE_LABELS[option]}
              </span>
            </label>
          ))}
        </div>
      </div>
    </div>
  )
}

export function SettingsDialog({
  open,
  activeTab,
  api,
  connectionState,
  cursorSeq,
  hasToken,
  assistantName = defaultAssistantName,
  effectiveBrainModel = null,
  providerRuntime,
  notifications,
  focusConnectorId: controlledFocus,
  onOpenChange,
  onSelectTab,
  onUpdateToken,
  onClearToken,
  onForceResync,
  onOpenThread,
  onReopenThread,
}: SettingsDialogProps) {
  const { queriesEnabled, activePanel } = selectSettingsContent(open, hasToken, activeTab)
  const [localFocus, setLocalFocus] = useState<SourceId | null>(null)
  const focusConnectorId = controlledFocus === undefined ? localFocus : controlledFocus
  if (!open && localFocus !== null) setLocalFocus(null)

  function navigate(msg: SettingsNavigation) {
    const destination = selectSettingsNavigation(msg)
    if (controlledFocus === undefined) {
      setLocalFocus(destination.focusConnectorId)
      onSelectTab(destination.tab)
    } else {
      onSelectTab(destination.tab, destination.focusConnectorId)
    }
  }

  return (
    <ModalDialog
      open={open}
      onOpenChange={onOpenChange}
      title="设置"
      description="管理助手、模型、连接、感知、技能、Herdr、主动与通知，以及数据和隐私。"
      className="w-[calc(100%-1rem)] sm:w-[min(900px,calc(100vw-32px))]"
    >
      <AppearanceSettings />
      <Tabs
        value={activeTab}
        onValueChange={(next) => navigate({ type: 'tabSelected', tab: next as SettingsTab })}
        className="min-w-0 wrap-anywhere max-sm:[&_[role=tabpanel]]:p-3"
      >
        <TabsList aria-label="设置分类" className="flex-wrap px-2 sm:px-5">
          <TabsTrigger value="soul">
            <Cat className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span>助手</span>
          </TabsTrigger>
          <TabsTrigger value="model">
            <Cpu className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span>模型</span>
          </TabsTrigger>
          <TabsTrigger value="connectors" data-testid="settings-tab-connectors">
            <Plug className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span>连接</span>
          </TabsTrigger>
          <TabsTrigger value="sensors" data-testid="settings-tab-sensors">
            <Radio className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span>感知</span>
          </TabsTrigger>
          <TabsTrigger value="skills" data-testid="settings-tab-skills">
            <Puzzle className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span>技能</span>
          </TabsTrigger>
          <TabsTrigger value="herdr" data-testid="settings-tab-herdr">
            <SquareTerminal className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span>Herdr</span>
          </TabsTrigger>
          <TabsTrigger value="proactive" data-testid="settings-tab-proactive">
            <BellRing className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span>主动与通知</span>
          </TabsTrigger>
          <TabsTrigger value="privacy" data-testid="settings-tab-privacy">
            <Shield className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span>数据和隐私</span>
          </TabsTrigger>
        </TabsList>

        <TabsContent value="soul">
          {activePanel === 'soul' ? <SoulSettingsPanel api={api} /> : null}
        </TabsContent>

        <TabsContent value="model">
          {activePanel === 'model' ? <ModelSettingsPanel
            api={api}
            hasToken={hasToken}
            connectionState={connectionState}
            cursorSeq={cursorSeq}
            fallbackEffectiveBrainModel={effectiveBrainModel}
            providerRuntime={providerRuntime}
            onUpdateToken={onUpdateToken}
            onClearToken={onClearToken}
            onForceResync={onForceResync}
          /> : null}
        </TabsContent>

        <TabsContent value="connectors">
          {activePanel === 'connectors' ? (
            <ConnectorsSettingsPanel
              api={api}
              hasToken={queriesEnabled}
              assistantName={assistantName}
              focusConnectorId={focusConnectorId}
              onOpenSensors={(connectorId) => navigate({ type: 'connectorJump', tab: 'sensors', connectorId })}
            />
          ) : null}
        </TabsContent>

        <TabsContent value="sensors">
          {activePanel === 'sensors' ? (
            <SensorsSettingsPanel
              api={api}
              hasToken={queriesEnabled}
              focusConnectorId={focusConnectorId}
              onOpenConnectors={(connectorId) => navigate({ type: 'connectorJump', tab: 'connectors', connectorId })}
            />
          ) : null}
        </TabsContent>

        <TabsContent value="skills">
          {activePanel === 'skills' ? <SkillsSettingsPanel api={api} assistantName={assistantName} /> : null}
        </TabsContent>

        <TabsContent value="herdr">
          {activePanel === 'herdr' ? <HerdrSettingsPanel api={api} onOpenSkills={() => navigate({ type: 'tabSelected', tab: 'skills' })} /> : null}
        </TabsContent>

        <TabsContent value="proactive">
          {activePanel === 'proactive' ? (
            <div className="space-y-4">
              <NotificationSettings notifications={notifications} />
              {queriesEnabled ? <ProactiveSettings api={api} /> : null}
            </div>
          ) : null}
        </TabsContent>

        <TabsContent value="privacy">
          {activePanel === 'privacy' ? (
            <DataPrivacySettingsPanel
              api={api}
              onOpenThread={(id) => { onOpenChange(false); onOpenThread(id) }}
              onReopenThread={onReopenThread}
            />
          ) : null}
        </TabsContent>
      </Tabs>
    </ModalDialog>
  )
}
