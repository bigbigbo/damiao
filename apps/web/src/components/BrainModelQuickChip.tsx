import type {
  DiscoveredModel,
  EffectiveBrainModel,
  ThinkingLevel,
  UpdateBrainModelConfig,
} from '@damiao/contracts'
import { Popover } from '@base-ui/react/popover'
import { Check, ChevronDown, Cpu, Search, Settings } from 'lucide-react'
import { useMemo, useReducer, useRef } from 'react'
import { useUpdateBrainModel } from '../queries/hooks.js'
import type { ProviderAuthRuntime } from '../queries/providerAuth.js'
import { formatApiError } from '../services/errors.js'
import {
  QUICK_EFFORT_OPTIONS,
  QUICK_MODEL_FILTER_THRESHOLD,
  displayModelName,
  filterQuickModels,
  formatContextWindow,
  initialQuickModelPopover,
  modelTarget,
  normalizeThinkingLevel,
  resolveNextThinkingLevel,
  shortModelName,
  targetKey,
  updateQuickModelPopover,
} from '../tea/modelSettings.js'
import { providerCanSelect } from '../tea/providerAuth.js'

export function BrainModelQuickChip({ model, models, runtime, onSettings }: {
  readonly model: EffectiveBrainModel | null
  readonly models: readonly DiscoveredModel[]
  readonly runtime: ProviderAuthRuntime
  readonly onSettings: () => void
}) {
  const [state, dispatch] = useReducer(updateQuickModelPopover, initialQuickModelPopover)
  const popupRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const saveSequence = useRef(0)
  const updateBrainModel = useUpdateBrainModel(runtime.api)
  const target = model?.modelReady === true ? modelTarget(model) : null
  const targetId = targetKey(target)
  const configured = useMemo(
    () => new Set(runtime.providers.filter(providerCanSelect).map(({ id }) => id)),
    [runtime.providers],
  )
  const providerNames = useMemo(
    () => new Map(runtime.providers.map(({ id, name }) => [id, name])),
    [runtime.providers],
  )
  const options = useMemo(
    () => models.filter(({ provider, id }) =>
      configured.has(provider) || (target?.provider === provider && target.modelId === id)),
    [models, configured, target?.provider, target?.modelId],
  )
  const showFilter = options.length > QUICK_MODEL_FILTER_THRESHOLD
  const filteredOptions = useMemo(
    () => showFilter ? filterQuickModels(options, state.query, providerNames) : options,
    [showFilter, options, state.query, providerNames],
  )
  const activeModel = useMemo(
    () => (target
      ? options.find(({ provider, id }) => provider === target.provider && id === target.modelId)
        ?? models.find(({ provider, id }) => provider === target.provider && id === target.modelId)
        ?? null
      : null),
    [target, options, models],
  )
  const currentThinkingLevel = normalizeThinkingLevel(model?.thinkingLevel)
  const contextLabel = formatContextWindow(activeModel?.contextWindow) ?? '未提供'
  const label = shortModelName(model, models)

  async function commitSelection(input: UpdateBrainModelConfig) {
    if (updateBrainModel.isPending) return
    const id = ++saveSequence.current
    dispatch({ type: 'saveStarted', id })
    try {
      await updateBrainModel.mutateAsync(input)
      dispatch({ type: 'saveSucceeded', id })
    } catch (error) {
      dispatch({ type: 'saveFailed', id, error: formatApiError(error) })
    }
  }

  function handleSelectModel(option: DiscoveredModel) {
    if (target && option.provider === target.provider && option.id === target.modelId) return
    void commitSelection({
      provider: option.provider,
      modelId: option.id,
      thinkingLevel: resolveNextThinkingLevel(option, model?.thinkingLevel),
    })
  }

  function handleSelectEffort(level: ThinkingLevel | null) {
    if (!target) return
    if (activeModel && !activeModel.reasoning) return
    if (currentThinkingLevel === level) return
    void commitSelection({
      provider: target.provider,
      modelId: target.modelId,
      thinkingLevel: level,
    })
  }

  function handleOpenSettings() {
    dispatch({ type: 'openChanged', open: false })
    onSettings()
  }

  return (
    <Popover.Root open={state.open} onOpenChange={(open) => dispatch({ type: 'openChanged', open })}>
      <Popover.Trigger className="damiao-model-chip text-[var(--damiao-text-secondary)]!" title={target ? `${target.provider} / ${target.modelId}` : label}>
        <Cpu size={14} strokeWidth={1.5} className="shrink-0" />
        <span className="truncate">{label}</span>
        <ChevronDown size={12} strokeWidth={1.5} className="shrink-0" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="top" align="end" sideOffset={8} className="z-30">
          <Popover.Popup
            ref={popupRef}
            initialFocus={showFilter ? undefined : popupRef}
            aria-label="切换模型"
            data-testid="brain-model-quick-popover"
            className="flex max-h-[min(var(--available-height,100dvh),calc(100dvh-1.5rem))] w-[min(340px,calc(100vw-1.5rem))] flex-col overflow-x-hidden overflow-y-auto overscroll-contain rounded-xl border border-[var(--damiao-border-default)] bg-[var(--damiao-bg-panel)] text-xs text-[var(--damiao-text-primary)] shadow-[var(--damiao-shadow-modal)] outline-none"
          >
            {options.length > 0 ? (
              <>
                {showFilter ? (
                  <div className="flex shrink-0 items-center gap-1.5 border-b border-[var(--damiao-border-hairline)] px-2.5 py-1.5 transition-colors focus-within:border-[color-mix(in_srgb,var(--damiao-focus-color)_60%,var(--damiao-border-hairline))]">
                    <Search size={13} strokeWidth={1.5} aria-hidden="true" className="shrink-0 text-[var(--damiao-text-secondary)]" />
                    <input
                      type="search"
                      value={state.query}
                      aria-label="筛选模型"
                      data-testid="quick-model-filter"
                      placeholder="筛选模型..."
                      onChange={(event) => dispatch({ type: 'queryChanged', value: event.target.value })}
                      onKeyDown={(event) => {
                        if (event.key !== 'ArrowDown' || event.nativeEvent.isComposing) return
                        const first = listRef.current?.querySelector('button')
                        if (!first) return
                        event.preventDefault()
                        first.focus()
                      }}
                      className="w-full min-w-0 bg-transparent text-xs text-[var(--damiao-text-primary)] placeholder:text-[var(--damiao-text-secondary)] outline-none focus:outline-none focus-visible:outline-none"
                    />
                  </div>
                ) : null}

                <div
                  ref={listRef}
                  role="group"
                  aria-label="可用模型"
                  data-testid="quick-model-list"
                  className="min-h-16 max-h-56 flex-1 overflow-y-auto p-1"
                >
                  {filteredOptions.length > 0 ? (
                    filteredOptions.map((option) => {
                      const key = targetKey({ provider: option.provider, modelId: option.id })
                      const active = key === targetId
                      const providerLabel = providerNames.get(option.provider) ?? option.provider
                      const ctxTag = formatContextWindow(option.contextWindow)
                      return (
                        <button
                          key={key}
                          type="button"
                          aria-pressed={active}
                          aria-disabled={updateBrainModel.isPending}
                          data-testid={`quick-model-option-${option.provider}-${option.id}`}
                          title={`${option.name} (${option.provider}/${option.id})`}
                          onClick={() => handleSelectModel(option)}
                          className={`flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--damiao-focus-color)] aria-disabled:cursor-wait ${
                            active
                              ? 'bg-[var(--damiao-surface-subtle-hover)] text-[var(--damiao-text-primary)]'
                              : 'text-[var(--damiao-text-secondary)] hover:bg-[var(--damiao-surface-hover)] hover:text-[var(--damiao-text-primary)]'
                          }`}
                        >
                          <span className="grid size-3.5 shrink-0 place-items-center text-[var(--damiao-text-primary)]">
                            {active ? <Check size={13} strokeWidth={2} aria-hidden="true" /> : null}
                          </span>
                          <span className={`min-w-0 flex-1 truncate ${active ? 'font-medium' : ''}`}>
                            {displayModelName(option)}
                          </span>
                          <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-[var(--damiao-text-secondary)]">
                            <span className="max-w-[7rem] truncate">{providerLabel}</span>
                            {ctxTag ? (
                              <span className="rounded border border-[var(--damiao-border-hairline)] bg-[var(--damiao-bg-panel)]/80 px-1 py-0.5 font-mono text-[10px] leading-none text-[var(--damiao-text-secondary)]">
                                {ctxTag}
                              </span>
                            ) : null}
                          </span>
                        </button>
                      )
                    })
                  ) : (
                    <p className="px-2.5 py-4 text-center text-[11px] text-[var(--damiao-text-secondary)]">
                      未找到匹配的模型
                    </p>
                  )}
                </div>

                <div className="shrink-0 space-y-2 border-t border-[var(--damiao-border-hairline)] px-3 py-2">
                  <div className="flex items-center justify-between gap-2" data-testid="quick-context-row">
                    <span className="text-[11px] text-[var(--damiao-text-secondary)]">Context</span>
                    <span
                      data-testid="quick-context-value"
                      className="font-mono text-[11px] text-[var(--damiao-text-secondary)]"
                    >
                      {contextLabel}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2" data-testid="quick-effort-row">
                    <span className="shrink-0 text-[11px] text-[var(--damiao-text-secondary)]">Effort</span>
                    {activeModel && !activeModel.reasoning ? (
                      <span
                        data-testid="quick-effort-unsupported"
                        className="text-[11px] text-[var(--damiao-text-secondary)]"
                      >
                        不支持
                      </span>
                    ) : !target ? (
                      <span className="text-[11px] text-[var(--damiao-text-secondary)]">未选择</span>
                    ) : (
                      <div
                        role="group"
                        aria-label="思考强度"
                        className="inline-flex flex-wrap items-center gap-0.5 rounded-lg border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-recessed)] p-0.5"
                      >
                        {QUICK_EFFORT_OPTIONS.map((option) => {
                          const checked = currentThinkingLevel === option.value
                          return (
                            <button
                              key={option.label}
                              type="button"
                              aria-pressed={checked}
                              aria-label={option.ariaLabel}
                              title={option.value === null ? '跟随默认' : option.label}
                              aria-disabled={updateBrainModel.isPending}
                              data-testid={`quick-effort-${option.value ?? 'default'}`}
                              onClick={() => handleSelectEffort(option.value)}
                              className={`cursor-pointer rounded-md px-1.5 py-0.5 text-[10.5px] leading-4 transition-colors focus-visible:outline-2 focus-visible:outline-[var(--damiao-focus-color)] aria-disabled:cursor-wait ${
                                option.value === null ? '' : 'font-mono'
                              } ${
                                checked
                                  ? 'bg-[var(--damiao-choice-bg)] font-medium text-[var(--damiao-choice-text)]'
                                  : 'text-[var(--damiao-text-secondary)] hover:text-[var(--damiao-text-primary)]'
                              }`}
                            >
                              {option.label}
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </div>
                </div>
              </>
            ) : (
              <div className="min-h-0 overflow-y-auto space-y-2 px-3 py-4 text-center" data-testid="quick-model-empty">
                <p className="text-xs text-[var(--damiao-text-secondary)]">尚无可用模型，请先配置提供方。</p>
                <button
                  type="button"
                  onClick={handleOpenSettings}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-[var(--damiao-border-default)] bg-[var(--damiao-surface-card)] px-2.5 py-1 text-[11px] font-medium text-[var(--damiao-text-primary)] transition-colors hover:bg-[var(--damiao-surface-subtle)] focus-visible:outline-2 focus-visible:outline-[var(--damiao-focus-color)]"
                >
                  前往模型设置
                </button>
              </div>
            )}

            <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--damiao-border-hairline)] px-2.5 py-1.5">
              {state.error ? (
                <p
                  role="alert"
                  data-testid="quick-model-error"
                  title={state.error}
                  className="min-w-0 flex-1 truncate text-[11px] text-[var(--damiao-danger-text)]"
                >
                  {state.error}
                </p>
              ) : (
                <span className="flex-1" />
              )}
              <button
                type="button"
                aria-label="模型设置"
                title="模型设置"
                data-testid="quick-model-settings-button"
                onClick={handleOpenSettings}
                className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--damiao-text-secondary)] transition-colors hover:bg-[var(--damiao-surface-hover)] hover:text-[var(--damiao-text-primary)] focus-visible:outline-2 focus-visible:outline-[var(--damiao-focus-color)]"
              >
                <Settings size={14} strokeWidth={1.5} aria-hidden="true" />
              </button>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  )
}
