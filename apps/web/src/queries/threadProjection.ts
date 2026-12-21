import type { Thread, ThreadId } from '@damiao/contracts'

export function sortThreads(threads: readonly Thread[], status: Thread['status']) {
  return threads.filter((thread) => thread.status === status).sort((left, right) =>
    right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id),
  )
}

export function projectOpenThreadSnapshot(previous: readonly Thread[] | undefined, incoming: readonly Thread[]) {
  const cached = new Map(previous?.map((thread) => [thread.id, thread]))
  return sortThreads(incoming.map((thread) => {
    const old = cached.get(thread.id)
    return old && old.version > thread.version ? old : thread
  }), 'open')
}

export function filterArchivedThreads(threads: readonly Thread[], open: readonly Thread[] = []): readonly Thread[] {
  const openVersions = new Map(open.map(({ id, version }) => [id, version]))
  return threads.filter(({ id, status, version }) => status === 'closed' && version > (openVersions.get(id) ?? -1))
}

export function selectKnownThreads(open: readonly Thread[], archived: readonly Thread[]) {
  const latest = new Map(open.map((thread) => [thread.id, thread]))
  for (const thread of archived) {
    if (thread.version > (latest.get(thread.id)?.version ?? -1)) latest.set(thread.id, thread)
  }
  return [...latest.values()]
}

export function selectLatestThread(...candidates: readonly (Thread | undefined)[]) {
  return candidates.reduce<Thread | undefined>(
    (latest, thread) => thread && (!latest || thread.version > latest.version) ? thread : latest, undefined,
  )
}

export function replaceThread(items: readonly Thread[], thread: Thread, status: Thread['status']) {
  return sortThreads([...items.filter(({ id }) => id !== thread.id), thread], status)
}

export function projectOpenThread(items: readonly Thread[], thread: Thread) {
  if (items.some(({ id, version }) => id === thread.id && version >= thread.version)) return items
  return replaceThread(items, thread, 'open')
}

export function projectThreadRename(thread: Thread, title: string, version: number) {
  return thread.version > version ? thread : { ...thread, title, version }
}

export function projectThreadTouch(thread: Thread, title: string | null, version: number | null, updatedAt = thread.updatedAt): Thread {
  return {
    ...thread,
    title: thread.title ?? title,
    version: version !== null ? Math.max(thread.version, version) : thread.version,
    updatedAt,
  }
}

export function projectOpenThreadTouch(
  items: readonly Thread[] | undefined, id: ThreadId, title: string | null, version: number | null, updatedAt: string,
) {
  const thread = items?.find((item) => item.id === id)
  return items && thread ? replaceThread(items, projectThreadTouch(thread, title, version, updatedAt), 'open') : items
}

export function projectThreadStatus(
  cached: Thread | undefined, status: Thread['status'], version: number, updatedAt: string, committed?: Thread,
): { readonly thread: Thread | undefined } | null {
  // HTTP responses and SSE transitions can arrive in either order.
  if (cached && cached.version > version && cached.status !== status) return null
  return {
    thread: cached && cached.version > version ? cached : committed ?? (cached && { ...cached, status, version, updatedAt }),
  }
}
