import { defaultAssistantName, defaultAssistantSoul, type AssistantSoul } from '@damiao/contracts'
import { useState, type FormEvent } from 'react'
import { useAssistantSoul, useUpdateAssistantSoul } from '../queries/hooks.js'
import type { ApiClient } from '../services/api.js'
import { formatApiError } from '../services/errors.js'
import { Button } from './ui/button.js'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card.js'

export function SoulSettingsPanel({ api }: { api: ApiClient }) {
  const soulQuery = useAssistantSoul(api, true)
  const update = useUpdateAssistantSoul(api)
  const [draft, setDraft] = useState<AssistantSoul | null>(null)
  const [feedback, setFeedback] = useState<{ error: boolean; text: string } | null>(null)
  const saved = soulQuery.data
  const form = draft ?? saved

  async function save(event: FormEvent) {
    event.preventDefault()
    if (!form?.name.trim() || !form.personality.trim() || update.isPending) return
    setFeedback(null)
    try {
      await update.mutateAsync({ name: form.name.trim(), personality: form.personality.trim() })
      setDraft(null)
      setFeedback({ error: false, text: '已保存，下一轮对话生效。' })
    } catch (error) {
      setFeedback({ error: true, text: formatApiError(error) })
    }
  }

  async function restoreDefault() {
    if (update.isPending) return
    setFeedback(null)
    try {
      await update.mutateAsync(defaultAssistantSoul)
      setDraft(null)
      setFeedback({ error: false, text: `已恢复默认 ${defaultAssistantName} 名称与人格。` })
    } catch (error) {
      setFeedback({ error: true, text: formatApiError(error) })
    }
  }

  return (
    <Card>
      <CardHeader className="flex flex-row items-center gap-3">
        <img src="/favicon-192x192.png" alt="" draggable={false} className="size-12 shrink-0 rounded-2xl object-cover shadow-sm" />
        <div>
          <CardTitle>名称与人格</CardTitle>
          <CardDescription>设置助手的称呼、语气与交流习惯。内容保存在本机的 SOUL.md。</CardDescription>
        </div>
      </CardHeader>
      <CardContent>
        {form ? (
          <form className="space-y-3" onSubmit={(event) => void save(event)}>
            <label className="block space-y-1 text-xs font-medium text-[var(--damiao-text-secondary)]">
              <span>助手名称</span>
              <input
                name="assistant-name"
                required
                maxLength={32}
                autoComplete="off"
                placeholder={defaultAssistantName}
                value={form.name}
                disabled={update.isPending}
                onChange={(event) => {
                  setDraft({ ...form, name: event.target.value })
                  setFeedback(null)
                }}
                className="damiao-field block h-9 w-full rounded-md border px-3 text-sm sm:max-w-xs"
              />
            </label>
            <label className="block space-y-1 text-xs font-medium text-[var(--damiao-text-secondary)]">
              <span>Soul 人格</span>
              <textarea
                name="assistant-personality"
                required
                maxLength={12000}
                rows={7}
                value={form.personality}
                disabled={update.isPending}
                onChange={(event) => {
                  setDraft({ ...form, personality: event.target.value })
                  setFeedback(null)
                }}
                className="damiao-field block w-full rounded-md border px-3 py-2 text-sm leading-6"
              />
            </label>
            <div className="flex flex-wrap items-center gap-3">
              <Button type="submit" size="sm" disabled={update.isPending || !form.name.trim() || !form.personality.trim()
                || (form.name.trim() === saved?.name && form.personality.trim() === saved.personality)}>
                {update.isPending ? '保存中…' : '保存名称与人格'}
              </Button>
              {feedback ? (
                <span role={feedback.error ? 'alert' : 'status'} className={feedback.error ? 'text-xs text-[var(--damiao-danger-text)]' : 'text-xs text-[var(--damiao-text-secondary)]'}>
                  {feedback.text}
                </span>
              ) : null}
            </div>
          </form>
        ) : soulQuery.isError ? (
          <div className="space-y-2">
            <p role="alert" className="text-xs text-[var(--damiao-danger-text)]">{formatApiError(soulQuery.error)}</p>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" size="sm" onClick={() => void soulQuery.refetch()}>重新读取</Button>
              <Button variant="outline" size="sm" disabled={update.isPending} onClick={() => void restoreDefault()}>
                {update.isPending ? '恢复中…' : `恢复默认 ${defaultAssistantName}`}
              </Button>
            </div>
            {feedback ? (
              <p role={feedback.error ? 'alert' : 'status'} className={feedback.error ? 'text-xs text-[var(--damiao-danger-text)]' : 'text-xs text-[var(--damiao-text-secondary)]'}>
                {feedback.text}
              </p>
            ) : null}
          </div>
        ) : <p role="status" className="text-xs text-[var(--damiao-text-muted)]">正在读取名称与人格…</p>}
      </CardContent>
    </Card>
  )
}
