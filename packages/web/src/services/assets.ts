import type { AssetKind, AssetRecord, Message } from '@damiao/contracts'

export const assetKindLabels: Record<AssetKind, string> = {
  document: '文档',
  image: '图片',
  code: '代码',
  other: '其他',
}

export function formatAssetBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}

export function formatAssetDate(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export interface AssetStatusBadge {
  readonly label: string
  readonly tone: 'library' | 'artifact' | 'archived'
}

export function assetStatusBadge(asset: AssetRecord): AssetStatusBadge {
  if (asset.status === 'archived') return { label: '已归档', tone: 'archived' }
  if (asset.zone === 'library' || asset.inLibrary) return { label: '资料库已保护', tone: 'library' }
  return { label: '产出', tone: 'artifact' }
}

/** Items under `library/` are the user's own files: they live there for good and are never un-promoted. */
export function isLibraryZoneAsset(asset: AssetRecord): boolean {
  return asset.zone === 'library'
}

export function canLeaveLibrary(asset: AssetRecord): boolean {
  return asset.zone === 'artifact' && asset.inLibrary
}

type ChatMessage = Pick<Message, 'id' | 'role'>

/**
 * Assets are stamped with the user message that opened their turn, so they have to be moved onto an
 * assistant reply before they can be shown. Each reply claims the longest-waiting unanswered user
 * message, which routes queued turns (`U1, U2, A1, A2`) to one reply each; anything still waiting
 * once the last reply has gone out joins that reply, which is how a steer (`U1, U2, A`) keeps both
 * messages' artifacts. A user message that has no reply yet keeps its artifacts until one arrives,
 * and no asset is ever attached twice.
 */
export function mapAssetsToReplies(
  messages: ReadonlyArray<ChatMessage>,
  assets: ReadonlyArray<AssetRecord>,
): ReadonlyMap<string, ReadonlyArray<AssetRecord>> {
  const pending = new Map<string, AssetRecord[]>()
  for (const asset of assets) {
    if (asset.zone !== 'artifact' || !asset.messageId) continue
    const bucket = pending.get(asset.messageId)
    if (bucket) bucket.push(asset)
    else pending.set(asset.messageId, [asset])
  }
  if (pending.size === 0) return new Map()

  const attached = new Map<string, AssetRecord[]>()
  const attach = (replyId: string, sourceId: string) => {
    const bucket = pending.get(sourceId)
    if (!bucket) return
    pending.delete(sourceId)
    const existing = attached.get(replyId)
    if (existing) existing.push(...bucket)
    else attached.set(replyId, [...bucket])
  }

  const unanswered: { readonly id: string; readonly index: number }[] = []
  let lastReplyId: string | null = null
  let lastReplyIndex = -1
  messages.forEach((message, index) => {
    if (message.role === 'user') {
      unanswered.push({ id: message.id, index })
      return
    }
    if (message.role !== 'assistant') return
    attach(message.id, message.id)
    const claimed = unanswered.shift()
    if (claimed) attach(message.id, claimed.id)
    lastReplyId = message.id
    lastReplyIndex = index
  })

  if (lastReplyId !== null) {
    for (const turn of unanswered) {
      if (turn.index < lastReplyIndex) attach(lastReplyId, turn.id)
    }
  }

  for (const bucket of attached.values()) {
    bucket.sort((left, right) => left.createdAt.localeCompare(right.createdAt))
  }
  return attached
}
