import { Check, Copy } from 'lucide-react'
import { createContext, memo, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import Markdown, {
  defaultUrlTransform,
  type Components,
  type Options as ReactMarkdownOptions,
} from 'react-markdown'
import remarkBreaks from 'remark-breaks'
import remarkGfm from 'remark-gfm'
import { copyRichContentToClipboard, copyTextToClipboard } from '../services/clipboard.js'
import { classifyLinkTarget, remarkLinkifyBareUrls } from '../services/linkify.js'
import {
  extractHastText,
  serializeBlockquoteForCopy,
  serializeTableForCopy,
  type HastNodeLike,
} from '../services/markdownCopy.js'
import { cn } from './ui/cn.js'

const EXTERNAL_LINK_CLASS =
  'font-medium text-sky-700 underline decoration-sky-700/45 underline-offset-2 transition-colors hover:text-sky-800 hover:decoration-current dark:text-sky-300 dark:decoration-sky-300/50 dark:hover:text-sky-200'

const InsideLinkContext = createContext(false)
const InsideBlockquoteContext = createContext(false)

type CopyStatus = 'idle' | 'copied' | 'failed'

function useCopyStatus(copyAction: () => Promise<boolean>) {
  const [copyStatus, setCopyStatus] = useState<CopyStatus>('idle')
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
  }, [])

  async function handleCopy() {
    const ok = await copyAction()
    if (!mountedRef.current) return
    setCopyStatus(ok ? 'copied' : 'failed')
    if (timerRef.current !== null) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      if (mountedRef.current) setCopyStatus('idle')
    }, ok ? 1800 : 2200)
  }

  return { copyStatus, handleCopy }
}

function extractCodeBlockProps(preNode: HastNodeLike | undefined): {
  readonly language: string
  readonly code: string
} | null {
  const codeNode = preNode?.children?.find(
    (child) => child.type === 'element' && child.tagName === 'code',
  )
  if (!codeNode) return null

  const rawClassName = codeNode.properties?.className
  const classNames = Array.isArray(rawClassName)
    ? rawClassName
    : typeof rawClassName === 'string'
      ? [rawClassName]
      : []
  const langClass = classNames.find(
    (cls): cls is string => typeof cls === 'string' && cls.startsWith('language-'),
  )
  const language = langClass ? langClass.slice('language-'.length) : ''
  const code = extractHastText(codeNode).replace(/\n$/, '')
  return { language, code }
}

function markdownUrlTransform(url: string, key: string): string {
  const trimmed = url.trim()
  if (!trimmed) return ''
  if (key === 'href') {
    const classified = classifyLinkTarget(trimmed)
    return classified.kind === 'unsafe' ? '' : trimmed
  }
  if (key === 'src') {
    const classified = classifyLinkTarget(trimmed)
    return classified.kind === 'external' && classified.openInNewTab ? classified.href : ''
  }
  return defaultUrlTransform(trimmed)
}

function MarkdownCodeBlock({ language, code }: { readonly language: string; readonly code: string }) {
  const { copyStatus, handleCopy } = useCopyStatus(() => copyTextToClipboard(code))

  return (
    <div
      data-testid="markdown-code-block"
      className="min-w-0 overflow-hidden rounded-xl border border-white/10 bg-[var(--damiao-surface-code)] text-[var(--damiao-text-code)] shadow-sm"
    >
      <div className="flex items-center justify-between gap-2 border-b border-white/[0.07] bg-[var(--damiao-surface-code-header)] px-3.5 py-1.5">
        <span className="min-w-0 truncate font-mono text-[10.5px] tracking-wide text-[var(--damiao-text-code-label)] uppercase">
          {language || 'TEXT'}
        </span>
        <button
          type="button"
          data-testid="markdown-code-copy"
          data-copy-status={copyStatus}
          aria-label={copyStatus === 'copied' ? '已复制代码块' : copyStatus === 'failed' ? '复制代码块失败' : '复制代码块'}
          onClick={() => void handleCopy()}
          className={cn(
            'inline-flex shrink-0 cursor-pointer select-none items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium transition-colors',
            copyStatus === 'copied'
              ? 'text-emerald-400'
              : copyStatus === 'failed'
                ? 'text-rose-400'
                : 'text-[var(--damiao-text-code-label)] hover:bg-white/10 hover:text-[var(--damiao-text-code)]',
          )}
        >
          {copyStatus === 'copied' ? (
            <Check className="h-3 w-3" strokeWidth={1.75} />
          ) : (
            <Copy className="h-3 w-3" strokeWidth={1.5} />
          )}
          <span aria-live="polite">{copyStatus === 'copied' ? '已复制' : copyStatus === 'failed' ? '复制失败' : '复制'}</span>
        </button>
      </div>
      <pre className="min-w-0 overflow-x-auto px-3 py-2.5 font-mono text-[12px] leading-5">
        <code>{code}</code>
      </pre>
    </div>
  )
}

