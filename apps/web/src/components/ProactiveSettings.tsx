import type { ProactivePreferences } from '@damiao/contracts'
import { useState, type FormEvent } from 'react'
import { useProactiveRuns, useProactiveState, useUpdateProactivePreferences } from '../queries/hooks.js'
import type { ApiClient } from '../services/api.js'
import { formatApiError } from '../services/errors.js'
import { Button } from './ui/button.js'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card.js'

const engineLabels = {
  auto: '自动',
  main: '主模型',
  gemini: 'Gemini Decision',
  jev: 'Jev',
} satisfies Record<ProactivePreferences['engine'], string>

const engineOptions = [
  { value: 'auto', label: '自动（有凭据时先粗筛）' },
  { value: 'gemini', label: 'Gemini Decision' },
  { value: 'jev', label: 'Jev' },
  { value: 'main', label: '主模型（跳过粗筛）' },
] as const satisfies readonly { value: ProactivePreferences['engine']; label: string }[]

const fieldClass = 'damiao-field w-full rounded-md border px-2 py-1.5 text-sm'
const limits = [
  { key: 'windowHours', label: '来源保留时间（小时）', min: 24, max: 72, step: 1 },
  { key: 'dailyUsdCap', label: '每日预算（美元）', min: 0, max: 100, step: 'any' },
  { key: 'dailyMessages', label: '每日主动消息上限', min: 0, max: 100, step: 1 },
] as const
const usd = new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 })

