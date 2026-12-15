import type { ConfigFieldSchema, JsonValue } from '@damiao/contracts'
import { Eye, EyeOff } from 'lucide-react'
import { useId, useState, type FormEvent, type ReactNode } from 'react'
import { formatApiError } from '../services/errors.js'
import { Button } from './ui/button.js'

const fieldClass = 'damiao-field w-full rounded-md border px-2.5 py-1.5 text-xs'
const redacted = '********'
type Draft = Record<string, string | boolean | null>

export function SchemaConfigForm({ fields, config, hasSecrets = {}, pending = false, onSave, children, label = '保存配置' }: {
  readonly fields: readonly ConfigFieldSchema[]
  readonly config: Readonly<Record<string, JsonValue>>
  readonly hasSecrets?: Readonly<Record<string, boolean>>
  readonly pending?: boolean
  readonly onSave: (patch: Record<string, JsonValue>) => Promise<unknown>
  readonly children?: ReactNode
  readonly label?: string
}) {
  const formId = useId()
  const [draft, setDraft] = useState<Draft>({})
  const [visible, setVisible] = useState<Record<string, boolean>>({})
  const [feedback, setFeedback] = useState<{ error: boolean; text: string } | null>(null)
  const valueFor = (field: ConfigFieldSchema): string | boolean | null => {
    if (field.key in draft) return draft[field.key]!
    if (field.type === 'secret') return ''
    const value = config[field.key] ?? field.defaultValue
    if (field.type === 'boolean') return value === true
    if (field.type === 'string_list') return Array.isArray(value) ? value.join('\n') : ''
    return value == null ? '' : String(value)
  }
  function change(key: string, value: string | boolean | null) {
    setDraft((prev) => ({ ...prev, [key]: value }))
    setFeedback(null)
    if (value === null || value === '') setVisible((prev) => ({ ...prev, [key]: false }))
  }
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (pending) return
    setFeedback(null)
    try {
      const patch: Record<string, JsonValue> = {}
      for (const field of fields) {
        const value = valueFor(field)
        if (field.type === 'secret') {
          if (value === null) {
            patch[field.key] = null
          } else if (typeof value === 'string' && value.trim()) {
            if (value.includes(redacted)) {
              throw new Error(`${field.label} 请填写新密钥，不能提交脱敏占位符。`)
            }
            patch[field.key] = value.trim()
          } else if (field.required && !hasSecrets[field.key] && !config[field.key]) {
            throw new Error(`请填写${field.label}。`)
          }
          continue
        }
        const text = String(value ?? '').trim()
        if (field.required && field.type !== 'boolean' && !text) {
          throw new Error(`请填写${field.label}。`)
        }
        if (field.type === 'number') {
          if (!text) {
            if (field.key in draft) patch[field.key] = null
            continue
          }
          const number = Number(text)
          if (!Number.isFinite(number)) throw new Error(`${field.label} 必须为有效数字。`)
          patch[field.key] = number
        } else if (field.type === 'boolean') {
          patch[field.key] = value === true
        } else if (field.type === 'string_list') {
          patch[field.key] = [
            ...new Set(
              String(value ?? '')
                .split(/\r?\n/)
                .map((item) => item.trim())
                .filter(Boolean),
            ),
          ]
        } else {
          if (field.type === 'select' && text && !field.options?.some((option) => option.value === text)) {
            throw new Error(`请选择有效的${field.label}。`)
          }
          patch[field.key] = text
        }
      }
      await onSave(patch)
      setDraft({})
      setVisible({})
      setFeedback({ error: false, text: '配置已保存。' })
    } catch (error) { setFeedback({ error: true, text: formatApiError(error) }) }
  }
  return <form className="space-y-3 text-xs" onSubmit={(event) => void submit(event)}>
    <fieldset disabled={pending} className="min-w-0 space-y-3">
      {fields.map((field) => {
        const id = `${formId}-${field.key}`
        const value = valueFor(field)
        const stored = hasSecrets[field.key] ?? Boolean(config[field.key])
        const props = { id, name: field.key, 'aria-required': field.required, 'aria-describedby': field.description ? `${id}-help` : undefined }
        return <div key={field.key} className="space-y-1">
          <label htmlFor={id} className="block font-medium text-[var(--damiao-text-secondary)]">{field.label}{field.required ? '（必填）' : ''}</label>
          {field.type === 'boolean' ? <input {...props} type="checkbox" checked={value === true} onChange={(event) => change(field.key, event.target.checked)} />
            : field.type === 'select' ? <select {...props} className={fieldClass} value={String(value ?? '')} onChange={(event) => change(field.key, event.target.value)}>
              <option value="">请选择</option>{field.options?.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
            : field.type === 'string_list' ? (
              <textarea
                {...props}
                className={fieldClass}
                rows={3}
                placeholder={field.placeholder ?? '每行一个'}
                value={String(value ?? '')}
                onChange={(event) => change(field.key, event.target.value)}
              />
            )
            : <input {...props} className={fieldClass} type={field.type === 'secret' && !visible[field.key] ? 'password' : field.type === 'number' ? 'number' : 'text'}
              step={field.type === 'number' ? 'any' : undefined} autoComplete={field.type === 'secret' ? 'new-password' : 'off'}
              placeholder={field.type === 'secret' ? (stored ? '已设置，留空保留' : '输入新密钥') : field.placeholder}
              value={String(value ?? '')} onChange={(event) => change(field.key, event.target.value)} />}
          {field.type === 'secret' ? <div className="flex flex-wrap items-center gap-2">
            {typeof value === 'string' && value.length > 0 ? <Button type="button" size="xs" variant="ghost" aria-label={`${visible[field.key] ? '隐藏' : '显示'}${field.label}`} aria-pressed={Boolean(visible[field.key])} onClick={() => setVisible((prev) => ({ ...prev, [field.key]: !prev[field.key] }))}>
              {visible[field.key] ? <EyeOff aria-hidden="true" className="size-3.5" /> : <Eye aria-hidden="true" className="size-3.5" />} {visible[field.key] ? '隐藏' : '显示'}
            </Button> : null}
            {stored ? <Button type="button" size="xs" variant="outline" onClick={() => change(field.key, value === null ? '' : null)}>{value === null ? `撤销清除${field.label}` : `清除${field.label}`}</Button> : null}
            {value === null ? (
              <span role="status">
                {field.required ? '保存后清除密钥（该字段为必填，清除后连接将变为未配置）' : '保存后清除密钥'}
              </span>
            ) : null}
          </div> : null}
          {field.description ? <p id={`${id}-help`} className="text-[var(--damiao-text-muted)]">{field.description}</p> : null}
        </div>
      })}
      {children}
      <Button type="submit" size="sm">{pending ? '保存中…' : label}</Button>
    </fieldset>
    {feedback ? <p role={feedback.error ? 'alert' : 'status'} className={feedback.error ? 'text-[var(--damiao-danger-text)]' : 'text-[var(--damiao-text-secondary)]'}>{feedback.text}</p> : null}
  </form>
}