function MarkdownBlockquote({
  node,
  children,
}: {
  readonly node: HastNodeLike | undefined
  readonly children: ReactNode
}) {
  const insideBlockquote = useContext(InsideBlockquoteContext)
  const payload = useMemo(
    () => (insideBlockquote ? null : serializeBlockquoteForCopy(node)),
    [insideBlockquote, node],
  )
  const { copyStatus, handleCopy } = useCopyStatus(() =>
    payload ? copyRichContentToClipboard(payload) : Promise.resolve(false),
  )

  if (insideBlockquote || !payload) {
    return (
      <blockquote className="space-y-1 rounded-r-lg border-l-[3px] border-[var(--damiao-border-strong)] bg-[var(--damiao-surface-quote)]/80 py-1.5 pr-3 pl-3.5 text-[var(--damiao-text-secondary)]">
        {children}
      </blockquote>
    )
  }

  const quoteLabel =
    copyStatus === 'copied' ? '已复制引用内容' : copyStatus === 'failed' ? '复制引用内容失败' : '复制引用内容'

  return (
    <blockquote
      data-testid="markdown-blockquote"
      className="flow-root rounded-r-lg border-l-[3px] border-[var(--damiao-border-strong)] bg-[var(--damiao-surface-quote)]/80 py-2 pr-2.5 pl-3.5 text-[var(--damiao-text-secondary)] [&>*:not(button)+*]:mt-1"
    >
      <button
        type="button"
        data-testid="markdown-blockquote-copy"
        data-copy-status={copyStatus}
        aria-label={quoteLabel}
        title={copyStatus === 'copied' ? '已复制' : copyStatus === 'failed' ? '复制失败' : '复制'}
        onClick={() => void handleCopy()}
        className={cn(
          'float-right -mt-0.5 mb-1 ml-2 inline-flex size-6 cursor-pointer select-none items-center justify-center rounded-md border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-card)]/80 transition-colors',
          copyStatus === 'copied'
            ? 'border-emerald-500/30 text-emerald-600 dark:text-emerald-400'
            : copyStatus === 'failed'
              ? 'border-rose-500/30 text-rose-600 dark:text-rose-400'
              : 'text-[var(--damiao-text-muted)] hover:border-[var(--damiao-border-default)] hover:bg-[var(--damiao-surface-card)] hover:text-[var(--damiao-text-primary)]',
        )}
      >
        {copyStatus === 'copied' ? (
          <Check className="h-3.5 w-3.5" strokeWidth={1.75} />
        ) : (
          <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
        )}
      </button>
      <InsideBlockquoteContext.Provider value={true}>
        {children}
      </InsideBlockquoteContext.Provider>
    </blockquote>
  )
}

