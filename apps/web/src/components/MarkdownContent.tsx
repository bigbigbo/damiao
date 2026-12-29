import { AlertTriangle, Check, ChevronRight, Info, Lightbulb, OctagonAlert, Sparkles } from 'lucide-react'
import { Children, createContext, isValidElement, memo, useContext, useId, useMemo, type ReactNode } from 'react'
import Markdown, {
  defaultUrlTransform,
  type Components,
  type Options as ReactMarkdownOptions,
} from 'react-markdown'
import remarkBreaks from 'remark-breaks'
import remarkGfm from 'remark-gfm'
import { copyRichContentToClipboard } from '../services/clipboard.js'
import { classifyLinkTarget, remarkLinkifyBareUrls } from '../services/linkify.js'
import { isCalloutType, rehypeCallouts, type CalloutType } from '../services/markdownCallouts.js'
import {
  extractHastText,
  extractTaskCheckbox,
  serializeBlockquoteForCopy,
  serializeTableForCopy,
  type HastNodeLike,
} from '../services/markdownCopy.js'
import { remarkDetails, remarkMarkDetails } from '../services/markdownDetails.js'
import { MarkdownCodeBlock } from './MarkdownCodeBlock.js'
import { MarkdownCopyButton } from './MarkdownCopyButton.js'
import { MarkdownMermaidBlock } from './MarkdownMermaidBlock.js'
import { cn } from './ui/cn.js'

const EXTERNAL_LINK_CLASS =
  'font-medium text-sky-700 underline decoration-sky-700/45 underline-offset-2 transition-colors hover:text-sky-800 hover:decoration-current dark:text-sky-300 dark:decoration-sky-300/50 dark:hover:text-sky-200'

const InsideLinkContext = createContext(false)
const InsideBlockquoteContext = createContext(false)
const StreamingContext = createContext(false)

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

function MarkdownPre({ node, children }: { readonly node?: HastNodeLike; readonly children: ReactNode }) {
  const streaming = useContext(StreamingContext)
  const block = extractCodeBlockProps(node)
  if (!block) return <pre className="markdown-code-card markdown-code-scroll">{children}</pre>
  if (block.language.toLowerCase() === 'mermaid') return <MarkdownMermaidBlock code={block.code} streaming={streaming} />
  return <MarkdownCodeBlock {...block} streaming={streaming} />
}

const callouts = {
  note: { Icon: Info, label: '备注' },
  tip: { Icon: Lightbulb, label: '提示' },
  important: { Icon: Sparkles, label: '重要' },
  warning: { Icon: AlertTriangle, label: '警告' },
  caution: { Icon: OctagonAlert, label: '注意' },
}

