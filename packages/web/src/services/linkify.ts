import { LinkifyIt, REBuilder } from 'linkify-it'
import type { Options as ReactMarkdownOptions } from 'react-markdown'

type RemarkPluggable = NonNullable<ReactMarkdownOptions['remarkPlugins']>[number]

export type LinkClassification =
  | { readonly kind: 'external'; readonly href: string; readonly openInNewTab: boolean }
  | { readonly kind: 'anchor'; readonly href: string }
  | { readonly kind: 'path'; readonly displayPath: string }
  | { readonly kind: 'unsafe' }

export type TextLinkSegment =
  | { readonly type: 'text'; readonly value: string }
  | { readonly type: 'link'; readonly text: string; readonly href: string }

/**
 * CJK ideographs, Hiragana, Katakana, Hangul — treated as valid boundary
 * characters immediately before or after a bare URL host so prose like
 * `访问https://example.com查看` or `打开www.example.com/a，看看` splits cleanly.
 */
const CJK_CHAR_SRC = '[\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\uac00-\\ud7af]'

/**
 * Extra fullwidth / symbol terminators that Unicode categorizes as Symbol (Sm/Sc)
 * rather than Punctuation (P), so `uc.micro`'s `P` class alone does not stop on them.
 */
const EXTRA_TEXT_SEPARATORS = /[><\uff5c\uff1c\uff1e\uff5e\u301c\uffe5]/

const DISALLOWED_WWW_PREFIX = /[a-zA-Z0-9._/@-]/
const ASCII_CONTROL_OR_SPACE = /[\u0000-\u0020]+/g
const LITERAL_WEB_URL_PREFIX = /^(?:https?:\/\/|www\.)/i

/**
 * Invisible Unicode whitespace recognized by micromark's `unicodeWhitespace` to
 * terminate GFM literal autolinks at CJK boundaries before re-parsing, then stripped
 * from the text node immediately following the cut link.
 */
const AUTOLINK_BOUNDARY_MARKER = '\uFEFF'
const AUTOLINK_BOUNDARY_MARKER_RE = /\uFEFF/g

/**
 * Caps the number of chained bare-URL re-parse passes per inline container
 * (`paragraph`, `heading`, `tableCell`). Beyond this cap, trailing Markdown
 * after subsequent bare URLs degrades to plain text while `linkifyMdastTree`
 * still linkifies the URLs themselves.
 */
const MAX_REPARSE_PASSES = 32

class CjkREBuilder extends REBuilder {
  override get_text_separators(): RegExp {
    return (this.cache.text_separators ??= EXTRA_TEXT_SEPARATORS)
  }

  private getHostLetterSource(): string {
    return `(?:(?!${this.get_text_separators().source}|${this.src_ZPCc}|${CJK_CHAR_SRC})${this.src_Any})`
  }

  override get_domain_root(): RegExp {
    const letter = this.getHostLetterSource()
    return (this.cache.src_domain_root ??= new RegExp(`(?:${this.get_xn().source}|${letter}{1,63})`))
  }

  override get_domain(): RegExp {
    const letter = this.getHostLetterSource()
    return (this.cache.src_domain ??= new RegExp(
      `(?:${this.get_xn().source}|(?:${letter})|(?:${letter}(?:-|${letter}){0,61}${letter}))`,
    ))
  }

  override get_host_terminator(): RegExp {
    const dashRule = this.opts['---'] ? '-(?!--)|' : '-|'
    return (this.cache.src_host_terminator ??= new RegExp(
      `(?=$|${this.get_text_separators().source}|${this.src_ZPCc}|${CJK_CHAR_SRC})(?!${dashRule}_|:\\d|\\.-|\\.(?!$|${this.src_ZPCc}|${CJK_CHAR_SRC}))`,
    ))
  }

  override get_schema_search(): RegExp {
    return (this.cache.schema_search ??= new RegExp(
      `(^|(?!_)(?:${this.get_text_separators().source}|${this.src_ZPCc}|${CJK_CHAR_SRC}))(${this.get_schema_names().source})`,
      'ig',
    ))
  }
}

let wwwTailValidator: RegExp | null = null

