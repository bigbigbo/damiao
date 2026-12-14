import { Schema } from 'effect'
import { isGithubBot, type GithubReplyActivity } from './github-pr-role.js'

export const GITHUB_PR_FIELDS = `
  number title url updatedAt isDraft reviewDecision headRefName baseRefName
  author { login }
  totalCommentsCount
  comments(last: 20) { totalCount nodes { id author { login __typename } body bodyText createdAt updatedAt url } }
  reviews(last: 20) { nodes { id author { login __typename } state body bodyText submittedAt url } }
  reviewThreads(last: 25) {
    pageInfo { hasPreviousPage }
    nodes { isResolved path comments(last: 10) { nodes { id author { login __typename } body bodyText createdAt url path } } }
  }
  reviewRequests(first: 100) {
    nodes { requestedReviewer {
      ... on User { login }
      ... on Bot { login }
      ... on Mannequin { login }
      ... on Team { combinedSlug }
      ... on EnterpriseTeam { slug }
    } }
  }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
`

const ReviewRequest = Schema.Struct({
  requestedReviewer: Schema.NullOr(Schema.Struct({
    login: Schema.optionalKey(Schema.String),
    combinedSlug: Schema.optionalKey(Schema.String),
    slug: Schema.optionalKey(Schema.String),
  })),
})

export const GithubActor = Schema.Struct({ login: Schema.String, __typename: Schema.optionalKey(Schema.String) })
const replyFields = {
  id: Schema.String,
  author: Schema.NullOr(GithubActor),
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
  bodyText: Schema.String,
  url: Schema.String,
}
export const GithubComment = Schema.Struct({
  ...replyFields,
  createdAt: Schema.String,
  updatedAt: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
export const GithubReview = Schema.Struct({ ...replyFields, state: Schema.String, submittedAt: Schema.NullOr(Schema.String) })
export const githubNodes = <Type extends Schema.Constraint>(node: Type) => Schema.Array(Schema.NullOr(node))
const Thread = Schema.Struct({
  isResolved: Schema.Boolean,
  path: Schema.optionalKey(Schema.NullOr(Schema.String)),
  comments: Schema.Struct({ nodes: githubNodes(GithubComment) }),
})

export const GithubPullRequest = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  url: Schema.String,
  updatedAt: Schema.String,
  isDraft: Schema.Boolean,
  reviewDecision: Schema.NullOr(Schema.String),
  headRefName: Schema.optionalKey(Schema.NullOr(Schema.String)),
  baseRefName: Schema.optionalKey(Schema.NullOr(Schema.String)),
  author: Schema.optionalKey(Schema.NullOr(GithubActor)),
  totalCommentsCount: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  comments: Schema.optionalKey(Schema.Struct({ totalCount: Schema.Number, nodes: githubNodes(GithubComment) })),
  reviews: Schema.optionalKey(Schema.NullOr(Schema.Struct({ nodes: githubNodes(GithubReview) }))),
  reviewThreads: Schema.optionalKey(Schema.Struct({
    nodes: githubNodes(Thread),
    pageInfo: Schema.optionalKey(Schema.Struct({ hasPreviousPage: Schema.Boolean })),
  })),
  reviewRequests: Schema.NullOr(Schema.Struct({ nodes: githubNodes(ReviewRequest) })),
  commits: Schema.Struct({ nodes: githubNodes(Schema.Struct({
    commit: Schema.Struct({ statusCheckRollup: Schema.NullOr(Schema.Struct({ state: Schema.String })) }),
  })) }),
})

function ciStatus(rollup: { state: string } | null | undefined) {
  if (rollup === null) return 'none'
  switch (rollup?.state) {
    case 'SUCCESS': return 'passing'
    case 'FAILURE':
    case 'ERROR': return 'failing'
    default: return 'pending'
  }
}

export function githubPrActivity(pr: typeof GithubPullRequest.Type) {
  const reviewers = pr.reviewRequests?.nodes.flatMap((request) => {
    const reviewer = request?.requestedReviewer
    const name = reviewer?.login ?? reviewer?.combinedSlug ?? reviewer?.slug
    return name ? [name] : []
  }) ?? []
  const activity: GithubReplyActivity[] = []
  function collect(raw: typeof GithubComment.Type | typeof GithubReview.Type, kind: string, resolved?: boolean) {
    const at = 'submittedAt' in raw ? raw.submittedAt : raw.createdAt
    if (!at || !Number.isFinite(Date.parse(at))) return
    activity.push({
      at, kind, author: raw.author?.login ?? null, isBot: isGithubBot(raw.author?.login, raw.author?.__typename),
      resolved,
      hasBody: Boolean(raw.bodyText.trim()),
      ...('state' in raw ? { state: raw.state } : {}),
    })
  }
  for (const comment of pr.comments?.nodes ?? []) if (comment) collect(comment, 'comment')
  for (const review of pr.reviews?.nodes ?? []) if (review && review.state !== 'PENDING') collect(review, 'review')
  for (const thread of pr.reviewThreads?.nodes ?? []) {
    if (!thread) continue
    for (const comment of thread.comments.nodes) if (comment) collect(comment, 'review_comment', thread.isResolved)
  }
  return {
    reviewers: [...new Set(reviewers)].sort(),
    ci: ciStatus(pr.commits.nodes.at(-1)?.commit.statusCheckRollup),
    activity,
  }
}

const SINGLE_PULL_REQUEST = `query($owner: String!, $repo: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      state mergedAt mergedBy { login } mergeCommit { oid }
      ${GITHUB_PR_FIELDS}
    }
  }
}`

export function githubPullRequestArgs(repo: string, number: number): readonly string[] {
  const [owner, name] = repo.split('/')
  return ['api', 'graphql', '--hostname', 'github.com', '-f', `query=${SINGLE_PULL_REQUEST}`,
    '-f', `owner=${owner}`, '-f', `repo=${name}`, '-F', `number=${number}`]
}

const decodeOpen = Schema.decodeUnknownSync(GithubPullRequest)

export function parseGithubPullRequest(stdout: string) {
  const result = JSON.parse(stdout) as {
    errors?: unknown[]
    data?: { viewer?: { login?: string }; repository?: { pullRequest?: {
      state?: string; url?: string; mergedBy?: { login?: string } | null; mergedAt?: string | null; mergeCommit?: { oid?: string } | null
    } } }
  }
  const pr = result.data?.repository?.pullRequest
  if (result.errors?.length || !pr?.state) throw new Error('GitHub returned an incomplete PR')
  return { pr, viewerLogin: result.data?.viewer?.login, open: pr.state === 'OPEN' ? decodeOpen(pr) : null }
}