function MarkdownCallout({ type, node, children, exportMode }: {
  readonly type: CalloutType
  readonly node: HastNodeLike
  readonly children: ReactNode
  readonly exportMode: boolean
}) {
  const { Icon, label } = callouts[type]
  const title = String(node.properties?.dataCalloutTitle || '')
  const payload = useMemo(() => serializeBlockquoteForCopy({
    ...node,
    children: [
      { type: 'element', tagName: 'p', children: [{ type: 'text', value: title || label }] },
      ...(node.children ?? []),
    ],
  }), [node, title, label])
  return (
    <aside data-testid="markdown-callout" data-callout-type={type} className="markdown-callout">
      <div className="markdown-callout-header">
        <Icon size={16} aria-hidden="true" className="shrink-0" />
        <strong>{label}</strong>
        {title ? <span className="min-w-0 flex-1 font-semibold">{title}</span> : <span className="flex-1" />}
        {!exportMode && payload ? (
          <MarkdownCopyButton target="提示卡片" testId="markdown-callout-copy" className="markdown-rich-copy" copy={() => copyRichContentToClipboard(payload)} />
        ) : null}
      </div>
      <div className="markdown-rich-body">
        <InsideBlockquoteContext.Provider value={!exportMode}>{children}</InsideBlockquoteContext.Provider>
      </div>
    </aside>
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
  if (insideBlockquote || !payload) {
    return (
      <blockquote className="markdown-quote space-y-1 py-1.5 pr-3 pl-3.5">
        {children}
      </blockquote>
    )
  }

  return (
    <blockquote
      data-testid="markdown-blockquote"
      className="markdown-quote flow-root py-2 pr-2.5 pl-3.5 [&>*:not(button)+*]:mt-1"
    >
      <MarkdownCopyButton
        target="引用内容" testId="markdown-blockquote-copy"
        className="markdown-rich-copy float-right -mt-0.5 mb-1 ml-2 border bg-[var(--damiao-surface-card)]"
        copy={() => copyRichContentToClipboard(payload)}
      />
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

  return (
    <div
      data-testid="markdown-table"
      className="min-w-0 overflow-hidden rounded-xl border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-card)]"
    >
      {payload ? (
        <div className="flex items-center justify-end border-b bg-[var(--damiao-rich-table-head)] px-2 py-1">
          <MarkdownCopyButton target="表格" testId="markdown-table-copy" className="markdown-rich-copy" copy={() => copyRichContentToClipboard(payload)} />
        </div>
      ) : null}
      <div className="min-w-0 overflow-x-auto">
        <table className="w-full min-w-max border-collapse text-left text-[0.86em] leading-[1.5] tabular-nums sm:min-w-0">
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
  remarkMarkDetails,
  remarkLinkifyBareUrls,
  remarkDetails,
  remarkBreaks,
]

const MARKDOWN_REHYPE_PLUGINS = [rehypeCallouts]

function renderBlockquote(node: HastNodeLike | undefined, children: ReactNode, exportMode = false) {
  const type = node?.properties?.dataCalloutType
  if (node && isCalloutType(type)) return <MarkdownCallout type={type} node={node} exportMode={exportMode}>{children}</MarkdownCallout>
  if (exportMode) return <blockquote>{children}</blockquote>
  return <MarkdownBlockquote node={node}>{children}</MarkdownBlockquote>
}

function MarkdownList({ node, children, className, start, ordered }: {
  readonly node?: HastNodeLike
  readonly children: ReactNode
  readonly className?: string
  readonly start?: number
  readonly ordered?: boolean
}) {
  const items = (node?.children ?? []).filter((child) => child.tagName === 'li')
  const tasks = items.flatMap((child) => {
    const task = extractTaskCheckbox(child.children ?? [])
    return task ? [task.checked] : []
  })
  const listClass = cn('markdown-list space-y-1', tasks.length > 0 && tasks.length === items.length && 'list-none', className)
  const list = ordered ? <ol start={start} className={listClass}>{children}</ol> : <ul className={listClass}>{children}</ul>
  if (tasks.length < 2) return list

  const completed = tasks.filter(Boolean).length
  return (
    <div className="markdown-checklist">
      <span data-testid="markdown-checklist-progress" className="markdown-checklist-progress" aria-label={`已完成 ${completed} / ${tasks.length} 项`}>
        {completed}/{tasks.length}
      </span>
      {list}
    </div>
  )
}

const taskBlockTags = new Set(['p', 'ul', 'ol', 'blockquote', 'pre', 'table', 'details', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])

function renderTaskLabel(children: ReactNode) {
  const parts = Children.toArray(children)
  const firstBlock = parts.findIndex((part) => isValidElement<{ node?: HastNodeLike }>(part) && taskBlockTags.has(part.props.node?.tagName ?? ''))
  const label = firstBlock < 0 ? parts : parts.slice(0, firstBlock)
  return <>{label.length > 0 ? <span className="markdown-task-label">{label}</span> : null}{firstBlock >= 0 ? parts.slice(firstBlock) : null}</>
}

function detailsSummary(children: ReactNode, exportMode = false) {
  return <summary tabIndex={exportMode ? -1 : undefined} className="markdown-details-summary"><ChevronRight aria-hidden="true" size={16} /><span>{children}</span></summary>
}

const MARKDOWN_COMPONENTS: Components = {
  h1: ({ children, id, className }) => (
    <h1 id={id} className={cn('pt-1 text-[1.286em] leading-[1.35] font-semibold tracking-tight', className)}>
      {children}
    </h1>
  ),
  h2: ({ children, id, className }) => (
    <h2 id={id} className={cn('pt-0.5 text-[1.143em] leading-[1.4] font-semibold tracking-tight', className)}>
      {children}
    </h2>
  ),
  h3: ({ children, id, className }) => (
    <h3 id={id} className={cn('text-[1em] leading-[1.45] font-semibold', className)}>
      {children}
    </h3>
  ),
  h4: ({ children, id, className }) => (
    <h4 id={id} className={cn('text-[0.929em] leading-[1.5] font-semibold', className)}>
      {children}
    </h4>
  ),
  h5: ({ children, id, className }) => (
    <h5 id={id} className={cn('text-[0.929em] leading-[1.5] font-semibold', className)}>
      {children}
    </h5>
  ),
  h6: ({ children, id, className }) => (
    <h6 id={id} className={cn('text-[0.929em] leading-[1.5] font-semibold', className)}>
      {children}
    </h6>
  ),
  p: ({ children }) => <p>{children}</p>,
  blockquote: ({ node, children }) => renderBlockquote(node, children),
  details: ({ open, children }) => <details open={open} data-testid="markdown-details" className="markdown-details">{children}</details>,
  summary: ({ children }) => detailsSummary(children),
  ul: ({ node, children, className }) => <MarkdownList node={node} className={className}>{children}</MarkdownList>,
  ol: ({ node, children, start, className }) => <MarkdownList ordered node={node} start={start} className={className}>{children}</MarkdownList>,
  li: ({ node, children, id, className }) => {
    const task = className?.includes('task-list-item') ? extractTaskCheckbox(node?.children ?? []) : null
    return (
      <li id={id} className={className} data-task-complete={task?.checked}>
        {task?.checked ? renderTaskLabel(children) : children}
      </li>
    )
  },
  hr: () => <hr className="my-2 border-[var(--damiao-border-default)]" />,
  strong: ({ children }) => (
    <strong className="font-semibold text-[var(--damiao-text-primary)]">{children}</strong>
  ),
  em: ({ children }) => <em className="italic">{children}</em>,
  del: ({ children }) => (
    <del className="text-[var(--damiao-text-muted)] line-through">{children}</del>
  ),
  pre: ({ node, children }) => <MarkdownPre node={node}>{children}</MarkdownPre>,
  code: ({ children }) => (
    <code className="markdown-inline-code rounded-md border px-1.5 py-0.5 font-mono text-[0.875em]">
      {children}
    </code>
  ),
  table: ({ node, children }) => (
    <MarkdownTable node={node}>
      {children}
    </MarkdownTable>
  ),
  thead: ({ children }) => (
    <thead className="border-b bg-[var(--damiao-rich-table-head)] text-[var(--damiao-rich-heading)]">
      {children}
    </thead>
  ),
  tbody: ({ children }) => (
    <tbody className="divide-y divide-[var(--damiao-border-hairline)] [&>tr:hover]:bg-[var(--damiao-rich-table-hover)]">{children}</tbody>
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
      <span role="checkbox" aria-checked={Boolean(checked)} aria-disabled="true" aria-label={checked ? '已完成' : '未完成'} className="markdown-task-box">
        {checked ? <Check size={11} strokeWidth={2.75} aria-hidden="true" /> : null}
      </span>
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
          className="markdown-file-path inline-block min-w-0 max-w-full wrap-anywhere rounded border px-1.5 py-0.5 font-mono text-[0.86em] leading-[1.35]"
        >
          {children}
        </span>
      )
    }
    return <>{children}</>
  },
}

const EXPORT_MARKDOWN_COMPONENTS: Components = {
  blockquote: ({ node, children }) => renderBlockquote(node, children, true),
  details: ({ children }) => <details open data-testid="markdown-details" className="markdown-details">{children}</details>,
  summary: ({ children }) => detailsSummary(children, true),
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
  readonly streaming?: boolean
}

export const MarkdownContent = memo(function MarkdownContent({
  content,
  compact = false,
  className,
  exportMode = false,
  streaming = false,
}: MarkdownContentProps) {
  const rawId = useId()
  const remarkRehypeOptions = useMemo(() => {
    const safeId = rawId.replace(/[^a-zA-Z0-9_-]/g, '')
    return { clobberPrefix: `md-${safeId}-` }
  }, [rawId])

  if (!content.trim()) return null

  return (
    <div
      data-compact={!exportMode && compact ? 'true' : undefined}
      className={cn(
        exportMode ? 'share-card-markdown' : 'markdown-prose min-w-0 space-y-2.5 wrap-anywhere text-[var(--damiao-text-primary)] tracking-[-0.005em]',
        className,
      )}
    >
      <StreamingContext.Provider value={streaming}>
        <Markdown
          remarkPlugins={MARKDOWN_REMARK_PLUGINS}
          remarkRehypeOptions={remarkRehypeOptions}
          rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
          components={exportMode ? EXPORT_MARKDOWN_COMPONENTS : MARKDOWN_COMPONENTS}
          urlTransform={markdownUrlTransform}
          skipHtml
        >
          {content}
        </Markdown>
      </StreamingContext.Provider>
    </div>
  )
})