const bareUrlLinkifier = new LinkifyIt({
  rebuilder: new CjkREBuilder(),
  fuzzyLink: false,
  fuzzyEmail: false,
})
  .add('ftp:', null)
  .add('mailto:', null)
  .add('//', null)
  .add('www.', {
    validate(text, pos) {
      const start = pos - 4
      if (start > 0 && DISALLOWED_WWW_PREFIX.test(text[start - 1] ?? '')) {
        return 0
      }
      if (!wwwTailValidator) return 0
      wwwTailValidator.lastIndex = pos
      const match = wwwTailValidator.exec(text)
      return match ? match[0].length : 0
    },
    normalize(match) {
      match.url = `https://${match.raw}`
    },
  })

wwwTailValidator = new RegExp(
  `(?:(?:${bareUrlLinkifier.re.get_domain().source})[.]){1,10}${bareUrlLinkifier.re.get_domain_root().source}${bareUrlLinkifier.re.get_port().source}${bareUrlLinkifier.re.get_host_terminator().source}${bareUrlLinkifier.re.get_path().source}`,
  'iy',
)

function isDangerousProtocol(normalized: string): boolean {
  return (
    normalized.startsWith('javascript:')
    || normalized.startsWith('data:')
    || normalized.startsWith('vbscript:')
  )
}

function safeDecodeUri(value: string): string {
  try {
    return decodeURI(value)
  } catch {
    return value
  }
}

/**
 * Classifies a Markdown link target into:
 * - `external`: safe external URL (`http://`, `https://` opening in a new tab; `mailto:` without `target="_blank"`)
 * - `anchor`: in-page hash link with a fragment name (`#section`, GFM footnotes `#md-r0-fn-1`)
 * - `path`: local file path or `file://...` reference rendered as a non-navigable path badge
 * - `unsafe`: empty, bare `#`, or dangerous protocol (`javascript:`, `data:`, `vbscript:`, or other unknown schemes)
 */
