import { defaultAssistantName } from '@damiao/contracts'
import { useCapabilities, useUpdateCapabilities } from '../queries/hooks.js'
import type { ApiClient } from '../services/api.js'
import { formatApiError } from '../services/errors.js'
import { Button } from './ui/button.js'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card.js'

export function SkillsSettingsPanel({ api, assistantName = defaultAssistantName }: { api: ApiClient; assistantName?: string }) {
  const query = useCapabilities(api)
  const mutation = useUpdateCapabilities(api)
  const snapshot = query.data
  const pending = mutation.isPending
  return <div className="space-y-3 text-xs" data-testid="skills-settings-panel">
    <Button size="xs" variant="outline" disabled={query.isFetching} onClick={() => void query.refetch()}>重扫技能</Button>
    {query.isPending ? <p role="status">正在读取技能…</p> : null}
    {query.error || mutation.error ? <p role="alert">{formatApiError(query.error ?? mutation.error)}</p> : null}
    {snapshot ? <>
      <Card>
        <CardHeader><CardTitle>Skill（{snapshot.skills.length}）</CardTitle><CardDescription>同名 Skill 优先使用 {assistantName} 自定义版本。开关仅影响 {assistantName}。</CardDescription></CardHeader>
        <CardContent className="divide-y divide-[var(--damiao-border-hairline)]">
          {!snapshot.skills.length ? <p className="text-[var(--damiao-text-muted)]">未发现 Skill。</p> : null}
          {snapshot.skills.map((skill) => <div className="space-y-1 py-2" key={skill.name}>
            <label className="flex items-center justify-between gap-2 font-medium">{skill.name}<input type="checkbox" checked={skill.enabled}
              aria-label={`启用 Skill ${skill.name}`} disabled={pending} onChange={(event) => mutation.mutate({ action: 'skill', name: skill.name, enabled: event.target.checked })} /></label>
            <p className="text-[var(--damiao-text-secondary)]">{skill.description}</p>
            <p className="break-all font-mono text-[var(--damiao-text-muted)]">{skill.path}</p>
            <p className="break-all text-[var(--damiao-text-muted)]">来源：{skill.sources.join(' · ')} · 默认{skill.defaultEnabled ? '开启' : '关闭'}</p>
          </div>)}
        </CardContent>
      </Card>
    </> : null}
  </div>
}