function MarkdownTable({
  node,
  children,
}: {
  readonly node: HastNodeLike | undefined
  readonly children: ReactNode
}) {
  const payload = useMemo(() => serializeTableForCopy(node), [node])
  const { copyStatus, handleCopy } = useCopyStatus(() =>
    payload ? copyRichContentToClipboard(payload) : Promise.resolve(false),
  )
  const tableLabel =
    copyStatus === 'copied' ? '已复制表格' : copyStatus === 'failed' ? '复制表格失败' : '复制表格'

  return (
    <div
      data-testid="markdown-table"
      className="min-w-0 overflow-hidden rounded-xl border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-card)]"
    >
      {payload ? (
        <div className="flex items-center justify-end border-b border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-subtle)]/70 px-2 py-1 dark:bg-[var(--damiao-surface-elevated)]/70">
          <button
            type="button"
            data-testid="markdown-table-copy"
            data-copy-status={copyStatus}
            aria-label={tableLabel}
            title={copyStatus === 'copied' ? '已复制' : copyStatus === 'failed' ? '复制失败' : '复制'}
            onClick={() => void handleCopy()}
            className={cn(
              'inline-flex size-6 shrink-0 cursor-pointer select-none items-center justify-center rounded-md transition-colors',
              copyStatus === 'copied'
                ? 'text-emerald-600 dark:text-emerald-400'
                : copyStatus === 'failed'
                  ? 'text-rose-600 dark:text-rose-400'
                  : 'text-[var(--damiao-text-muted)] hover:bg-[var(--damiao-surface-hover)] hover:text-[var(--damiao-text-primary)]',
            )}
          >
            {copyStatus === 'copied' ? (
              <Check className="h-3.5 w-3.5" strokeWidth={1.75} />
            ) : (
              <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
            )}
          </button>
        </div>
      ) : null}
      <div className="min-w-0 overflow-x-auto">
        <table className="w-full min-w-max border-collapse text-left text-xs sm:min-w-0">
          {children}
        </table>
      </div>
    </div>
  )
}

function MarkdownSafeImage({
  src,
  alt,
  title,
}: {
  readonly src?: string
  readonly alt?: string
  readonly title?: string
}) {
  const insideLink = useContext(InsideLinkContext)
  const classified = classifyLinkTarget(src ?? '')
  const fallbackText = alt?.trim() ? alt : null

  if (insideLink) {
    return fallbackText ? <>{fallbackText}</> : null
  }

  if (classified.kind === 'external' && classified.openInNewTab) {
    return (
      <a
        href={classified.href}
        title={title}
        target="_blank"
        rel="noopener noreferrer"
        className={EXTERNAL_LINK_CLASS}
      >
        {fallbackText ?? classified.href}
      </a>
    )
  }

  return fallbackText ? <>{fallbackText}</> : null
}

const MARKDOWN_REMARK_PLUGINS: NonNullable<ReactMarkdownOptions['remarkPlugins']> = [
  remarkGfm,
  remarkLinkifyBareUrls,
  remarkBreaks,
]

