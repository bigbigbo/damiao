import type { RichClipboardContent } from './clipboard.js'
import { classifyLinkTarget } from './linkify.js'

export interface HastNodeLike {
  readonly type: string
  readonly value?: string
  readonly tagName?: string
  readonly properties?: Record<string, unknown>
  readonly children?: ReadonlyArray<HastNodeLike>
}

export function extractHastText(node: HastNodeLike): string {
  if (node.type === 'text') return node.value ?? ''
  if (!Array.isArray(node.children)) return ''
  return node.children.map(extractHastText).join('')
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function getStringProperty(node: HastNodeLike, key: string): string {
  const value = node.properties?.[key]
  return typeof value === 'string' ? value : ''
}

function getCellAlignment(node: HastNodeLike): 'left' | 'center' | 'right' | null {
  const align = getStringProperty(node, 'align').toLowerCase()
  if (align === 'left' || align === 'center' || align === 'right') return align

  const style = node.properties?.style
  if (typeof style === 'string') {
    const match = /text-align\s*:\s*(left|center|right)/i.exec(style)
    if (match?.[1]) return match[1].toLowerCase() as 'left' | 'center' | 'right'
  } else if (style && typeof style === 'object') {
    const textAlign = (style as Record<string, unknown>).textAlign
    if (textAlign === 'left' || textAlign === 'center' || textAlign === 'right') {
      return textAlign
    }
  }
  return null
}

function getCodeLanguage(codeNode: HastNodeLike): string {
  const rawClassName = codeNode.properties?.className
  const classNames = Array.isArray(rawClassName)
    ? rawClassName
    : typeof rawClassName === 'string'
      ? [rawClassName]
      : []
  const langClass = classNames.find(
    (cls): cls is string => typeof cls === 'string' && cls.startsWith('language-'),
  )
  return langClass ? langClass.slice('language-'.length) : ''
}

function isWhitespaceText(node: HastNodeLike): boolean {
  return node.type === 'text' && !(node.value ?? '').trim()
}

function filterSignificantChildren(children: ReadonlyArray<HastNodeLike> | undefined): HastNodeLike[] {
  if (!Array.isArray(children)) return []
  return children.filter((child) => !isWhitespaceText(child))
}

export function extractTaskCheckbox(liChildren: ReadonlyArray<HastNodeLike>): {
  readonly checked: boolean
  readonly rest: HastNodeLike[]
} | null {
  for (let i = 0; i < liChildren.length; i += 1) {
    const child = liChildren[i]!
    if (isWhitespaceText(child)) continue
    if (child.type === 'element' && child.tagName === 'input' && child.properties?.type === 'checkbox') {
      const checked = Boolean(child.properties?.checked)
      const rest = [...liChildren.slice(0, i), ...liChildren.slice(i + 1)]
      // Trim leading single space after checkbox input if present
      if (rest[0]?.type === 'text' && rest[0].value?.startsWith(' ')) {
        rest[0] = { ...rest[0], value: rest[0].value.replace(/^ +/, '') }
      }
      return { checked, rest }
    }
    // Check inside a leading <p> for loose task lists
    if (child.type === 'element' && child.tagName === 'p' && Array.isArray(child.children)) {
      const inner = extractTaskCheckbox(child.children)
      if (inner) {
        const rest = [
          ...liChildren.slice(0, i),
          { ...child, children: inner.rest },
          ...liChildren.slice(i + 1),
        ]
        return { checked: inner.checked, rest }
      }
    }
    break
  }
  return null
}

function serializeNodesToHtml(nodes: ReadonlyArray<HastNodeLike> | undefined): string {
  if (!Array.isArray(nodes)) return ''
  return nodes.map(serializeNodeToHtml).join('')
}

function serializeListItemToHtml(node: HastNodeLike): string {
  const rawChildren = node.children ?? []
  const task = extractTaskCheckbox(rawChildren)
  const children = task ? task.rest : rawChildren
  const significant = filterSignificantChildren(children)
  const prefix = task ? (task.checked ? '[x] ' : '[ ] ') : ''

  // Unwrap single <p> inside <li> so Slack / Notion / Gmail do not insert extra blank lines between bullets.
  if (significant.length === 1 && significant[0]!.type === 'element' && significant[0]!.tagName === 'p') {
    return `<li>${prefix}${serializeNodesToHtml(significant[0]!.children)}</li>`
  }

  return `<li>${prefix}${serializeNodesToHtml(children)}</li>`
}

function serializeNodeToHtml(node: HastNodeLike): string {
  if (node.type === 'text') return escapeHtml(node.value ?? '')
  if (node.type !== 'element' || !node.tagName) {
    return serializeNodesToHtml(node.children)
  }

  const tag = node.tagName.toLowerCase()
  switch (tag) {
    case 'p':
    case 'strong':
    case 'em':
    case 'del':
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6': {
      const inner = serializeNodesToHtml(node.children)
      return `<${tag}>${inner}</${tag}>`
    }
    case 'blockquote':
    case 'thead':
    case 'tbody':
    case 'tr': {
      const inner = filterSignificantChildren(node.children).map(serializeNodeToHtml).join('')
      return `<${tag}>${inner}</${tag}>`
    }
    case 'br':
      return '<br>'
    case 'hr':
      return '<hr>'
    case 'code':
      return `<code>${escapeHtml(extractHastText(node))}</code>`
    case 'pre': {
      const codeNode = node.children?.find((c) => c.type === 'element' && c.tagName === 'code')
      const text = extractHastText(codeNode ?? node).replace(/\n$/, '')
      return `<pre><code>${escapeHtml(text)}</code></pre>`
    }
    case 'ul': {
      const items = filterSignificantChildren(node.children).map(serializeNodeToHtml).join('')
      return `<ul>${items}</ul>`
    }
    case 'ol': {
      const start = node.properties?.start
      const startAttr = typeof start === 'number' && start !== 1 ? ` start="${start}"` : ''
      const items = filterSignificantChildren(node.children).map(serializeNodeToHtml).join('')
      return `<ol${startAttr}>${items}</ol>`
    }
    case 'li':
      return serializeListItemToHtml(node)
    case 'a': {
      const href = getStringProperty(node, 'href')
      const inner = serializeNodesToHtml(node.children)
      const classified = classifyLinkTarget(href)
      if (classified.kind === 'external') {
        return `<a href="${escapeHtml(classified.href)}">${inner}</a>`
      }
      if (classified.kind === 'path') {
        return `<code>${inner}</code>`
      }
      return inner
    }
    case 'img': {
      const alt = getStringProperty(node, 'alt').trim()
      const src = getStringProperty(node, 'src')
      const classified = classifyLinkTarget(src)
      if (classified.kind === 'external' && classified.openInNewTab) {
        const label = escapeHtml(alt || classified.href)
        return `<a href="${escapeHtml(classified.href)}">${label}</a>`
      }
      return escapeHtml(alt)
    }
    case 'table': {
      const sections = filterSignificantChildren(node.children).map(serializeNodeToHtml).join('')
      return `<table>${sections}</table>`
    }
    case 'th':
    case 'td': {
      const align = getCellAlignment(node)
      const styleAttr = align ? ` style="text-align:${align}"` : ''
      return `<${tag}${styleAttr}>${serializeNodesToHtml(node.children)}</${tag}>`
    }
    case 'input':
      return ''
    default:
      return serializeNodesToHtml(node.children)
  }
}

