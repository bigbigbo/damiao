import { defaultAssistantName, type QuoteRef } from '@damiao/contracts'
import { useSelector } from '@xstate/react'
import { Effect } from 'effect'
import { ArrowUp, Paperclip, Square, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { ComposerAttachment } from '../machines/composerMachine.js'
import type { ComposerPresence } from '../hooks/useProactivePresence.js'
import { useResolvedComposerSession } from '../hooks/useResolvedComposerSession.js'
import type { ComposerSession } from '../machines/composerSessions.js'
import type { ApiClient } from '../services/api.js'
import { formatApiError } from '../services/errors.js'
import { Button } from './ui/button.js'

export interface ComposerSubmission {
  readonly content: string
  readonly quote?: QuoteRef
}

export interface ComposerProps {
  readonly placeholder: string
  readonly ariaLabel?: string
  readonly disabled?: boolean
  readonly isRunning?: boolean
  readonly isStopping?: boolean
  readonly onStop?: () => void
  readonly testId?: string
  readonly assistantName?: string
  readonly session?: ComposerSession
  readonly presence?: ComposerPresence
  readonly modelReady?: boolean
  readonly modelChip?: ReactNode
  readonly onConfigureModel?: () => void
  readonly onCompositionChange?: (composing: boolean) => void
  readonly inputRef?: { current: HTMLTextAreaElement | null }
  readonly quote?: QuoteRef | null
  readonly onClearQuote?: (quote: QuoteRef) => void
  readonly uploadImage?: ApiClient['uploadImage']
  readonly onSubmit: (payload: ComposerSubmission) => Promise<string | void>
}

export function Composer({
  placeholder,
  ariaLabel = placeholder,
  disabled = false,
  isRunning = false,
  isStopping = false,
  onStop,
  testId,
  assistantName = defaultAssistantName,
  session,
  presence,
  modelReady,
  modelChip,
  onConfigureModel,
  onCompositionChange,
  inputRef,
  quote: externalQuote,
  onClearQuote,
  uploadImage,
  onSubmit,
}: ComposerProps) {
  const { actor, uploadSignal } = useResolvedComposerSession(session)
  const snapshot = useSelector(actor, (state) => state)
  const { send } = actor
  const fileInput = useRef<HTMLInputElement>(null)
  const [burst, setBurst] = useState(false)
  const [blocked, setBlocked] = useState(false)
  const burstTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const composing = useRef(false)

  const { draft, error, attachments, uploading, uploadError } = snapshot.context
  const quote = externalQuote === undefined ? snapshot.context.quote : externalQuote
  const isSubmitting = snapshot.matches('submitting')
  const hasContentToSend = Boolean(draft.trim() || attachments.length)
  const showStopButton = isRunning && Boolean(onStop) && !hasContentToSend
  if (modelReady !== false && blocked) setBlocked(false)
  const effectivePlaceholder = isRunning
    ? `${assistantName} 正在推进中，新消息将按顺序处理...`
    : placeholder

  const previousQuote = useRef(quote)
  useEffect(() => {
    if (quote && quote !== previousQuote.current && !disabled && !isSubmitting) textareaRef.current?.focus()
    previousQuote.current = quote
  }, [quote, disabled, isSubmitting])

  useEffect(() => () => clearTimeout(burstTimer.current), [])
  useEffect(() => () => presence?.stop(), [presence])
  useLayoutEffect(() => {
    const input = textareaRef.current
    if (!input) return
    input.style.height = 'auto'
    if (draft && input.scrollHeight > 0) input.style.height = `${Math.min(input.scrollHeight, 168)}px`
  }, [draft])

  function clearQuote() {
    if (quote && onClearQuote) onClearQuote(quote)
    else send({ type: 'CHANGE_QUOTE', quote: null })
  }

  async function addImages(files: readonly File[]) {
    if (!uploadImage || uploadSignal.aborted || !files.length || disabled || actor.getSnapshot().matches('submitting')) return
    send({ type: 'UPLOAD_STARTED', count: files.length })
    for (const file of files) {
      if (uploadSignal.aborted) return
      try {
        const uploaded = await Effect.runPromise(uploadImage(file, uploadSignal), { signal: uploadSignal })
        if (uploadSignal.aborted) return
        send({ type: 'UPLOAD_SUCCEEDED', attachment: { path: uploaded.path, name: file.name || uploaded.filename, file } })
      } catch (error) {
        if (uploadSignal.aborted) return
        send({ type: 'UPLOAD_FAILED', message: `${file.name || '图片'}：${formatApiError(error)}` })
      }
    }
  }

  async function triggerSubmit() {
    const current = actor.getSnapshot()
    const { draft, attachments, uploading } = current.context
    const quote = externalQuote === undefined ? current.context.quote : externalQuote
    const content = [draft.trim(), ...attachments.map(({ path }) => path)].filter(Boolean).join('\n')
    if (composing.current || !content || uploading > 0 || current.matches('submitting') || disabled || uploadSignal.aborted) return
    if (modelReady === false) {
      setBlocked(true)
      return
    }
    presence?.stop()
    clearTimeout(burstTimer.current)
    setBurst(true)
    burstTimer.current = setTimeout(() => setBurst(false), 600)
    send({ type: 'SUBMIT', hasAttachments: attachments.length > 0 })
    try {
      await onSubmit({ content, ...(quote ? { quote } : {}) })
      if (uploadSignal.aborted) return
      if (quote && onClearQuote) onClearQuote(quote)
      send({ type: 'SUBMIT_SUCCEEDED' })
    } catch (submitError) {
      if (uploadSignal.aborted) return
      send({ type: 'SUBMIT_FAILED', message: formatApiError(submitError) })
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !composing.current && !event.nativeEvent.isComposing && event.keyCode !== 229) {
      event.preventDefault()
      void triggerSubmit()
    }
  }

  return (
    <div className="damiao-composer-shell min-w-0" data-testid={testId}
      data-running={isRunning} data-burst={burst} onKeyDown={(event) => {
      if (event.key !== 'Escape' || composing.current || event.nativeEvent.isComposing || !quote || disabled || isSubmitting) return
      event.preventDefault()
      event.stopPropagation()
      clearQuote()
      textareaRef.current?.focus()
    }}>
      <div className="flow-root">
        {quote ? (
          <div className="mx-3 mt-2.5 flex items-center gap-2 rounded-xl border border-[var(--damiao-border-hairline)] border-l-[3px] border-l-[#d99b26] bg-[var(--damiao-surface-quote)] px-3 py-1.5 text-xs" data-testid="composer-quote">
            <span className="shrink-0 font-medium text-[var(--damiao-text-primary)]">回复 {quote.role === 'user' ? '你' : assistantName}</span>
            <span className="min-w-0 flex-1 truncate text-[var(--damiao-text-muted)]" title={quote.excerpt}>{quote.excerpt}</span>
            <Button variant="ghost" size="icon" className="size-5 shrink-0" disabled={disabled || isSubmitting} aria-label="取消引用" title="取消引用" onClick={() => {
              clearQuote()
              textareaRef.current?.focus()
            }}>
              <X className="size-3" strokeWidth={1.5} />
            </Button>
          </div>
        ) : null}
        {attachments.length ? (
          <ul aria-label="待发送图片" className="mx-3 mt-2.5 flex min-w-0 max-h-32 gap-2 overflow-auto px-1 py-1 md:flex-wrap">
            {attachments.map((attachment) => (
              <AttachmentPreview key={attachment.path} attachment={attachment} disabled={disabled || isSubmitting}
                onRemove={() => send({ type: 'REMOVE_ATTACHMENT', attachment })} />
            ))}
          </ul>
        ) : null}
        <textarea
          ref={(node) => { textareaRef.current = node; if (inputRef) inputRef.current = node }}
          id={testId ? `${testId}-input` : undefined}
          name={testId ?? 'composer-input'}
          aria-label={ariaLabel}
          rows={2}
          disabled={disabled}
          readOnly={isSubmitting}
          value={isSubmitting ? '' : draft}
          onChange={(event) => {
            send({ type: 'CHANGE_DRAFT', value: event.target.value })
            presence?.input()
          }}
          onCompositionStart={() => {
            composing.current = true
            onCompositionChange?.(true)
            presence?.startComposition()
          }}
          onCompositionUpdate={() => presence?.input()}
          onCompositionEnd={() => {
            if (!composing.current) return
            composing.current = false
            onCompositionChange?.(false)
            presence?.endComposition()
          }}
          onBlur={() => {
            if (composing.current) onCompositionChange?.(false)
            composing.current = false
            presence?.stop()
          }}
          onKeyDown={handleKeyDown}
          onPaste={(event) => {
            if (!uploadImage) return
            const files = Array.from(event.clipboardData.files).filter((file) => file.type.startsWith('image/'))
            const images = files.length > 0 ? files : Array.from(event.clipboardData.items).flatMap((item) => {
              const file = item.kind === 'file' && item.type.startsWith('image/') ? item.getAsFile() : null
              return file ? [file] : []
            })
            if (!images.length) return
            event.preventDefault()
            void addImages(images)
          }}
          placeholder={effectivePlaceholder}
          className="block max-h-[168px] w-full resize-none bg-transparent px-3 pt-3 pb-1 text-[16px] leading-5 text-[var(--damiao-text-primary)] placeholder:text-[var(--damiao-text-muted)] focus:outline-none disabled:opacity-60 md:px-4 md:text-[13.5px]"
        />

        {error ? (
          <div className="mx-3 mb-1 rounded-md border border-[var(--damiao-danger-border)] bg-[var(--damiao-danger-surface)]/70 px-2.5 py-1 text-xs text-[var(--damiao-danger-text)]">
            {error}
          </div>
        ) : null}

        {blocked && modelReady === false ? <div role="alert" className="mx-3 mb-1 flex flex-wrap items-center gap-x-2 rounded-md bg-[var(--damiao-warning-surface)] px-2.5 py-1 text-xs text-[var(--damiao-warning-text)]">
          <span>先连接模型再发送。草稿和附件已保留。</span>
          {onConfigureModel ? <Button variant="ghost" size="xs" onClick={onConfigureModel}>去配置模型</Button> : null}
        </div> : null}
        {uploading > 0 ? <p role="status" className="mx-4 text-xs text-[var(--damiao-text-secondary)]">正在上传图片 ({uploading})</p> : null}
        {uploadError ? <p role="alert" className="mx-4 text-xs text-[var(--damiao-danger-text)]">{uploadError}</p> : null}

        <div className="flex items-center justify-between gap-2 px-2.5 py-2">
          <div className="flex min-w-0 items-center gap-1">
            {uploadImage ? (
              <>
                <input ref={fileInput} type="file" accept="image/*" multiple hidden
                  disabled={disabled || isSubmitting} onChange={(event) => {
                    const files = Array.from(event.currentTarget.files ?? [])
                    event.currentTarget.value = ''
                    void addImages(files)
                  }} />
                <Button
                  variant="ghost"
                  size="icon"
                  disabled={disabled || isSubmitting}
                  title="上传图片"
                  aria-label="上传图片"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => fileInput.current?.click()}
                  className="size-10 rounded-full text-[var(--damiao-text-secondary)] md:size-7"
                >
                  <Paperclip className="h-3.5 w-3.5" strokeWidth={1.5} />
                </Button>
              </>
            ) : null}
            <span className="hidden pl-1 text-[11px] text-[var(--damiao-text-muted)] sm:inline">
              {isRunning ? 'Enter 发送并排队 / Shift+Enter 换行' : 'Enter 发送 / Shift+Enter 换行'}
            </span>
          </div>

          <div className="ml-auto flex min-w-0 items-center gap-1.5">
            {modelChip}
            {showStopButton ? (
              <Button
                variant="default"
                size="icon"
                data-testid={testId ? `${testId}-stop` : 'composer-stop'}
                disabled={isStopping}
                aria-label={isStopping ? '停止中' : '停止生成'}
                title={isStopping ? '正在停止当前推理回合...' : '停止当前推理回合'}
                onMouseDown={(event) => event.preventDefault()}
                onClick={onStop}
                className="size-10 rounded-full md:size-8"
              >
                <Square className="h-3 w-3 fill-current" strokeWidth={1.75} />
              </Button>
            ) : (
              <Button
                variant="default"
                size="icon"
                disabled={disabled || isSubmitting || uploading > 0 || !hasContentToSend}
                aria-label="发送消息"
                title={isRunning ? '发送并排队' : '发送消息'}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => void triggerSubmit()}
                className="size-10 rounded-full disabled:border-transparent disabled:bg-[var(--damiao-surface-disabled)] disabled:bg-none disabled:text-[var(--damiao-text-muted)] disabled:opacity-70 disabled:shadow-none md:size-8"
              >
                <ArrowUp className="h-3.5 w-3.5" strokeWidth={1.75} />
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}


function AttachmentPreview({ attachment, disabled, onRemove }: {
  attachment: ComposerAttachment
  disabled: boolean
  onRemove: () => void
}) {
  const [preview, setPreview] = useState<string>()
  useEffect(() => {
    const url = URL.createObjectURL(attachment.file)
    setPreview(url)
    return () => URL.revokeObjectURL(url)
  }, [attachment.file])
  return (
    <li className="flex min-w-0 max-w-full shrink-0 items-center gap-2 rounded-xl border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-subtle)] p-1 pr-1.5">
      <img src={preview} alt="" className="size-9 shrink-0 rounded-lg bg-[var(--damiao-surface-card)] object-cover" />
      <span title={attachment.name} className="min-w-0 max-w-36 truncate text-xs text-[var(--damiao-text-secondary)]">{attachment.name}</span>
      <Button variant="ghost" size="icon" className="size-6 shrink-0 rounded-full" disabled={disabled}
        aria-label={`移除图片 ${attachment.name}`} title="移除图片" onClick={onRemove}>
        <X className="size-3" strokeWidth={1.5} />
      </Button>
    </li>
  )
}
