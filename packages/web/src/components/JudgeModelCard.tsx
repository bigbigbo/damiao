import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { Effect } from 'effect'
import type { DiscoveredModel, ModelRef } from '@damiao/contracts'
import type { ApiClient } from '../services/api.js'
import { formatApiError } from '../services/errors.js'
import { Badge } from './ui/badge.js'
import { Button } from './ui/button.js'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card.js'

export function JudgeModelCard({ api, enabled, models }: {
  api: ApiClient; enabled: boolean; models: readonly DiscoveredModel[]
}) {
  const client = useQueryClient()
  const settings = useQuery({ queryKey: ['judge-model'], queryFn: ({ signal }) => Effect.runPromise(api.getJudgeModelSettings(signal)), enabled, refetchInterval: 30_000 })
  const config = useQuery({ queryKey: ['attention-config'], queryFn: ({ signal }) => Effect.runPromise(api.getAttentionConfig(signal)), enabled })
  const [mode, setMode] = useState<ModelRef['kind'] | 'follow'>('follow')
  const [selected, setSelected] = useState('')
  const [cap, setCap] = useState('1')
  const [level, setLevel] = useState<'eager' | 'normal' | 'quiet'>('normal')
  useEffect(() => {
    if (!settings.data) return
    const ref = settings.data.judge
    setMode(ref?.kind ?? 'follow')
    setSelected(ref ? JSON.stringify([ref.provider, ref.modelId]) : '')
  }, [settings.data?.judge?.provider, settings.data?.judge?.modelId, settings.data?.judge?.kind])
  useEffect(() => {
    if (!config.data) return
    setCap(String(config.data.judgeDailyCostCapUsd ?? 1))
    setLevel(config.data.interruptLevel ?? 'normal')
  }, [config.data?.judgeDailyCostCapUsd, config.data?.interruptLevel])
  const save = useMutation({
    mutationFn: async () => {
      const [provider, modelId] = selected ? JSON.parse(selected) as [string, string] : ['', '']
      const judge: ModelRef | null = mode === 'follow' ? null : { provider, modelId, kind: mode }
      await Effect.runPromise(api.updateJudgeModel({ judge, phrase: settings.data?.phrase ?? null }))
      await Effect.runPromise(api.updateAttentionConfig({ judgeDailyCostCapUsd: Number(cap), interruptLevel: level }))
    },
    onSuccess: async () => { await Promise.all([
      client.invalidateQueries({ queryKey: ['judge-model'] }), client.invalidateQueries({ queryKey: ['attention-config'] }),
    ]) },
  })
  const trial = useMutation({ mutationFn: (mode: 'samples' | 'recent') => Effect.runPromise(api.testJudge(mode)), onSettled: () => client.invalidateQueries({ queryKey: ['judge-model'] }) })
  const status = settings.data?.status
  const error = settings.error ?? config.error ?? save.error ?? trial.error
  const choices = mode === 'classifier'
    ? (settings.data?.classifierModels ?? []).map(({ provider, modelId }) => ({ provider, id: modelId, name: modelId }))
    : models
  const missingModel = selected && !choices.some(({ provider, id }) => JSON.stringify([provider, id]) === selected)
  const modelLabel = mode === 'classifier' ? '专用分类器' : '快速对话模型'
  const field = 'rounded-md border border-[var(--damiao-border-default)] bg-[var(--damiao-surface-card)] p-2 text-[var(--damiao-text-primary)]'
  return <Card data-testid="judge-model-card">
    <CardHeader>
      <CardTitle className="flex flex-wrap items-center justify-between gap-2">
        <span>决策模型</span>
        <Badge>{status?.degraded ? '已临时回退' : settings.data?.judge ? '专用' : '跟随秘书模型'}</Badge>
      </CardTitle>
      <CardDescription>用于判断新消息与提醒，不挂载工具，不开启会话，关闭思考。</CardDescription>
    </CardHeader>
    <CardContent className="space-y-3 text-xs text-[var(--damiao-text-secondary)]">
      {status?.reason ? <p role="status">{status.reason}{status.since ? ` · 起始时间 ${new Date(status.since).toLocaleString()}` : ''}</p> : null}
      {status ? <p>运行状态：{({ normal: '正常', degraded: '降级', paused: '暂停 / 有界兜底', draining: '排空积压' })[status.state]} · 今日 {status.callsToday} 次 · ${status.costTodayUsd.toFixed(4)} · 平均 {Math.round(status.averageLatencyMs)} ms</p> : null}
      <label className="grid gap-1">来源
        <select aria-label="决策模型来源" className={field} value={mode} onChange={(event) => {
          setMode(event.target.value as typeof mode)
          setSelected('')
        }} disabled={!enabled}>
          <option value="follow">跟随秘书模型（关闭思考）</option>
          <option value="chat">指定快速对话模型</option>
          <option value="classifier">专用决策模型</option>
        </select>
      </label>
      {mode !== 'follow' ? <label className="grid gap-1">{modelLabel}
        <select aria-label={modelLabel} className={field} value={selected} onChange={(event) => setSelected(event.target.value)}>
          <option value="">请选择模型</option>
          {missingModel ? <option value={selected}>{(JSON.parse(selected) as [string, string]).join(' / ')}（当前不可用）</option> : null}
          {choices.map((model) => <option key={`${model.provider}/${model.id}`} value={JSON.stringify([model.provider, model.id])}>{model.provider} / {model.name}</option>)}
        </select>
      </label> : null}
      {mode === 'classifier' && !choices.length ? <p>Pi 暂未报告可用分类器。可在 Pi 的 auth.json 或 models.json 中配置分类器。</p> : null}
      <div className="grid grid-cols-2 gap-3">
        <label className="grid gap-1">每日美元上限
          <input aria-label="每日美元上限" className={field} type="number" min="0" max="100" step="0.1" value={cap} onChange={(event) => setCap(event.target.value)} />
        </label>
        <label className="grid gap-1">提醒松紧
          <select aria-label="提醒松紧" className={field} value={level} onChange={(event) => setLevel(event.target.value as typeof level)}>
            <option value="eager">敏锐</option><option value="normal">适中</option><option value="quiet">克制</option>
          </select>
        </label>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={!enabled || !settings.data || !config.data || save.isPending || mode !== 'follow' && !selected || cap.trim() === '' || !Number.isFinite(Number(cap)) || Number(cap) < 0 || Number(cap) > 100} onClick={() => save.mutate()}>保存决策模型</Button>
        <Button size="sm" variant="outline" disabled={!enabled || trial.isPending} onClick={() => trial.mutate('samples')}>试判 3 条样例</Button>
        <Button size="sm" variant="outline" disabled={!enabled || trial.isPending} onClick={() => trial.mutate('recent')}>用最近 10 条真实消息试判</Button>
      </div>
      {trial.isPending ? <p role="status">试判中...</p> : null}
      {trial.data?.results.length === 0 ? <p role="status">没有可试判的真实消息</p> : null}
      {save.isSuccess ? <p role="status">决策模型设置已保存</p> : null}
      {error ? <p role="alert" className="text-[var(--damiao-danger-text)]">{formatApiError(error)}</p> : null}
      {trial.data ? <ol className="space-y-2" aria-label="试判结果">{trial.data.results.map((result, index) => <li key={index} className="rounded-md border border-[var(--damiao-border-default)] p-2">
        <p>{result.sample}</p><p className="text-[var(--damiao-text-primary)]">{result.verdict} · {result.summary}</p>
        <p>{result.latencyMs} ms · ${result.costUsd.toFixed(4)}</p>
      </li>)}</ol> : null}
    </CardContent>
  </Card>
}