function wrapInlineCode(code: string): string {
  const matches = code.match(/`+/g)
  const maxRun = matches ? Math.max(...matches.map((m) => m.length)) : 0
  const fence = '`'.repeat(maxRun + 1)
  const needsPadding = code.startsWith('`') || code.endsWith('`') || (code.startsWith(' ') && code.endsWith(' ') && code.trim().length > 0)
  return needsPadding ? `${fence} ${code} ${fence}` : `${fence}${code}${fence}`
}

function serializeInlineToMarkdown(nodes: ReadonlyArray<HastNodeLike> | undefined, inTableCell = false): string {
  if (!Array.isArray(nodes)) return ''
  return nodes
    .map((node) => serializeInlineNodeToMarkdown(node, inTableCell))
    .join('')
}

function serializeInlineNodeToMarkdown(node: HastNodeLike, inTableCell: boolean): string {
  if (node.type === 'text') {
    const text = node.value ?? ''
    if (!inTableCell) return text
    return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
  }
  if (node.type !== 'element' || !node.tagName) {
    return serializeInlineToMarkdown(node.children, inTableCell)
  }

  const tag = node.tagName.toLowerCase()
  switch (tag) {
    case 'br':
      return inTableCell ? '<br>' : '\n'
    case 'strong':
    case 'b':
      return `**${serializeInlineToMarkdown(node.children, inTableCell)}**`
    case 'em':
    case 'i':
      return `*${serializeInlineToMarkdown(node.children, inTableCell)}*`
    case 'del':
    case 's':
      return `~~${serializeInlineToMarkdown(node.children, inTableCell)}~~`
    case 'code': {
      const raw = extractHastText(node)
      const value = inTableCell ? raw.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ') : raw
      return wrapInlineCode(value)
    }
    case 'a': {
      const href = getStringProperty(node, 'href')
      const inner = serializeInlineToMarkdown(node.children, inTableCell)
      const classified = classifyLinkTarget(href)
      if (classified.kind === 'external') {
        if (inner === classified.href || inner === href) return classified.href
        return `[${inner}](${classified.href})`
      }
      return inner
    }
    case 'img': {
      const alt = getStringProperty(node, 'alt').trim()
      const src = getStringProperty(node, 'src')
      const classified = classifyLinkTarget(src)
      if (classified.kind === 'external' && classified.openInNewTab) {
        return alt ? `[${alt}](${classified.href})` : classified.href
      }
      return alt
    }
    case 'input':
      return ''
    default:
      return serializeInlineToMarkdown(node.children, inTableCell)
  }
}

function serializeTableToMarkdown(tableNode: HastNodeLike): string {
  const headerRows: HastNodeLike[] = []
  const bodyRows: HastNodeLike[] = []

  for (const section of filterSignificantChildren(tableNode.children)) {
    if (section.type !== 'element') continue
    const tag = section.tagName?.toLowerCase()
    if (tag === 'thead') {
      for (const row of filterSignificantChildren(section.children)) {
        if (row.type === 'element' && row.tagName?.toLowerCase() === 'tr') headerRows.push(row)
      }
    } else if (tag === 'tbody') {
      for (const row of filterSignificantChildren(section.children)) {
        if (row.type === 'element' && row.tagName?.toLowerCase() === 'tr') bodyRows.push(row)
      }
    } else if (tag === 'tr') {
      bodyRows.push(section)
    }
  }

  const allRows = [...headerRows, ...bodyRows]
  if (allRows.length === 0) return ''

  const effectiveHeader = headerRows[0] ?? bodyRows.shift()!
  const headerCells = filterSignificantChildren(effectiveHeader.children).filter(
    (c) => c.type === 'element' && (c.tagName === 'th' || c.tagName === 'td'),
  )
  const colCount = Math.max(
    headerCells.length,
    ...bodyRows.map((row) => filterSignificantChildren(row.children).length),
  )
  if (colCount === 0) return ''

  const alignments: Array<'left' | 'center' | 'right' | null> = Array.from({ length: colCount }, (_, idx) => {
    const headerCell = headerCells[idx]
    if (headerCell) {
      const a = getCellAlignment(headerCell)
      if (a) return a
    }
    for (const row of bodyRows) {
      const cell = filterSignificantChildren(row.children)[idx]
      if (cell) {
        const a = getCellAlignment(cell)
        if (a) return a
      }
    }
    return null
  })

  const formatRow = (cells: ReadonlyArray<HastNodeLike>) => {
    const padded = Array.from({ length: colCount }, (_, idx) => {
      const cell = cells[idx]
      if (!cell) return ''
      return serializeInlineToMarkdown(cell.children, true).trim()
    })
    return `| ${padded.join(' | ')} |`
  }

  const separator = `| ${alignments
    .map((align) => {
      if (align === 'left') return ':---'
      if (align === 'center') return ':---:'
      if (align === 'right') return '---:'
      return '---'
    })
    .join(' | ')} |`

  const lines = [formatRow(headerCells), separator]
  for (const row of bodyRows) {
    const cells = filterSignificantChildren(row.children).filter(
      (c) => c.type === 'element' && (c.tagName === 'th' || c.tagName === 'td'),
    )
    lines.push(formatRow(cells))
  }
  return lines.join('\n')
}

function indentLines(text: string, prefix: string): string {
  return text
    .split('\n')
    .map((line) => (line ? `${prefix}${line}` : ''))
    .join('\n')
}

function serializeListItemToMarkdown(liNode: HastNodeLike, marker: string): string {
  const rawChildren = liNode.children ?? []
  const task = extractTaskCheckbox(rawChildren)
  const children = task ? task.rest : rawChildren
  const taskPrefix = task ? (task.checked ? '[x] ' : '[ ] ') : ''
  const indent = ' '.repeat(marker.length)

  const significant = filterSignificantChildren(children)
  if (significant.length === 0) return `${marker}${taskPrefix}`.trimEnd()

  const isBlockTag = (node: HastNodeLike) =>
    node.type === 'element' &&
    ['p', 'ul', 'ol', 'blockquote', 'pre', 'table', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr'].includes(
      (node.tagName ?? '').toLowerCase(),
    )

  // Group contiguous inline nodes into synthetic inline chunks, preserving nested block order.
  const chunks: Array<{ readonly kind: 'inline'; readonly nodes: HastNodeLike[] } | { readonly kind: 'block'; readonly node: HastNodeLike }> = []
  for (const child of children) {
    if (isBlockTag(child)) {
      chunks.push({ kind: 'block', node: child })
    } else if (!isWhitespaceText(child) || (chunks.length > 0 && chunks[chunks.length - 1]!.kind === 'inline')) {
      const last = chunks[chunks.length - 1]
      if (last && last.kind === 'inline') {
        last.nodes.push(child)
      } else if (!isWhitespaceText(child)) {
        chunks.push({ kind: 'inline', nodes: [child] })
      }
    }
  }

  const renderedBlocks: string[] = []
  for (const chunk of chunks) {
    if (chunk.kind === 'inline') {
      const text = serializeInlineToMarkdown(chunk.nodes).trim()
      if (text) renderedBlocks.push(text)
    } else {
      const text = serializeBlockNodeToMarkdown(chunk.node)
      if (text) renderedBlocks.push(text)
    }
  }

  if (renderedBlocks.length === 0) return `${marker}${taskPrefix}`.trimEnd()

  const [first, ...rest] = renderedBlocks
  const firstLines = `${taskPrefix}${first!}`.split('\n')
  const head = [
    `${marker}${firstLines[0] ?? ''}`,
    ...firstLines.slice(1).map((line) => (line ? `${indent}${line}` : '')),
  ].join('\n')

  if (rest.length === 0) return head

  const tail = rest
    .map((block, index) => {
      const chunk = chunks[index + 1]
      const isSubList =
        chunk?.kind === 'block' &&
        (chunk.node.tagName === 'ul' || chunk.node.tagName === 'ol')
      const separator = isSubList ? '\n' : '\n\n'
      return `${separator}${indentLines(block, indent)}`
    })
    .join('')

  return `${head}${tail}`
}

function serializeBlocksToMarkdown(nodes: ReadonlyArray<HastNodeLike> | undefined): string {
  const blocks = filterSignificantChildren(nodes)
    .map(serializeBlockNodeToMarkdown)
    .filter((block) => block.length > 0)
  return blocks.join('\n\n')
}

function serializeBlockNodeToMarkdown(node: HastNodeLike): string {
  if (node.type === 'text') return (node.value ?? '').trim()
  if (node.type !== 'element' || !node.tagName) {
    return serializeBlocksToMarkdown(node.children)
  }

  const tag = node.tagName.toLowerCase()
  switch (tag) {
    case 'p':
      return serializeInlineToMarkdown(node.children).trim()
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6': {
      const level = Number(tag.slice(1))
      return `${'#'.repeat(level)} ${serializeInlineToMarkdown(node.children).trim()}`
    }
    case 'hr':
      return '---'
    case 'pre': {
      const codeNode = node.children?.find((c) => c.type === 'element' && c.tagName === 'code')
      const lang = codeNode ? getCodeLanguage(codeNode) : ''
      const code = extractHastText(codeNode ?? node).replace(/\n$/, '')
      const backtickRuns = code.match(/`+/g)
      const maxRun = backtickRuns ? Math.max(...backtickRuns.map((m) => m.length)) : 0
      const fence = '`'.repeat(Math.max(3, maxRun + 1))
      return `${fence}${lang}\n${code}\n${fence}`
    }
    case 'ul': {
      const items = filterSignificantChildren(node.children).filter(
        (c) => c.type === 'element' && c.tagName?.toLowerCase() === 'li',
      )
      return items.map((li) => serializeListItemToMarkdown(li, '- ')).join('\n')
    }
    case 'ol': {
      const rawStart = node.properties?.start
      const start = typeof rawStart === 'number' && Number.isFinite(rawStart) ? rawStart : 1
      const items = filterSignificantChildren(node.children).filter(
        (c) => c.type === 'element' && c.tagName?.toLowerCase() === 'li',
      )
      return items.map((li, idx) => serializeListItemToMarkdown(li, `${start + idx}. `)).join('\n')
    }
    case 'blockquote': {
      const inner = serializeBlocksToMarkdown(node.children)
      return inner
        .split('\n')
        .map((line) => (line ? `> ${line}` : '>'))
        .join('\n')
    }
    case 'table':
      return serializeTableToMarkdown(node)
    default:
      return serializeInlineToMarkdown(node.children).trim()
  }
}

/**
 * Serializes a top-level Markdown blockquote's inner content for rich clipboard copy.
 * Unwraps the outer `<blockquote>` container so drafts (e.g. Slack / email / PR replies)
 * paste cleanly without an unwanted quote bar or background box, while preserving nested quotes.
 */
export function serializeBlockquoteForCopy(node: HastNodeLike | undefined): RichClipboardContent | null {
  if (!node || !Array.isArray(node.children)) return null
  const significant = filterSignificantChildren(node.children)
  if (significant.length === 0) return null

  const html = significant.map(serializeNodeToHtml).join('')
  const plain = serializeBlocksToMarkdown(node.children)
  if (!plain.trim()) return null
  return { plain, html }
}

/**
 * Serializes a Markdown table for rich clipboard copy:
 * - `text/html`: clean semantic `<table>` for Notion / Gmail / Docs / Sheets / Apple Notes
 * - `text/plain`: GFM Markdown pipe table for GitHub / Obsidian / plain text
 */
export function serializeTableForCopy(node: HastNodeLike | undefined): RichClipboardContent | null {
  if (!node || node.type !== 'element' || node.tagName?.toLowerCase() !== 'table') return null
  const plain = serializeTableToMarkdown(node)
  if (!plain.trim()) return null
  const html = serializeNodeToHtml(node)
  return { plain, html }
}
