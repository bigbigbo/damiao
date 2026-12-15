import type { AttentionConfig } from '@damiao/contracts'
import { BellOff, Gauge } from 'lucide-react'
import { useAttentionConfig, useUpdateAttentionConfig } from '../queries/hooks.js'
import type { ApiClient } from '../services/api.js'
import { isMuted, MUTE_HOURS, muteLine } from '../services/attention.js'
import { formatApiError } from '../services/errors.js'
import { Button } from './ui/button.js'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card.js'

export interface AttentionSettingsPanelProps {
  readonly api: ApiClient
  readonly hasToken: boolean
  readonly configOverride?: AttentionConfig
}

export function AttentionSettingsPanel({ api, hasToken, configOverride }: AttentionSettingsPanelProps) {
  const configQuery = useAttentionConfig(api, hasToken && configOverride === undefined)
  const update = useUpdateAttentionConfig(api)
  const config = configOverride ?? configQuery.data
  const disabled = !hasToken || !config || update.isPending
  const muted = config ? isMuted(config.mutedUntil) : false
  const field = 'damiao-field h-8 rounded-md border px-2 text-xs'
  const error = update.error ?? (!config ? configQuery.error : null)

  return <Card data-testid="attention-settings-card">
    <CardHeader className="pb-2.5">
      <CardTitle className="flex items-center gap-1.5">
        <Gauge className="h-4 w-4 text-[var(--damiao-text-muted)]" strokeWidth={1.5} /> 待办提醒
      </CardTitle>
      <CardDescription>每天巡视三次，只在有值得关注的待办时提醒。</CardDescription>
    </CardHeader>
    <CardContent className="space-y-3 text-xs">
      <div className="flex flex-wrap gap-3">
        <label className="grid gap-1">提醒松紧
          <select className={field} disabled={disabled} value={config?.interruptLevel ?? 'normal'}
            onChange={(event) => update.mutate({ interruptLevel: event.target.value as 'eager' | 'normal' | 'quiet' })}>
            <option value="eager">敏锐</option><option value="normal">适中</option><option value="quiet">克制</option>
          </select>
        </label>
        {(['arrivalHour', 'wrapHour'] as const).map((key) => <label key={key} className="grid gap-1">
          {key === 'arrivalHour' ? '开始工作' : '结束工作'}
          <select className={field} disabled={disabled} value={config?.[key] ?? ''}
            onChange={(event) => update.mutate({ [key]: Number(event.target.value) })}>
            {Array.from({ length: 24 }, (_, hour) => <option key={hour} value={hour}>{String(hour).padStart(2, '0')}:00</option>)}
          </select>
        </label>)}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[var(--damiao-text-muted)]">{(config ? muteLine(config.mutedUntil) : null)
          ?? '静音期间仍会收到加急提醒、明确交代的结果和硬截止提醒。'}</p>
        <Button variant={muted ? 'subtle' : 'outline'} size="sm" data-testid="attention-mute" disabled={disabled}
          onClick={() => update.mutate({ mutedUntil: muted ? null : new Date(Date.now() + MUTE_HOURS * 3_600_000).toISOString() })}>
          <BellOff className="h-3.5 w-3.5" strokeWidth={1.5} /> {muted ? '取消静音' : `静音 ${MUTE_HOURS} 小时`}
        </Button>
      </div>
      <p className="text-[var(--damiao-text-muted)]">可在待办台管理已固定的规矩和屏蔽的来源，也可在主对话直接告诉大喵。</p>
      {error ? <p role="alert" className="text-[var(--damiao-danger-text)]">{formatApiError(error)}</p> : null}
    </CardContent>
  </Card>
}
