import type { Message } from '@damiao/contracts'
import type { Options } from 'modern-screenshot'

export const SHARE_CARD_THEMES = {
  paper: {
    label: '暖纸', canvas: '#EFECE6', surface: '#FDFBF7', text: '#1F1D1A', muted: '#736B62', accent: '#C88A2E',
    border: 'rgba(28, 25, 23, 0.08)', code: '#F3EFE8', link: '#835519',
    shadow: '0 18px 48px -16px rgba(28, 25, 23, 0.14), 0 2px 6px rgba(28, 25, 23, 0.04)',
  },
  ink: {
    label: '曜石', canvas: '#121110', surface: '#1C1A18', text: '#F2EDE4', muted: '#9A9186', accent: '#DFA043',
    border: 'rgba(255, 250, 240, 0.09)', code: '#26231F', link: '#E8B96E',
    shadow: '0 18px 48px -16px rgba(0, 0, 0, 0.46), 0 2px 6px rgba(0, 0, 0, 0.18)',
  },
  mist: {
    label: '雾蓝', canvas: '#E9EEF3', surface: '#FFFFFF', text: '#16202A', muted: '#64748B', accent: '#4A6FA5',
    border: 'rgba(15, 23, 42, 0.08)', code: '#F0F4F8', link: '#385B8D',
    shadow: '0 18px 48px -16px rgba(15, 23, 42, 0.12)',
  },
} as const

export type ShareCardTheme = keyof typeof SHARE_CARD_THEMES
export const SHARE_CARD_WIDTHS = { standard: 480, wide: 640 } as const
export type ShareCardWidth = keyof typeof SHARE_CARD_WIDTHS

export function defaultShareCardWidth(content: string): ShareCardWidth {
  const fence = /^[ \t]*(?:`{3,}|~{3,})/m
  const tableDelimiter = /^[ \t]*(?=[^\r\n]*\|)\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*\r?$/m
  return fence.test(content) || tableDelimiter.test(content) ? 'wide' : 'standard'
}

export function isWorldFactStatus(message: Message): boolean {
  return message.refs.some((ref) => ref && typeof ref === 'object' && 'kind' in ref && ref.kind === 'world_fact_status')
}

export function precedingShareQuestion(messages: readonly Message[], replyId: Message['id']): string | undefined {
  const index = messages.findIndex((message) => message.id === replyId)
  const reply = messages[index]
  if (reply?.role !== 'assistant') return undefined
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const candidate = messages[cursor]
    if (!candidate || candidate.threadId !== reply.threadId || candidate.silent || candidate.role === 'system' || isWorldFactStatus(candidate)) continue
    if (candidate.role === 'assistant') break
    const question = candidate.content.trim()
    if (question) return question
  }
  return undefined
}

export function formatShareDate(timestamp: string): string {
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return ''
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part) => String(part).padStart(2, '0')).join('.')
}

export function shareCardFilename(message: Pick<Message, 'id' | 'content' | 'createdAt'>): string {
  const date = formatShareDate(message.createdAt).replaceAll('.', '') || 'undated'
  const plainText = message.content
    .replace(/^[\t ]*(?:`{3,}|~{3,}).*$/gm, '')
    .replace(/^[\t ]*(?:>[\t ]*)*(?:(?:#{1,6}|[-+*]|\d+[.)])[\t ]+(?:\[[ xX]\][\t ]+)?)?/gm, '')
    .replace(/!?\[([^\]\r\n]*)\]\((?:[^()\r\n]|\([^()\r\n]*\))*\)/g, '$1')
    .replace(/[`*_~]/g, '')
    .replace(/[\t\r\n\f\v]/g, ' ')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
    .replace(/\s+/gu, ' ')
    .replace(/^[ .-]+|[ .-]+$/g, '')
  const excerpt = Array.from(plainText).slice(0, 20).join('').replace(/[ .-]+$/g, '')
  const suffix = message.id.replace(/[^a-z0-9]/gi, '').slice(-8).toLowerCase()
  const fallback = suffix ? `note-${suffix}` : 'note'
  return `${/[\p{L}\p{N}]/u.test(excerpt) ? excerpt : fallback}-${date}.png`
}

const PNG = 'image/png'
const MAX_CANVAS_SIDE = 16_384
const MAX_CANVAS_PIXELS = 16_000_000

type Capture = (node: HTMLElement) => Promise<Blob>
type Rasterize = (node: HTMLElement, options: Options) => Promise<Blob>

export async function captureShareCard(node: HTMLElement, rasterize?: Rasterize): Promise<Blob> {
  await node.ownerDocument.fonts?.ready
  const render = rasterize ?? (await import('modern-screenshot')).domToBlob
  // The preview scales an ancestor. Use the card's unscaled layout dimensions.
  const { offsetWidth: width, offsetHeight: height } = node
  // Keep the entire card within both the side and area limits, including on mobile.
  const scale = Math.min(2, MAX_CANVAS_SIDE / Math.max(width, height), Math.sqrt(MAX_CANVAS_PIXELS / (width * height)))
  return render(node, { type: PNG, scale, width, height, maximumCanvasSize: MAX_CANVAS_SIDE })
}

export async function copyShareCard(
  node: HTMLElement,
  capture: Capture = captureShareCard,
  clipboard: Pick<Clipboard, 'write'> | undefined = globalThis.navigator?.clipboard,
  Item: typeof ClipboardItem | undefined = globalThis.ClipboardItem,
): Promise<'copied' | 'unavailable' | 'denied'> {
  if (!clipboard?.write || !Item || Item.supports?.(PNG) === false) return 'unavailable'

  const png = capture(node)
  // Start the write within the click gesture and let the item wait for the PNG.
  const writeImage = async () => {
    try {
      await clipboard.write([new Item({ [PNG]: png })])
      return 'copied' as const
    } catch {
      return 'denied' as const
    }
  }
  const [result] = await Promise.all([writeImage(), png])
  return result
}

export async function saveShareCard(node: HTMLElement, filename: string, capture: Capture = captureShareCard) {
  const png = await capture(node)
  const document = node.ownerDocument
  const url = URL.createObjectURL(png)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.append(link)
  try {
    link.click()
  } finally {
    link.remove()
    // Give the browser time to consume the URL after the click.
    setTimeout(() => URL.revokeObjectURL(url), 1_000)
  }
}
