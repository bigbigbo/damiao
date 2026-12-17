export interface GithubReplyActivity {
  readonly author: string | null
  readonly kind: string
  readonly at: string
  readonly state?: string
  readonly resolved?: boolean
  readonly isBot?: boolean
  readonly hasBody?: boolean
}

export function isGithubBot(login: string | null | undefined, actorType?: string): boolean {
  return actorType === 'Bot' || /\[bot\]$/i.test(login ?? '')
}

const byNewest = (a: GithubReplyActivity, b: GithubReplyActivity) => Date.parse(b.at) - Date.parse(a.at)
const isHuman = (reply: GithubReplyActivity) => !reply.isBot && !isGithubBot(reply.author)

export function latestGithubReview(replies: readonly GithubReplyActivity[], isSelf: (login: string) => boolean): string | undefined {
  return replies.filter((reply) => reply.kind === 'review' && reply.state !== 'PENDING' && reply.author && isHuman(reply) && isSelf(reply.author))
    .sort(byNewest)[0]?.state
}

/** A comment only puts the ball back in the author's court until their next reply. */
export function pendingGithubComment(replies: readonly GithubReplyActivity[], isSelf: (login: string) => boolean): GithubReplyActivity | undefined {
  const ordered = replies.filter((reply) => isHuman(reply) && Number.isFinite(Date.parse(reply.at))).sort(byNewest)
  const selfAt = Date.parse(ordered.find((reply) => reply.author && isSelf(reply.author) && reply.hasBody !== false)?.at ?? '')
  return ordered.find((reply) => reply.author && !isSelf(reply.author) && reply.resolved !== true
    && reply.hasBody !== false && (reply.kind !== 'review' || reply.state === 'COMMENTED')
    && (!Number.isFinite(selfAt) || Date.parse(reply.at) > selfAt))
}