function PreferencesForm({ api, preferences }: { api: ApiClient; preferences: ProactivePreferences }) {
  const [enabled, setEnabled] = useState<boolean>()
  const [muted, setMuted] = useState<boolean>()
  const [engine, setEngine] = useState<ProactivePreferences['engine']>()
  const [sources, setSources] = useState<string>()
  const [numbers, setNumbers] = useState<Partial<Record<(typeof limits)[number]['key'], string>>>({})
  const update = useUpdateProactivePreferences(api)
  const dirty = enabled !== undefined || muted !== undefined || engine !== undefined || sources !== undefined || Object.keys(numbers).length > 0

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const excludedSources = sources === undefined ? undefined : [...new Set(sources.split(/[,，\n]/).map((source) => source.trim()).filter(Boolean))]
    try {
      await update.mutateAsync({
        ...(enabled === undefined ? {} : { enabled }),
        ...(muted === undefined ? {} : { muted }),
        ...(engine === undefined ? {} : { engine }),
        ...(excludedSources === undefined ? {} : { excludedSources }),
        ...Object.fromEntries(Object.entries(numbers).map(([key, value]) => [key, Number(value)])),
      })
      setEnabled(undefined)
      setMuted(undefined)
      setEngine(undefined)
      setSources(undefined)
      setNumbers({})
    } catch {
      // The mutation error is rendered below the form.
    }
  }

  return (
    <form className="space-y-3" onSubmit={(event) => void save(event)}>
      <fieldset disabled={update.isPending} className="space-y-3">
        <div className="flex flex-wrap gap-4 text-sm">
          <label className="flex items-center gap-2"><input type="checkbox" checked={enabled ?? preferences.enabled} onChange={(event) => setEnabled(event.target.checked)} />启用主动功能</label>
          <label className="flex items-center gap-2"><input type="checkbox" checked={muted ?? preferences.muted} onChange={(event) => setMuted(event.target.checked)} />全局静音</label>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1 text-sm">
            <span>粗筛引擎</span>
            <select
              className={fieldClass}
              value={engine ?? preferences.engine}
              onChange={(event) => {
                const next = event.target.value as ProactivePreferences['engine']
                setEngine(next === preferences.engine ? undefined : next)
              }}
            >
              {engineOptions.map(({ value, label }) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </select>
          </label>
          {limits.map(({ key, label, min, max, step }) => (
            <label key={key} className="space-y-1 text-sm">
              <span>{label}</span>
              <input className={fieldClass} required type="number" min={min} max={max} step={step} value={numbers[key] ?? preferences[key]} onChange={(event) => setNumbers({ ...numbers, [key]: event.target.value })} />
            </label>
          ))}
        </div>
        <label className="block space-y-1 text-sm">
          <span>排除来源（以逗号分隔来源标识）</span>
          <input className={fieldClass} value={sources ?? preferences.excludedSources.join(', ')} onChange={(event) => setSources(event.target.value)} />
        </label>
      </fieldset>
      {update.isError ? <p role="alert" className="text-sm text-[var(--damiao-danger-text)]">{formatApiError(update.error)}</p> : null}
      <Button type="submit" disabled={!dirty || update.isPending}>{update.isPending ? '正在保存…' : '保存主动偏好'}</Button>
    </form>
  )
}

function RunDiagnostics({ api }: { api: ApiClient }) {
  const runs = useProactiveRuns(api)
  const data = runs.data
  return (
    <section className="space-y-2 border-t border-[var(--damiao-border-hairline)] pt-3 text-sm" aria-labelledby="proactive-runs-heading">
      <h3 id="proactive-runs-heading" className="font-medium">主动决策诊断</h3>
      {runs.isError ? (
        <p role="alert">暂时读不到主动决策诊断。 <Button size="xs" onClick={() => void runs.refetch()}>重试</Button></p>
      ) : !data ? <p role="status">正在读取主动决策诊断…</p> : null}
      {data && (
        <>
          <dl className="grid gap-1 text-[var(--damiao-text-secondary)] sm:grid-cols-2">
            <div><dt className="inline">最近运行引擎：</dt><dd className="inline">{data.engine ? engineLabels[data.engine] : '暂无'}</dd></div>
            <div><dt className="inline">统计日：</dt><dd className="inline">{data.dayKey}</dd></div>
            <div><dt className="inline">输入 / 输出 Token：</dt><dd className="inline">{data.inputTokens.toLocaleString()} / {data.outputTokens.toLocaleString()}</dd></div>
            <div><dt className="inline">已用预算：</dt><dd className="inline">{usd.format(data.costMicroUsd / 1_000_000)}</dd></div>
            <div><dt className="inline">已发送：</dt><dd className="inline">{data.sent}</dd></div>
          </dl>
          <h4 className="font-medium">最近运行</h4>
          {data.runs.length > 0 ? (
            <ul className="max-h-48 space-y-1 overflow-y-auto text-xs text-[var(--damiao-text-secondary)]">
              {data.runs.map((run) => (
                <li key={run.id} className="break-words">
                  <time dateTime={run.startedAt}>{new Date(run.startedAt).toLocaleString()}</time>
                  {run.finishedAt ? <> – <time dateTime={run.finishedAt}>{new Date(run.finishedAt).toLocaleTimeString()}</time></> : null}
                  {` · ${run.engine} · ${run.status}`}{run.reason ? ` · ${run.reason}` : null}
                </li>
              ))}
            </ul>
          ) : <p className="text-[var(--damiao-text-secondary)]">暂无运行记录。</p>}
        </>
      )}
    </section>
  )
}

export function ProactiveSettings({ api }: { api: ApiClient }) {
  const state = useProactiveState(api, true)
  return (
    <Card>
      <CardHeader>
        <CardTitle>主动偏好</CardTitle>
        <CardDescription>新动态可先经轻量 Decision 模型粗筛，命中后再唤醒主模型核查；定时巡检直通主模型。全局静音不会影响明确设置的定时任务。</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {state.data ? <PreferencesForm api={api} preferences={state.data.preferences} /> : state.isError ? (
          <p role="alert" className="text-sm">暂时读不到主动偏好。 <Button size="xs" onClick={() => void state.refetch()}>重试</Button></p>
        ) : <p role="status" className="text-sm">正在读取主动偏好…</p>}
        <RunDiagnostics api={api} />
      </CardContent>
    </Card>
  )
}
