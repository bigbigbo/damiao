import type { Blockquote, Root, RootContent } from 'mdast'
import type { Plugin } from 'unified'

type Marker = { readonly kind: 'open'; readonly title: string; readonly open: boolean } | { readonly kind: 'close' }

const opening = /^( {0,3})<details([ \t]+open(?:[ \t]*=[ \t]*(?:"(?:open)?"|'(?:open)?'|open))?)?[ \t]*>[ \t]*(.*)$/i
const summary = /^ {0,3}<summary[ \t]*>(.*)$/i
const endSummary = /<\/summary[ \t]*>/i
const closing = /<\/details[ \t]*>[ \t]*$/i

function readSummary(lines: string[], start: number, inline: string) {
  let end = start
  if (!inline) {
    do { end += 1 } while (end < lines.length && !lines[end]!.trim())
  }
  const first = summary.exec(inline || lines[end] || '')
  if (!first) return null

  const parts: string[] = []
  for (let line = first[1]!; end < lines.length; line = lines[++end] ?? '') {
    const close = endSummary.exec(line)
    if (close) {
      parts.push(line.slice(0, close.index))
      return { title: parts.join(' ').replace(/\s+/g, ' ').trim(), end, rest: line.slice(close.index + close[0].length).trimStart() }
    }
    if (/^\s*<(?:\/?details|summary)(?=[\s>])/i.test(line)) break
    parts.push(line)
  }
  return null
}

// Use Markdown's own block parser to distinguish delimiters from literal code and raw HTML.
// Only our generated marker nodes become elements; no user HTML or attributes are passed through.
export const remarkMarkDetails: Plugin<[], Root> = function () {
  const processor = this
  return (tree, file) => {
    const source = String(file).replace(/^\uFEFF/, '')
    if (!/<details[\s>]/i.test(source)) return

    let prefix = 'damiao-details-'
    while (source.includes(prefix)) prefix += 'x'
    const markers = new Map<string, Marker>()
    const lines = source.split(/\r\n?|\n/)
    const edits: Array<{ start: number; end: number; replacement: string[]; marker: string }> = []
    const marker = (value: Marker) => {
      const key = `<!--${prefix}${markers.size}-->`
      markers.set(key, value)
      return key
    }

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!
      const start = opening.exec(line)
      if (start) {
        const index = i
        const inline = start[3]!
        const label = readSummary(lines, i, inline)
        if (label) i = label.end
        const key = marker({ kind: 'open', title: label?.title || '详情', open: Boolean(start[2]) })
        const rest = label?.rest ?? inline
        const end = closing.exec(rest)
        const body = end ? rest.slice(0, end.index) : rest
        edits.push({
          start: index,
          end: i,
          marker: key,
          replacement: [
            '', `${start[1]}${key}`,
            ...(body ? [body] : []),
            ...(end ? ['', marker({ kind: 'close' })] : []),
          ],
        })
      } else if (/^ {0,3}<\/details[ \t]*>[ \t]*$/i.test(line)) {
        const key = marker({ kind: 'close' })
        edits.push({ start: i, end: i, marker: key, replacement: ['', key] })
      }
    }
    if (!edits.length) return

    const applyEdits = (accepted?: Set<string>) => {
      const result: string[] = []
      let cursor = 0
      for (const edit of edits) {
        if (accepted && !accepted.has(edit.marker)) continue
        result.push(...lines.slice(cursor, edit.start), ...edit.replacement)
        cursor = edit.end + 1
      }
      return result.concat(lines.slice(cursor)).join('\n')
    }
    let patchedSource = applyEdits()
    let parsed = processor.parse(patchedSource) as Root
    const accepted = new Set(parsed.children.flatMap((node) =>
      node.type === 'html' && markers.has(node.value) ? [node.value] : [],
    ))
    if (!accepted.size) return
    if (edits.some((edit) => !accepted.has(edit.marker))) {
      patchedSource = applyEdits(accepted)
      parsed = processor.parse(patchedSource) as Root
    }
    tree.children = parsed.children
    file.value = patchedSource
    file.data.damiaoDetails = markers
  }
}

// Assemble the containers only after source reparsing (including CJK URL repair) is finished.
export const remarkDetails: Plugin<[], Root> = () => (tree, file) => {
  const markers = file.data.damiaoDetails as Map<string, Marker> | undefined
  if (!markers) return

  const stack: Array<{ start: Extract<Marker, { kind: 'open' }>; parent: RootContent[] }> = []
  const result: RootContent[] = []
  let children = result
  for (const node of tree.children) {
    const boundary = node.type === 'html' ? markers.get(node.value) : undefined
    if (boundary?.kind === 'open') {
      stack.push({ start: boundary, parent: children })
      children = []
    } else if (boundary?.kind === 'close') {
      const frame = stack.pop()
      if (!frame) continue
      const title = {
        type: 'paragraph' as const,
        data: { hName: 'summary' },
        children: [{ type: 'text' as const, value: frame.start.title }],
      }
      frame.parent.push({
        type: 'blockquote',
        data: { hName: 'details', hProperties: { open: frame.start.open } },
        children: [title, ...children] as Blockquote['children'],
      })
      children = frame.parent
    } else {
      children.push(node)
    }
  }
  // Streaming or unfinished blocks should still show their Markdown body.
  while (stack.length) {
    const frame = stack.pop()!
    frame.parent.push(...children)
    children = frame.parent
  }
  tree.children = result
}