const MARKDOWN_COMPONENTS: Components = {
  h1: ({ children, id, className }) => (
    <h1 id={id} className={cn('pt-1 text-[16px] font-semibold tracking-tight text-[var(--damiao-text-primary)]', className)}>
      {children}
    </h1>
  ),
  h2: ({ children, id, className }) => (
    <h2 id={id} className={cn('pt-0.5 text-[15px] font-semibold tracking-tight text-[var(--damiao-text-primary)]', className)}>
      {children}
    </h2>
  ),
  h3: ({ children, id, className }) => (
    <h3 id={id} className={cn('text-[14px] font-semibold text-[var(--damiao-text-primary)]', className)}>
      {children}
    </h3>
  ),
  h4: ({ children, id, className }) => (
    <h4 id={id} className={cn('text-[13px] font-semibold text-[var(--damiao-text-primary)]', className)}>
      {children}
    </h4>
  ),
  h5: ({ children, id, className }) => (
    <h5 id={id} className={cn('text-[13px] font-semibold text-[var(--damiao-text-primary)]', className)}>
      {children}
    </h5>
  ),
  h6: ({ children, id, className }) => (
    <h6 id={id} className={cn('text-[13px] font-semibold text-[var(--damiao-text-primary)]', className)}>
      {children}
    </h6>
  ),
  p: ({ children }) => <p>{children}</p>,
  blockquote: ({ node, children }) => (
    <MarkdownBlockquote node={node as unknown as HastNodeLike | undefined}>
      {children}
    </MarkdownBlockquote>
  ),
  ul: ({ children, className }) => {
    const isTaskList = Boolean(className?.split(/\s+/).includes('contains-task-list'))
    return (
      <ul
        className={cn(
          isTaskList
            ? 'list-none space-y-1 pl-1'
            : 'list-disc space-y-1 pl-5 marker:text-[var(--damiao-text-muted)]',
          className,
        )}
      >
        {children}
      </ul>
    )
  },
  ol: ({ children, start, className }) => (
    <ol
      start={start}
      className={cn(
        'list-decimal space-y-1 pl-5 marker:font-mono marker:text-xs marker:text-[var(--damiao-text-muted)]',
        className,
      )}
    >
      {children}
    </ol>
  ),
  li: ({ children, id, className }) => (
    <li id={id} className={className}>
      {children}
    </li>
  ),
  hr: () => <hr className="my-2 border-[var(--damiao-border-default)]" />,
  strong: ({ children }) => (
    <strong className="font-semibold text-[var(--damiao-text-primary)]">{children}</strong>
  ),
  em: ({ children }) => <em className="italic">{children}</em>,
  del: ({ children }) => (
    <del className="text-[var(--damiao-text-muted)] line-through">{children}</del>
  ),
  pre: ({ node, children }) => {
    const codeBlock = extractCodeBlockProps(node as unknown as HastNodeLike | undefined)
    if (codeBlock) {
      return <MarkdownCodeBlock language={codeBlock.language} code={codeBlock.code} />
    }
    return (
      <pre className="min-w-0 overflow-x-auto rounded-xl border border-white/10 bg-[var(--damiao-surface-code)] px-3 py-2.5 font-mono text-[12px] leading-5 text-[var(--damiao-text-code)]">
        {children}
      </pre>
    )
  },
  code: ({ children }) => (
    <code className="rounded-md border border-[var(--damiao-border-default)] bg-[var(--damiao-surface-code-inline)] px-1.5 py-0.5 font-mono text-[12.5px] text-[var(--damiao-text-primary)]">
      {children}
    </code>
  ),
  table: ({ node, children }) => (
    <MarkdownTable node={node as unknown as HastNodeLike | undefined}>
      {children}
    </MarkdownTable>
  ),
  thead: ({ children }) => (
    <thead className="border-b border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-subtle)] text-[var(--damiao-text-secondary)] dark:bg-[var(--damiao-surface-elevated)]">
      {children}
    </thead>
  ),
  tbody: ({ children }) => (
    <tbody className="divide-y divide-[var(--damiao-border-hairline)]">{children}</tbody>
  ),
  tr: ({ children }) => <tr>{children}</tr>,
  th: ({ children, style }) => (
    <th style={style} className="px-2.5 py-1.5 font-semibold">
      {children}
    </th>
  ),
  td: ({ children, style }) => (
    <td style={style} className="px-2.5 py-1.5 text-[var(--damiao-text-secondary)]">
      {children}
    </td>
  ),
  input: ({ type, checked }) => {
    if (type !== 'checkbox') return null
    return (
      <input
        type="checkbox"
        checked={Boolean(checked)}
        disabled
        readOnly
        className="mr-1.5 align-middle"
      />
    )
  },
  img: ({ src, alt, title }) => <MarkdownSafeImage src={src} alt={alt} title={title} />,
  a: ({
    href,
    title,
    id,
    className,
    children,
    'aria-label': ariaLabel,
    'aria-describedby': ariaDescribedBy,
    ...rest
  }) => {
    const classified = classifyLinkTarget(href ?? '')
    if (classified.kind === 'external') {
      return (
        <a
          href={classified.href}
          title={title}
          target={classified.openInNewTab ? '_blank' : undefined}
          rel={classified.openInNewTab ? 'noopener noreferrer' : undefined}
          className={cn(EXTERNAL_LINK_CLASS, className)}
        >
          <InsideLinkContext.Provider value={true}>{children}</InsideLinkContext.Provider>
        </a>
      )
    }
    if (classified.kind === 'anchor') {
      const footnoteProps: Record<string, unknown> = {}
      const extra = rest as Record<string, unknown>
      if ('data-footnote-ref' in extra) footnoteProps['data-footnote-ref'] = extra['data-footnote-ref']
      if ('data-footnote-backref' in extra) footnoteProps['data-footnote-backref'] = extra['data-footnote-backref']
      return (
        <a
          href={classified.href}
          title={title}
          id={id}
          aria-label={ariaLabel}
          aria-describedby={ariaDescribedBy}
          {...footnoteProps}
          className={cn(EXTERNAL_LINK_CLASS, className)}
        >
          <InsideLinkContext.Provider value={true}>{children}</InsideLinkContext.Provider>
        </a>
      )
    }
    if (classified.kind === 'path') {
      return (
        <span
          title={title || classified.displayPath}
          data-file-path={classified.displayPath}
          className="inline-block min-w-0 max-w-full wrap-anywhere rounded border border-[var(--damiao-border-default)] bg-[var(--damiao-surface-card)] px-1.5 py-0.5 font-mono text-[12px] leading-4 text-[var(--damiao-text-primary)]"
        >
          {children}
        </span>
      )
    }
    return <>{children}</>
  },
}

