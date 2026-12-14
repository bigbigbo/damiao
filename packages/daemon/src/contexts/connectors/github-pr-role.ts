import type { SensorFact } from '@damiao/contracts'

export function githubPrRole(input: {
  number: number
  author?: string | null
  isSelf: (login: string) => boolean
  hasIdentity: boolean
  reviewers: readonly string[]
  reviewDecision?: string | null
  ci?: string
  isDraft?: boolean
  pendingCommentBy?: string | null
  selfReview?: string | null
}): Pick<SensorFact, 'state' | 'actorRole' | 'courtHint' | 'initialMisclassification' | 'changeSummary' | 'request'> {
  const { number, author, isSelf, reviewers, isDraft, reviewDecision, ci, pendingCommentBy } = input
  if (author && isSelf(author)) {
    if (isDraft) return {
      state: 'open', actorRole: 'author', courtHint: 'them', initialMisclassification: true, changeSummary: `你提交的 PR #${number} 仍是草稿`,
    }
    const action = reviewDecision === 'CHANGES_REQUESTED' ? '被要求修改'
      : ci === 'failing' ? 'CI 失败'
      : pendingCommentBy ? `有 ${pendingCommentBy} 的评论待处理`
      : reviewDecision === 'APPROVED' && ci === 'passing' ? '已获批且 CI 通过，可合并'
      : reviewDecision === 'APPROVED' && ci === 'none' ? '已获批，无需等待 CI，可合并' : null
    return {
      state: action ? 'progressed' : 'open', actorRole: 'author', courtHint: action ? 'you' : 'them',
      ...(!action && { initialMisclassification: true }),
      changeSummary: `你提交的 PR #${number} ${action ?? '正在等他人评审'}`,
    }
  }
  if (!isDraft && reviewers.some(isSelf)) return {
    state: 'open', actorRole: 'reviewer', courtHint: 'you', changeSummary: `${author ? `@${author} 提交的 ` : ''}PR #${number} 等待你评审`,
    request: { toSelf: true, what: '请评审 PR' },
  }
  return input.hasIdentity ? {
    state: 'progressed', actorRole: input.selfReview ? 'participant' : 'observer',
    courtHint: 'them', changeSummary: input.selfReview
      ? `你参与过 PR #${number} 的评审，当前未再次请求你`
      : `PR #${number} 当前未请求你评审`,
  } : { state: 'open' }
}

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
