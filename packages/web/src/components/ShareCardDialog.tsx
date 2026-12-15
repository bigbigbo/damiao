import { Dialog } from '@base-ui/react/dialog'
import type { Message } from '@damiao/contracts'
import { Check, Copy, Download, LoaderCircle, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import {
  copyShareCard,
  defaultShareCardWidth,
  formatShareDate,
  saveShareCard,
  shareCardFilename,
  SHARE_CARD_THEMES,
  SHARE_CARD_WIDTHS,
  type ShareCardTheme,
  type ShareCardWidth,
} from '../lib/share-card.js'
import { MarkdownContent } from './MarkdownContent.js'
import { Button } from './ui/button.js'

export interface ShareCardSelection {
  readonly id: number
  readonly message: Message
  readonly question: string | undefined
  readonly trigger: HTMLButtonElement
}

const previewPadding = 24
const widthLabels = { standard: '标准', wide: '宽幅' } as const
const toggleClass = 'gap-1.5 whitespace-nowrap aria-checked:text-[var(--damiao-text-primary)]'
const segmentClass = 'rounded-md border-0 font-normal aria-pressed:bg-[var(--damiao-surface-card)] aria-pressed:font-medium aria-pressed:text-[var(--damiao-text-primary)] aria-pressed:shadow-sm'

function ShareSwitch({ label, checked, onChange, disabled }: {
  readonly label: string
  readonly checked: boolean
  readonly onChange: (checked: boolean) => void
  readonly disabled: boolean
}) {
  return (
    <Button size="xs" variant="ghost" role="switch" aria-checked={checked} className={toggleClass}
      disabled={disabled} onClick={() => onChange(!checked)}>
      <span aria-hidden="true" data-checked={checked}
        className="relative h-3.5 w-6 rounded-full bg-[var(--damiao-border-default)] data-[checked=true]:bg-[#866644] dark:data-[checked=true]:bg-[#a1815b]">
        <span className="absolute top-0.5 left-0.5 size-2.5 rounded-full bg-white transition-transform motion-reduce:transition-none"
          style={{ transform: checked ? 'translateX(10px)' : undefined }} />
      </span>
      {label}
    </Button>
  )
}

export function ShareCardDialog({ selection: { message, question, trigger }, onClosed }: {
  readonly selection: ShareCardSelection
  readonly onClosed: () => void
}) {
  const [theme, setTheme] = useState<ShareCardTheme>('paper')
  const [width, setWidth] = useState<ShareCardWidth>(() => message.role === 'user' ? 'standard' : defaultShareCardWidth(message.content))
  const [showDate, setShowDate] = useState(true)
  const [includeQuestion, setIncludeQuestion] = useState(false)
  const [viewportWidth, setViewportWidth] = useState<number>(SHARE_CARD_WIDTHS.wide + previewPadding)
  const [cardHeight, setCardHeight] = useState<number>()
  const [operation, setOperation] = useState<'copy' | 'save' | null>(null)
  const [copied, setCopied] = useState(false)
  const [feedback, setFeedback] = useState('')
  const cardRef = useRef<HTMLDivElement>(null)
  const exporting = useRef(false)

  const observeViewport = useCallback((viewport: HTMLDivElement | null) => {
    if (!viewport || typeof ResizeObserver === 'undefined') return
    const measure = () => {
      const width = viewport.clientWidth
      if (width > 0) setViewportWidth(width)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [])

  const observeCard = useCallback((node: HTMLDivElement | null) => {
    cardRef.current = node
    if (!node || typeof ResizeObserver === 'undefined') return
    setCardHeight(node.offsetHeight)
    const observer = new ResizeObserver(() => setCardHeight(node.offsetHeight))
    observer.observe(node, { box: 'border-box' })
    return () => {
      observer.disconnect()
      cardRef.current = null
    }
  }, [])

  useEffect(() => {
    if (!copied) return
    const timeout = setTimeout(() => setCopied(false), 2_000)
    return () => clearTimeout(timeout)
  }, [copied])

  function clearFeedback() {
    setCopied(false)
    setFeedback('')
  }

  async function exportImage(kind: 'copy' | 'save') {
    const node = cardRef.current
    if (!node || exporting.current) return
    exporting.current = true
    setOperation(kind)
    clearFeedback()
    try {
      if (kind === 'save') {
        await saveShareCard(node, shareCardFilename(message))
      } else {
        const result = await copyShareCard(node)
        if (result === 'copied') setCopied(true)
        else setFeedback(result === 'unavailable'
          ? '当前浏览器不支持复制图片，请使用「保存 PNG」。'
          : '剪贴板写入失败，请使用「保存 PNG」。')
      }
    } catch (error) {
      console.error(`Share card ${kind} failed`, error)
      setFeedback(kind === 'copy' ? '生成图片失败，请重试或使用「保存 PNG」。' : '保存 PNG 失败，请重试。')
    } finally {
      exporting.current = false
      setOperation(null)
    }
  }

  const palette = SHARE_CARD_THEMES[theme]
  const pixels = SHARE_CARD_WIDTHS[width]
  const previewScale = Math.min(1, Math.max(1, viewportWidth - previewPadding) / pixels)
  const date = formatShareDate(message.createdAt)
  const cardStyle = {
    width: pixels,
    '--share-canvas': palette.canvas,
    '--share-surface': palette.surface,
    '--share-text': palette.text,
    '--share-muted': palette.muted,
    '--share-accent': palette.accent,
    '--share-border': palette.border,
    '--share-code': palette.code,
    '--share-link': palette.link,
    '--share-shadow': palette.shadow,
  } as CSSProperties

  return (
    <Dialog.Root defaultOpen onOpenChange={(open, details) => {
      if (!open && exporting.current) details.cancel()
    }} onOpenChangeComplete={(open) => { if (!open) onClosed() }}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-[var(--damiao-overlay-scrim)] backdrop-blur-[3px]" />
        <Dialog.Popup data-testid="share-card-dialog" finalFocus={() => trigger.isConnected ? trigger : true}
          className="damiao-modal fixed z-50 flex w-[min(720px,calc(100%-24px))] min-w-0 flex-col overflow-hidden rounded-2xl border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-card)] text-[var(--damiao-text-primary)] shadow-[var(--damiao-shadow-modal)] outline-none">
          <header className="shrink-0 border-b border-[var(--damiao-border-hairline)] px-3 pt-2 pb-3 sm:px-5">
            <div className="mb-1.5 flex items-center justify-between">
              <Dialog.Title className="text-sm font-semibold">分享消息</Dialog.Title>
              <Dialog.Close aria-label="关闭分享" disabled={operation !== null} render={<Button size="icon" variant="ghost" />}>
                <X className="size-4" strokeWidth={1.5} />
              </Dialog.Close>
            </div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
              <div role="group" aria-label="卡片主题" className="flex gap-0.5 rounded-lg bg-[var(--damiao-surface-subtle)] p-0.5">
                {(Object.keys(SHARE_CARD_THEMES) as ShareCardTheme[]).map((id) => {
                  const { canvas, accent, label } = SHARE_CARD_THEMES[id]
                  return (
                    <Button key={id} size="xs" variant="ghost" className={segmentClass} aria-pressed={id === theme}
                      disabled={operation !== null} onClick={() => { if (id !== theme) { setTheme(id); clearFeedback() } }}>
                      <span aria-hidden="true" className="size-3 rounded-full border border-black/10 dark:border-white/15"
                        style={{ backgroundImage: `linear-gradient(135deg, ${canvas} 55%, ${accent} 55%)` }} />
                      {label}
                    </Button>
                  )
                })}
              </div>
              <div role="group" aria-label="卡片宽度" className="flex gap-0.5 rounded-lg bg-[var(--damiao-surface-subtle)] p-0.5">
                {(Object.keys(SHARE_CARD_WIDTHS) as ShareCardWidth[]).map((id) => (
                  <Button key={id} size="xs" variant="ghost" className={segmentClass} aria-pressed={id === width}
                    disabled={operation !== null} onClick={() => { if (id !== width) { setWidth(id); clearFeedback() } }}>{widthLabels[id]}</Button>
                ))}
              </div>
              <div className="flex flex-wrap items-center sm:ml-auto">
                <ShareSwitch label="显示日期" checked={showDate} onChange={(checked) => { setShowDate(checked); clearFeedback() }} disabled={operation !== null} />
                {question ? (
                  <ShareSwitch label="附带提问" checked={includeQuestion} onChange={(checked) => { setIncludeQuestion(checked); clearFeedback() }} disabled={operation !== null} />
                ) : null}
              </div>
            </div>
          </header>

          <div ref={observeViewport} tabIndex={0} role="region" aria-label="卡片预览"
            className="min-h-0 overflow-x-hidden overflow-y-auto overscroll-contain bg-[var(--damiao-surface-recessed)] py-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--damiao-focus-color)] motion-safe:scroll-smooth sm:py-5">
            <div className="mx-auto overflow-clip" style={{ width: pixels * previewScale, height: cardHeight === undefined ? undefined : Math.ceil(cardHeight * previewScale) }}>
              <div style={{ width: pixels, transform: `scale(${previewScale})`, transformOrigin: 'top left' }}>
                <div ref={observeCard} data-testid="share-card" data-theme={theme} data-width={width} className="share-card" style={cardStyle}>
                  <article className="share-card-paper">
                    {includeQuestion && question
                      ? <p className="share-card-question">{question}</p>
                      : <div className="share-card-rule" aria-hidden="true" />}
                    {message.role === 'user'
                      ? <p className="share-card-plain">{message.content}</p>
                      : <MarkdownContent content={message.content} exportMode />}
                    {showDate && date ? (
                      <footer className="share-card-date"><time dateTime={message.createdAt}>{date}</time></footer>
                    ) : null}
                  </article>
                </div>
              </div>
            </div>
          </div>

          <footer className="flex shrink-0 flex-wrap items-center justify-end gap-x-3 gap-y-2 border-t border-[var(--damiao-border-hairline)] px-3 py-3 sm:px-5">
            <p role="status" className={feedback ? 'mr-auto text-xs text-[var(--damiao-danger-text)]' : 'sr-only'}>
              {feedback || (copied ? '已复制图片' : '')}
            </p>
            <Button size="sm" disabled={operation !== null} onClick={() => void exportImage('save')}>
              {operation === 'save' ? <LoaderCircle className="size-3.5 motion-safe:animate-spin" /> : <Download className="size-3.5" />}
              {operation === 'save' ? '正在保存…' : '保存 PNG'}
            </Button>
            <Button size="sm" variant="default" disabled={operation !== null} onClick={() => void exportImage('copy')}>
              {operation === 'copy' ? <LoaderCircle className="size-3.5 motion-safe:animate-spin" /> : copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
              {operation === 'copy' ? '正在复制…' : copied ? '已复制图片' : '复制图片'}
            </Button>
          </footer>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