export function classifyLinkTarget(rawTarget: string): LinkClassification {
  const target = rawTarget.trim()
  if (!target) return { kind: 'unsafe' }

  const normalized = target.replace(ASCII_CONTROL_OR_SPACE, '').toLowerCase()
  if (isDangerousProtocol(normalized)) {
    return { kind: 'unsafe' }
  }

  if (normalized.startsWith('http://') || normalized.startsWith('https://')) {
    return { kind: 'external', href: target, openInNewTab: true }
  }

  if (normalized.startsWith('mailto:')) {
    return { kind: 'external', href: target, openInNewTab: false }
  }

  if (target.startsWith('#')) {
    return target.length > 1 ? { kind: 'anchor', href: target } : { kind: 'unsafe' }
  }

  // `mdast-util-to-hast` percent-encodes non-ASCII chars, spaces, and backslashes in local
  // targets (e.g. `notes/%E4%B8%AD%E6%96%87.md`, `C:%5CUsers%5Cme%5Ca.ts`), so decode first.
  const decoded = safeDecodeUri(target)
  const decodedNormalized = decoded.replace(ASCII_CONTROL_OR_SPACE, '').toLowerCase()
  if (isDangerousProtocol(decodedNormalized)) {
    return { kind: 'unsafe' }
  }

  if (decodedNormalized.startsWith('file://')) {
    const cleanedPath = decoded.slice('file://'.length)
    return cleanedPath ? { kind: 'path', displayPath: cleanedPath } : { kind: 'unsafe' }
  }

  // Reject any other explicit URI scheme (e.g. blob:, about:) while keeping
  // Windows drive paths (C:\...) and file:line references (App.tsx:42).
  if (
    /^[a-z][a-z0-9+.-]*:/i.test(decodedNormalized)
    && !/^[a-z]:[\\/]/i.test(decoded)
    && !/^[^:/?#]+\.[a-z0-9]+:\d+/i.test(decoded)
  ) {
    return { kind: 'unsafe' }
  }

  return { kind: 'path', displayPath: decoded }
}

/**
 * Splits plain text into alternating text and safe external URL segments
 * (`http://`, `https://`, `www.`), preserving CJK character and punctuation boundaries.
 */
export function splitTextWithLinks(text: string): ReadonlyArray<TextLinkSegment> {
  if (!text) return []

  const matches = bareUrlLinkifier.match(text)
  if (!matches || matches.length === 0) {
    return [{ type: 'text', value: text }]
  }

  const segments: TextLinkSegment[] = []
  let cursor = 0

  for (const match of matches) {
    const classified = classifyLinkTarget(match.url)
    if (classified.kind !== 'external' || !classified.openInNewTab) continue

    if (match.index > cursor) {
      segments.push({ type: 'text', value: text.slice(cursor, match.index) })
    }
    segments.push({ type: 'link', text: match.raw, href: classified.href })
    cursor = match.lastIndex
  }

  if (segments.length === 0) {
    return [{ type: 'text', value: text }]
  }

  if (cursor < text.length) {
    segments.push({ type: 'text', value: text.slice(cursor) })
  }

  return segments
}

interface MdastPosition {
  readonly start?: { readonly offset?: number }
  readonly end?: { readonly offset?: number }
}

interface MdastNode {
  type: string
  value?: string
  url?: string
  title?: string | null
  children?: MdastNode[]
  position?: MdastPosition
}

interface RemarkProcessorLike {
  data: () => object
  parse?: (doc: string) => MdastNode
}

interface VFileLike {
  value?: unknown
}

const SKIP_LINKIFY_NODE_TYPES = new Set([
  'code',
  'inlineCode',
  'link',
  'linkReference',
  'definition',
  'html',
  'image',
  'imageReference',
])

function isGfmAutolinkFromMarkdown(ext: unknown): boolean {
  if (!ext || typeof ext !== 'object') return false
  const enter = (ext as { enter?: Record<string, unknown> }).enter
  return Boolean(enter && 'literalAutolink' in enter)
}

/**
 * Strips `transformGfmAutolinkLiterals` from `mdast-util-gfm-autolink-literal` while
 * keeping its `enter`/`exit` handlers so micromark's `protocolAutolink` and `wwwAutolink`
 * tokens still protect `_`, `*`, and `~` inside URLs from emphasis/strikethrough parsing.
 */
function stripGfmAutolinkTransforms(list: unknown[]): unknown[] {
  return list.map((item) => {
    if (Array.isArray(item)) {
      return stripGfmAutolinkTransforms(item)
    }
    if (isGfmAutolinkFromMarkdown(item)) {
      const { transforms: _transforms, ...rest } = item as Record<string, unknown>
      return rest
    }
    return item
  })
}

const INLINE_CONTAINER_NODE_TYPES = new Set([
  'paragraph',
  'heading',
  'tableCell',
])

const URL_BEARING_NODE_TYPES = new Set([
  'link',
  'image',
  'definition',
])

function readVFileSource(file: VFileLike | undefined): string | null {
  const raw = file?.value
  let text: string | null = null
  if (typeof raw === 'string') text = raw
  else if (raw instanceof Uint8Array) text = new TextDecoder().decode(raw)
  // micromark strips a leading UTF-8 BOM before computing `node.position` offsets.
  return text === null ? null : text.replace(/^\uFEFF/, '')
}

/**
 * Returns the raw text and source start offset ONLY for true bare GFM literal web
 * autolinks (verified via `source.slice(start, end) === text`), ensuring explicit
 * `<https://...>` angle-bracket autolinks and `[url](url)` Markdown links are untouched.
 */
function getBareLiteralWebAutolink(
  node: MdastNode,
  source: string | null,
): { readonly text: string; readonly startOffset: number | null } | null {
  if (node.type !== 'link' || node.title != null || typeof node.url !== 'string') {
    return null
  }
  if (!Array.isArray(node.children) || node.children.length !== 1) {
    return null
  }
  const onlyChild = node.children[0]
  if (!onlyChild || onlyChild.type !== 'text' || typeof onlyChild.value !== 'string') {
    return null
  }
  const text = onlyChild.value
  if (!LITERAL_WEB_URL_PREFIX.test(text)) {
    return null
  }
  if (
    node.url !== text
    && node.url !== `http://${text}`
    && node.url !== `https://${text}`
  ) {
    return null
  }

  const startOffset = node.position?.start?.offset
  const endOffset = node.position?.end?.offset
  if (source !== null) {
    if (typeof startOffset !== 'number' || typeof endOffset !== 'number') {
      return null
    }
    if (source.slice(startOffset, endOffset) !== text) {
      return null
    }
    return { text, startOffset }
  }

  return { text, startOffset: null }
}

function findFirstAutolinkCutOffset(node: MdastNode, source: string): number | null {
  if (node.type === 'link') {
    const bare = getBareLiteralWebAutolink(node, source)
    if (bare && bare.startOffset !== null) {
      const segments = splitTextWithLinks(bare.text)
      const first = segments[0]
      if (first?.type === 'link' && first.text.length > 0 && first.text.length < bare.text.length) {
        return bare.startOffset + first.text.length
      }
    }
    return null
  }

  if (SKIP_LINKIFY_NODE_TYPES.has(node.type) || !Array.isArray(node.children)) {
    return null
  }

  for (const child of node.children) {
    const found = findFirstAutolinkCutOffset(child, source)
    if (found !== null) return found
  }

  return null
}

/**
 * Collects at most ONE (the leftmost) cut offset per inline container (`paragraph`,
 * `heading`, `tableCell`). Cutting only the leftmost over-eaten bare autolink per
 * inline container avoids inserting a second marker into what re-parses as an explicit
 * `[label](url)` or `![alt](url)` destination; any later bare autolinks in the same
 * container are evaluated on the next pass against the freshly re-parsed tree.
 */
function collectAutolinkCutOffsets(node: MdastNode, source: string, cuts: number[]): void {
  if (INLINE_CONTAINER_NODE_TYPES.has(node.type)) {
    const firstCut = findFirstAutolinkCutOffset(node, source)
    if (firstCut !== null) {
      cuts.push(firstCut)
    }
    return
  }

  if (node.type === 'link') {
    const firstCut = findFirstAutolinkCutOffset(node, source)
    if (firstCut !== null) {
      cuts.push(firstCut)
    }
    return
  }

  if (SKIP_LINKIFY_NODE_TYPES.has(node.type) || !Array.isArray(node.children)) {
    return
  }

  for (const child of node.children) {
    collectAutolinkCutOffsets(child, source, cuts)
  }
}

function insertBoundaryMarkers(source: string, offsets: ReadonlyArray<number>): string {
  const uniqueDescending = [...new Set(offsets)].sort((a, b) => b - a)
  let next = source
  for (const offset of uniqueDescending) {
    next = `${next.slice(0, offset)}${AUTOLINK_BOUNDARY_MARKER}${next.slice(offset)}`
  }
  return next
}

/**
 * Strips any inserted `\uFEFF` boundary markers from text nodes (even when GFM
 * strips trailing punctuation such as `_`, `.`, `*`, `~`, `!` before the marker)
 * and cleans up any leaked raw `\uFEFF` in `link`/`image`/`definition` URLs.
 */
function stripInsertedBoundaryMarkers(node: MdastNode): void {
  if (URL_BEARING_NODE_TYPES.has(node.type) && typeof node.url === 'string') {
    const cleanedUrl = node.url.replace(AUTOLINK_BOUNDARY_MARKER_RE, '')
    if (cleanedUrl !== node.url) {
      node.url = cleanedUrl
    }
  }

  if (!Array.isArray(node.children)) {
    return
  }

  const nextChildren: MdastNode[] = []
  let changed = false

  for (const child of node.children) {
    if (
      child.type === 'text'
      && typeof child.value === 'string'
      && child.value.includes(AUTOLINK_BOUNDARY_MARKER)
    ) {
      changed = true
      const stripped = child.value.replace(AUTOLINK_BOUNDARY_MARKER_RE, '')
      if (stripped.length > 0) {
        nextChildren.push({ ...child, value: stripped })
      }
      continue
    }

    stripInsertedBoundaryMarkers(child)
    nextChildren.push(child)
  }

  if (changed) {
    node.children = nextChildren
  }
}

function segmentsToMdastNodes(segments: ReadonlyArray<TextLinkSegment>): MdastNode[] {
  return segments.map((segment) => (
    segment.type === 'text'
      ? { type: 'text', value: segment.value }
      : {
          type: 'link',
          title: null,
          url: segment.href,
          children: [{ type: 'text', value: segment.text }],
        }
  ))
}

function linkifyMdastTree(node: MdastNode, source: string | null): void {
  if (SKIP_LINKIFY_NODE_TYPES.has(node.type) || !Array.isArray(node.children)) {
    return
  }

  const nextChildren: MdastNode[] = []
  let changed = false

  for (const child of node.children) {
    if (child.type === 'text' && typeof child.value === 'string') {
      const segments = splitTextWithLinks(child.value)
      if (segments.length === 1 && segments[0]?.type === 'text') {
        nextChildren.push(child)
        continue
      }

      changed = true
      nextChildren.push(...segmentsToMdastNodes(segments))
      continue
    }

    const bare = getBareLiteralWebAutolink(child, source)
    if (bare !== null) {
      const segments = splitTextWithLinks(bare.text)
      const hasLink = segments.some((segment) => segment.type === 'link')
      if (hasLink) {
        const unchanged = segments.length === 1
          && segments[0]?.type === 'link'
          && segments[0].href === child.url
          && segments[0].text === bare.text
        if (!unchanged) {
          changed = true
          nextChildren.push(...segmentsToMdastNodes(segments))
          continue
        }
      }
      nextChildren.push(child)
      continue
    }

    linkifyMdastTree(child, source)
    nextChildren.push(child)
  }

  if (changed) {
    node.children = nextChildren
  }
}

/**
 * Remark plugin to place after `remarkGfm` and BEFORE `remarkBreaks`:
 * - Keeps micromark's `protocolAutolink` & `wwwAutolink` enabled so `_`, `*`, and `~`
 *   inside bare URLs are never sliced by emphasis/strikethrough, while disabling bare
 *   `emailAutolink` and stripping GFM's post-parse autolink regex pass.
 * - When a bare GFM autolink swallows trailing CJK punctuation and subsequent Markdown
 *   syntax (e.g. `https://example.com/a，**重要**`), inserts an invisible Unicode
 *   whitespace boundary (`\uFEFF`) at the exact URL end, re-parses so trailing Markdown
 *   parses normally, strips the inserted markers, and then linkifies remaining plain text
 *   nodes (such as CJK-prefixed `www.` links) while leaving explicit `<url>` and `[url](url)` intact.
 */
export const remarkLinkifyBareUrls: RemarkPluggable = function remarkLinkifyBareUrls(
  this: RemarkProcessorLike,
) {
  const processor = this
  const data = processor.data() as {
    micromarkExtensions?: unknown[]
    fromMarkdownExtensions?: unknown[]
  }
  const micromarkExtensions = (data.micromarkExtensions ??= [])
  micromarkExtensions.push({
    disable: { null: ['emailAutolink'] },
  })

  if (Array.isArray(data.fromMarkdownExtensions)) {
    data.fromMarkdownExtensions = stripGfmAutolinkTransforms(data.fromMarkdownExtensions)
  }

  return (tree: MdastNode, file?: VFileLike) => {
    let activeTree = tree
    let activeSource = readVFileSource(file)
    let insertedAnyMarker = false

    if (activeSource !== null && typeof processor.parse === 'function') {
      for (let pass = 0; pass < MAX_REPARSE_PASSES; pass += 1) {
        const cuts: number[] = []
        collectAutolinkCutOffsets(activeTree, activeSource, cuts)
        if (cuts.length === 0) break

        activeSource = insertBoundaryMarkers(activeSource, cuts)
        activeTree = processor.parse(activeSource)
        insertedAnyMarker = true
      }

      if (insertedAnyMarker) {
        if (file) file.value = activeSource
        stripInsertedBoundaryMarkers(activeTree)
        if (activeTree !== tree && Array.isArray(activeTree.children)) {
          tree.children = activeTree.children
        }
      }
    }

    linkifyMdastTree(tree, activeSource)
  }
}