const EXPORT_MARKDOWN_COMPONENTS: Components = {
  a: ({ href, children, node, ...props }) => {
    if ('data-footnote-backref' in props) return null
    const target = classifyLinkTarget(href ?? '')
    if (target.kind === 'path') {
      const hasCode = node?.children.some((child) => child.type === 'element' && child.tagName === 'code')
      return hasCode ? <>{children}</> : <code>{children}</code>
    }
    if (target.kind === 'external') return <span className="share-card-link">{children}</span>
    return <span>{children}</span>
  },
  input: ({ type, checked }) => {
    if (type !== 'checkbox') return null
    return (
      <span className="share-card-checkbox" data-checked={Boolean(checked)} role="img" aria-label={checked ? '已完成' : '未完成'}>
        {checked ? <Check size={11} strokeWidth={2.5} aria-hidden="true" /> : null}
      </span>
    )
  },
  img: ({ alt }) => alt?.trim() ? <span>{alt}</span> : null,
}

export interface MarkdownContentProps {
  readonly content: string
  readonly compact?: boolean
  readonly className?: string
  readonly exportMode?: boolean
}

export const MarkdownContent = memo(function MarkdownContent({
  content,
  compact = false,
  className,
  exportMode = false,
}: MarkdownContentProps) {
  const rawId = useId()
  const remarkRehypeOptions = useMemo(() => {
    const safeId = rawId.replace(/[^a-zA-Z0-9_-]/g, '')
    return { clobberPrefix: `md-${safeId}-` }
  }, [rawId])

  if (!content.trim()) return null

  return (
    <div
      className={cn(
        exportMode ? 'share-card-markdown' : cn(
          'min-w-0 space-y-2.5 wrap-anywhere text-[var(--damiao-text-primary)] tracking-[-0.005em]',
          compact ? 'text-[12.5px] leading-[1.55]' : 'text-[14px] leading-[1.65]',
        ),
        className,
      )}
    >
      <Markdown
        remarkPlugins={MARKDOWN_REMARK_PLUGINS}
        remarkRehypeOptions={remarkRehypeOptions}
        components={exportMode ? EXPORT_MARKDOWN_COMPONENTS : MARKDOWN_COMPONENTS}
        urlTransform={markdownUrlTransform}
      >
        {content}
      </Markdown>
    </div>
  )
})
