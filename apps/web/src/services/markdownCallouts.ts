import type { Element, Root } from 'hast'
import type { Plugin } from 'unified'
import { extractHastText } from './markdownCopy.js'

export const calloutTypes = ['note', 'tip', 'important', 'warning', 'caution'] as const
export type CalloutType = typeof calloutTypes[number]

export function isCalloutType(value: unknown): value is CalloutType {
  return calloutTypes.some((type) => type === value)
}

export const rehypeCallouts: Plugin<[], Root> = () => (tree, file) => {
  const source = String(file).replace(/^\uFEFF/, '')
  function visit(parent: Root | Element) {
    if (parent.type === 'element' && parent.tagName === 'blockquote') {
      const paragraph = parent.children.find((child) => child.type !== 'text' || child.value.trim())
      if (paragraph?.type === 'element' && paragraph.tagName === 'p') {
        const first = paragraph.children[0]
        const match = first?.type === 'text' ? /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?=\s|$)/i.exec(first.value) : null
        const offset = paragraph.position?.start.offset
        if (match && first?.type === 'text' && offset !== undefined && source.startsWith(match[0], offset)) {
          const end = paragraph.children.findIndex((child) => child.type === 'element' && child.tagName === 'br')
          first.value = first.value.slice(match[0].length)
          const title = paragraph.children.slice(0, end < 0 ? undefined : end).map(extractHastText).join('').trim()
          parent.properties.dataCalloutType = match[1]!.toLowerCase()
          parent.properties.dataCalloutTitle = title
          const rest = end < 0 ? [] : paragraph.children.slice(end + 1)
          const leading = rest[0]
          if (leading?.type === 'text') leading.value = leading.value.replace(/^\n/, '')
          if (rest.length) paragraph.children = rest
          else parent.children = parent.children.filter((child) => child !== paragraph)
        }
      }
    }
    for (const child of parent.children) if (child.type === 'element') visit(child)
  }
  visit(tree)
}
