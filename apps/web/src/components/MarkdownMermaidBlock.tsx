import { Expand } from 'lucide-react'
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { copyTextToClipboard } from '../services/clipboard.js'
import { renderMarkdownDiagram } from '../services/markdownMermaid.js'
import { MarkdownCopyButton } from './MarkdownCopyButton.js'
import { ModalDialog } from './ui/dialog.js'

function isDark() {
  return document.documentElement.classList.contains('dark')
}

function subscribeTheme(notify: () => void) {
  const observer = new window.MutationObserver(notify)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
  return () => observer.disconnect()
}

export function MarkdownMermaidBlock({ code, streaming }: { readonly code: string; readonly streaming: boolean }) {
  const dark = useSyncExternalStore(subscribeTheme, isDark, () => false)
  const [source, setSource] = useState(false)
  const [preview, setPreview] = useState(false)
  const [zoom, setZoom] = useState(100)
  const request = useMemo(() => ({ code, dark, streaming }), [code, dark, streaming])
  const [result, setResult] = useState<{ request: typeof request; src: string | null }>()

  useEffect(() => {
    if (request.streaming) return
    const controller = new AbortController()
    let url: string | undefined
    void renderMarkdownDiagram(request.code, request.dark, controller.signal).then((svg) => {
      if (controller.signal.aborted) return
      // Image documents are inert: no SVG event handlers, links or script are attached to the app DOM.
      url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }))
      setResult({ request, src: url })
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ request, src: null })
    })
    return () => {
      controller.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [request])

  const current = result?.request === request ? result : undefined
  const chart = current?.src
  const showSource = source || !chart
  return (
    <div data-testid="markdown-mermaid-block" className="markdown-code-card">
      <div className="markdown-code-toolbar">
        <span className="markdown-code-badge">MERMAID</span>
        <div className="flex flex-wrap items-center justify-end gap-1">
          <div role="group" aria-label="Mermaid 视图" className="flex gap-0.5 rounded-md bg-white/8 p-0.5">
            <button type="button" className="markdown-code-action" aria-pressed={!source} onClick={() => setSource(false)}>图表</button>
            <button type="button" className="markdown-code-action" aria-pressed={source} onClick={() => setSource(true)}>源码</button>
          </div>
          <MarkdownCopyButton
            labeled target="图表源码" testId="markdown-mermaid-copy" className="markdown-code-action"
            copy={() => copyTextToClipboard(code)}
          />
          <button type="button" className="markdown-code-action" disabled={!chart || source} onClick={() => { setZoom(100); setPreview(true) }}>
            <Expand aria-hidden="true" size={12} /> 放大
          </button>
        </div>
      </div>
      {!source && !chart ? (
        <p role="status" className="px-3 pt-2 text-xs text-[var(--damiao-text-code-label)]">
          {streaming ? '图表生成后将自动预览' : current ? '暂时无法显示图表，以下为源码' : '正在渲染图表…'}
        </p>
      ) : null}
      {showSource ? <pre className="markdown-code-scroll"><code>{code}</code></pre> : (
        <div className="markdown-mermaid-canvas p-4">
          <img src={chart} alt="Mermaid 图表" className="mx-auto max-h-[28rem] max-w-full object-contain" />
        </div>
      )}
      <ModalDialog open={preview && Boolean(chart)} onOpenChange={setPreview} title="Mermaid 图表预览" className="w-[min(1100px,calc(100vw-32px))]">
        <div className="space-y-2 p-3">
          <label className="flex items-center gap-2 text-xs">
            缩放
            <input type="range" min={50} max={300} step={25} value={zoom} onChange={(event) => setZoom(event.currentTarget.valueAsNumber)} />
            <span className="tabular-nums">{zoom}%</span>
          </label>
          <div tabIndex={0} role="region" aria-label="图表预览画布" className="markdown-mermaid-canvas max-h-[65dvh] overflow-auto rounded-lg p-4">
            {chart ? <img src={chart} alt="Mermaid 图表" className="mx-auto max-w-none" style={{ width: `${zoom}%` }} /> : null}
          </div>
        </div>
      </ModalDialog>
    </div>
  )
}
