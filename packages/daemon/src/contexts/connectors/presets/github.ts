import { createHash } from 'node:crypto'
import {
  ValidationError,
  type JsonValue,
  type SensorEvent,
  type SensorFragmentInput,
  type SensorPollResult,
} from '@damiao/contracts'
import { Effect } from 'effect'
import { safeHttpUrl } from '../../../platform/safe-http-url.js'
import type { CommandRunner } from '../../../platform/command-runner.js'
import {
  GITHUB_READ_TIMEOUT_MS,
  GITHUB_REPO_PATTERN,
  githubPrActivity,
  githubPullRequestArgs,
  parseGithubPullRequest,
  readGithubOpenPullRequests,
} from '../github-pr-read.js'
import {
  AmbientReadOnlyViolationError,
  type ConnectorChange,
  type ConnectorPollResult,
  type NewAmbientFragmentInput,
} from '../domain.js'
import { LEGACY_MIGRATED_SENSOR_IDS } from '../migration.js'
import { latestGithubReview, pendingGithubComment, type GithubReplyActivity } from '../github-pr-role.js'
import type { ConnectorPlugin, ConnectorTool } from '../registry.js'
import type { SensorPlugin } from '../sensor-runtime.js'
import type { ConnectorVerification } from '../verification.js'
import { asString, asStringList, findExecutable } from '../connector-utils.js'
import { sanitizeProofSegment } from './proof-segment.js'

const ALLOWED_GH_PR_READ_SUBCOMMANDS = new Set(['list', 'view', 'checks', 'diff', 'status'])
const FORBIDDEN_GH_API_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/**
 * Security Hard Boundary: strictly allowlists read-only `gh` CLI invocations.
 * Rejects any shell wrapper, mutating subcommand, or GraphQL mutation before execution.
 */
export function validateReadOnlyGhArgs(command: string, args: readonly string[]): void {
  const normalizedCommand = command.trim().split('/').pop() ?? ''
  if (normalizedCommand !== 'gh') {
    throw new AmbientReadOnlyViolationError({
      connector: 'github',
      command,
      args: [...args],
      message: `GitHub read-only guard only permits the "gh" binary (received "${command}").`,
    })
  }
  if (args.length === 0) {
    throw new AmbientReadOnlyViolationError({
      connector: 'github',
      command,
      args: [...args],
      message: 'GitHub read-only guard rejected empty argument list.',
    })
  }

  const [first, second] = args
  if (first === '--version') return
  if (first === 'auth' && second === 'status') return

  if (first === 'pr' && second && ALLOWED_GH_PR_READ_SUBCOMMANDS.has(second)) {
    for (const arg of args.slice(2)) {
      if (arg === '--web' || arg === '-w') {
        throw new AmbientReadOnlyViolationError({
          connector: 'github',
          command,
          args: [...args],
          message: 'GitHub read-only guard forbids interactive browser flags (--web).',
        })
      }
    }
    return
  }

  if (first === 'api' && second === 'graphql') {
    for (let i = 2; i < args.length; i += 1) {
      const arg = args[i] ?? ''
      const next = args[i + 1] ?? ''
      if (arg === '-X' || arg === '--method') {
        if (FORBIDDEN_GH_API_METHODS.has(next.trim().toUpperCase())) {
          throw new AmbientReadOnlyViolationError({
            connector: 'github',
            command,
            args: [...args],
            message: `GitHub read-only guard rejected HTTP method "${next}".`,
          })
        }
      }
      if (/^--method=/i.test(arg)) {
        const method = arg.slice('--method='.length).trim().toUpperCase()
        if (FORBIDDEN_GH_API_METHODS.has(method)) {
          throw new AmbientReadOnlyViolationError({
            connector: 'github',
            command,
            args: [...args],
            message: `GitHub read-only guard rejected HTTP method "${method}".`,
          })
        }
      }
      const queryValue =
        (arg === '-f' || arg === '-F' || arg === '--raw-field' || arg === '--field') && next.startsWith('query=')
          ? next.slice('query='.length)
          : arg.startsWith('query=')
            ? arg.slice('query='.length)
            : null
      if (queryValue !== null) {
        const stripped = queryValue.replace(/#[^\n]*/g, '').trim()
        if (/^(?:mutation|subscription)\b/i.test(stripped) || /\bmutation\s*(?:\{|\(|[A-Za-z_])/i.test(stripped)) {
          throw new AmbientReadOnlyViolationError({
            connector: 'github',
            command,
            args: [...args],
            message: 'GitHub read-only guard rejected GraphQL mutation/subscription query.',
          })
        }
      }
    }
    return
  }

  throw new AmbientReadOnlyViolationError({
    connector: 'github',
    command,
    args: [...args],
    message: `GitHub read-only guard rejected disallowed gh subcommand "${args.slice(0, 2).join(' ')}".`,
  })
}

export function createReadOnlyGhRunner(runner: CommandRunner['Service']): CommandRunner['Service'] {
  return {
    run(request) {
      try {
        validateReadOnlyGhArgs(request.command, request.args)
      } catch (error) {
        return Effect.fail(error as never)
      }
      return runner.run({
        ...request,
        env: { ...process.env, ...request.env, GH_PROMPT_DISABLED: '1' },
      })
    },
  }
}

export interface GithubPrSummaryItem {
  readonly number: number
  readonly title: string
  readonly url: string
  readonly updatedAt: string
  readonly isDraft: boolean
  readonly reviewDecision: string | null
  readonly ci: string
  readonly reviewers: readonly string[]
  readonly author?: string | null
  readonly viewerLogin?: string | null
  readonly latestReply?: GithubPrReply | null
  readonly replies?: readonly GithubPrReply[]
  readonly activity?: readonly GithubReplyActivity[]
  readonly headRefName?: string | null
  readonly baseRefName?: string | null
  readonly commentCount?: number
  readonly unresolvedThreadCount?: number
}

interface GithubPrReply {
  readonly id: string
  readonly author: string | null
  readonly kind: string
  readonly createdAt: string
  readonly isFromViewer: boolean
  readonly state?: string
  readonly isResolved?: boolean
  readonly isBot?: boolean
}

export interface GithubMergedPrSummaryItem {
  readonly number: number
  readonly title: string
  readonly url: string
  readonly updatedAt: string
  readonly mergedAt: string
  readonly body?: string
}

/** One remote branch head, as GitHub reports it. */
export interface GithubBranchHead {
  /** Full ref name, `refs/heads/<branch>`. */
  readonly ref: string
  readonly oid: string
  readonly committedAt?: string
}

export interface GithubReadOnlyNativeClient {
  readonly listOpenPullRequests: (repo: string, signal?: AbortSignal) => Promise<readonly GithubPrSummaryItem[]>
  /** The remote branch heads (read-only GraphQL), so a push from anywhere is seen even when no local ref moved. */
  readonly listBranchHeads?: (repo: string, signal?: AbortSignal) => Promise<readonly GithubBranchHead[]>
  /** Recently merged PRs; a merged revert PR is the only first-hand proof that a revert happened. */
  readonly listMergedPullRequests?: (repo: string, signal?: AbortSignal) => Promise<readonly GithubMergedPrSummaryItem[]>
  readonly getPullRequestDetails: (repo: string, prNumber: number) => Promise<Record<string, JsonValue>>
  readonly readPullRequestState?: (repo: string, number: number, signal: AbortSignal) => Promise<Record<string, JsonValue>>
  readonly readVerificationState?: (repo: string, number: number, signal: AbortSignal) => Promise<ReturnType<typeof parseGithubPullRequest>>
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

/** Merged listings and branch heads only feed the cold index; they run alongside the open-PR feed and get this long from the poll's start. */
const GITHUB_MERGED_LIST_BUDGET_MS = 5_000
const MERGED_BODY_EXCERPT = 500
const prLocator = (repo: string, number: number) => ({ kind: 'gh_pr', version: 1, args: { repo: repo.toLowerCase(), number } })

function prObservation(repo: string, number: number, state: string, updatedAt: string | null, material: JsonValue) {
  const date = Date.parse(updatedAt ?? '')
  const materialKey = createHash('sha256').update(JSON.stringify([state, material])).digest('hex')
  return {
    objectKey: `gh:pr:${repo.toLowerCase()}#${number}`,
    materialKey,
    revision: Number.isFinite(date) ? `${new Date(date).toISOString()}:${materialKey}` : materialKey,
    ...(Number.isFinite(date) ? { locator: prLocator(repo, number) } : {}),
  }
}

function openPrObservation(repo: string, pr: GithubPrSummaryItem) {
  return prObservation(repo, pr.number, 'OPEN', pr.updatedAt, [
    pr.title, pr.isDraft, pr.reviewDecision, pr.ci, pr.author?.toLowerCase() ?? null, pr.viewerLogin?.toLowerCase() ?? null,
    [...new Set(pr.reviewers.map((name) => name.toLowerCase()))].sort(),
    (pr.activity ?? []).map(({ kind, at, author, isBot, resolved, hasBody, state }) =>
      [kind, at, author?.toLowerCase() ?? null, isBot === true, resolved ?? null, hasBody === true, state ?? null]),
  ])
}

const githubVerification: ConnectorVerification = {
  locatorKinds: ['gh_pr'],
  canProveCompletion: true,
  parseLocator(locator) {
    const repo = asString(locator.args.repo)?.toLowerCase()
    const { number } = locator.args
    return locator.kind === 'gh_pr' && locator.version === 1 && repo && GITHUB_REPO_PATTERN.test(repo)
      && typeof number === 'number' && Number.isSafeInteger(number) && number > 0 && number <= 2_147_483_647
      ? prLocator(repo, number) : null
  },
  async verify(target, client, signal) {
    const locator = this.parseLocator(target.locator)
    if (!locator) return { status: 'unknown', reason: 'invalid locator' }
    const { repo, number } = locator.args as { repo: string; number: number }
    if (target.objectKey !== `gh:pr:${repo}#${number}`) return { status: 'unknown', reason: 'invalid object identity' }
    const native = client.native as Partial<GithubReadOnlyNativeClient> | undefined
    if (!native?.readVerificationState) return { status: 'unknown', reason: 'verification read unavailable' }
    signal.throwIfAborted()
    const { pr, open, viewerLogin } = await native.readVerificationState(repo, number, signal)
    signal.throwIfAborted()
    if (pr.number !== number || typeof pr.title !== 'string' || typeof pr.updatedAt !== 'string') return { status: 'unknown' }
    const title = sanitizeProofSegment(pr.title, 140)
    const subject = `${repo}#${number}${title ? `「${title}」` : ''}`
    if (open) {
      const { ci, reviewers, activity } = githubPrActivity(open)
      const current = openPrObservation(repo, { ...open, ci, reviewers, activity, author: open.author?.login, viewerLogin })
      if (!current.locator) return { status: 'unknown' }
      const status = target.purpose === 'reopen' || current.materialKey === target.materialKey && current.revision === target.revision
        ? 'confirmed' : 'changed'
      const requested = reviewers.slice(0, 5).map((name) => sanitizeProofSegment(name, 40)).filter(Boolean)
      const review = sanitizeProofSegment(open.reviewDecision ?? '', 32) || '待评审'
      const proof = [
        `${subject}仍开放${open.isDraft ? '（草稿）' : ''}，CI: ${ci}，评审: ${review}。`,
        ...(requested.length ? [`${repo}#${number} 待评审人：${requested.join('、')}。`] : []),
      ].join('\n')
      return { status, revision: current.revision, proof }
    }
    if (pr.state !== 'MERGED' && pr.state !== 'CLOSED') return { status: 'unknown' }
    const current = prObservation(repo, number, pr.state, pr.updatedAt, pr.title)
    if (!current.locator) return { status: 'unknown' }
    return { status: pr.state === 'MERGED' ? 'resolved' : 'withdrawn', revision: current.revision,
      proof: `${subject}${pr.state === 'MERGED' ? '已合并' : '已关闭（未合并）'}。` }
  },
}

/** Whole lines of the body up to the excerpt size, so a cut never leaves a shortened PR number behind. */
function bodyExcerpt(body: string): string {
  let excerpt = ''
  for (const line of body.trim().split('\n')) {
    if (excerpt.length + line.length + 1 > MERGED_BODY_EXCERPT) break
    excerpt += excerpt ? `\n${line}` : line
  }
  return excerpt
}

/** Lists something for every repo at once; whatever has not answered when the budget runs out is skipped this poll. */
async function listWithin<Key, Item>(
  list: ((key: Key, signal: AbortSignal) => Promise<readonly Item[]>) | undefined,
  repositories: readonly Key[],
  budgetMs: number,
  signal: AbortSignal,
): Promise<Array<{ repo: Key; items: readonly Item[] }>> {
  if (!list || repositories.length === 0 || signal.aborted) return []
  const answered = new Map<Key, readonly Item[]>()
  const stop = new AbortController()
  const expire = () => stop.abort()
  const expired = new Promise<void>((resolve) => stop.signal.addEventListener('abort', () => resolve(), { once: true }))
  const timer = setTimeout(expire, budgetMs)
  signal.addEventListener('abort', expire, { once: true })
  const all = Promise.all(repositories.map((repo) => list(repo, stop.signal).then((items) => { answered.set(repo, items) }, () => {})))
  try {
    await Promise.race([all, expired])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', expire)
    stop.abort()
  }
  return repositories.flatMap((repo) => (answered.has(repo) ? [{ repo, items: answered.get(repo)! }] : []))
}

/** Read-only: the newest remote branches and their head commits. Never a mutation, so `validateReadOnlyGhArgs` passes it. */
export const GITHUB_BRANCH_HEADS_QUERY = 'query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { '
  + 'refs(refPrefix: "refs/heads/", first: 50, orderBy: { field: TAG_COMMIT_DATE, direction: DESC }) { '
  + 'nodes { name target { oid ... on Commit { committedDate } } } } } }'

/** Parses the branch-heads GraphQL answer; anything malformed is dropped rather than guessed. */
export function parseBranchHeads(stdout: string): GithubBranchHead[] {
  const nodes = (JSON.parse(stdout) as { data?: { repository?: { refs?: { nodes?: unknown } } } })?.data?.repository?.refs?.nodes
  if (!Array.isArray(nodes)) throw new Error('Unexpected response from gh api graphql (refs)')
  return nodes.flatMap((raw): GithubBranchHead[] => {
    const node = asRecord(raw)
    const target = asRecord(node?.target)
    if (typeof node?.name !== 'string' || !node.name || typeof target?.oid !== 'string' || !/^[0-9a-f]{40,64}$/.test(target.oid)) return []
    return [{ ref: `refs/heads/${node.name}`, oid: target.oid, ...(typeof target.committedDate === 'string' ? { committedAt: target.committedDate } : {}) }]
  })
}

export function processGithubPrsPoll(options: {
  readonly prsByRepo: ReadonlyArray<{ readonly repo: string; readonly prs: readonly GithubPrSummaryItem[] }>
  readonly mergedPrsByRepo?: ReadonlyArray<{ readonly repo: string; readonly prs: readonly GithubMergedPrSummaryItem[] }>
  readonly terminalPrs?: readonly { repo: string; number: number; details: Record<string, JsonValue> }[]
  readonly reviewerLogin?: string | null
  /** Remote branch heads per repo; a repo missing here (not polled or not answered) keeps its last known heads. */
  readonly headsByRepo?: ReadonlyArray<{ readonly repo: string; readonly heads: readonly GithubBranchHead[] }>
  readonly previousCursor: Readonly<Record<string, JsonValue>>
  readonly initialized: boolean
  /** When the poll ran: the timestamp of a push whose commit date GitHub did not report. */
  readonly now?: Date
}): ConnectorPollResult {
  const { prsByRepo, mergedPrsByRepo = [], terminalPrs = [], headsByRepo = [], previousCursor, initialized, now = new Date() } = options
  const prevPrsObj =
    typeof previousCursor.pullRequests === 'object'
    && previousCursor.pullRequests !== null
    && !Array.isArray(previousCursor.pullRequests)
      ? (previousCursor.pullRequests as Readonly<Record<string, JsonValue>>)
      : null
  const nextPrs: Record<string, JsonValue> = { ...(prevPrsObj ?? {}) }
  const changes: ConnectorChange[] = []
  const fragments: NewAmbientFragmentInput[] = []

  for (const { repo, prs } of prsByRepo) {
    for (const pr of prs) {
      const login = (asString(options.reviewerLogin) ?? asString(pr.viewerLogin))?.toLowerCase()
      const isSelf = (name: string) => name.toLowerCase() === login
      const replies = pr.replies ?? (pr.latestReply ? [pr.latestReply] : [])
      const activity = pr.activity ?? replies.map((reply) => ({
        ...reply, at: reply.createdAt, resolved: reply.isResolved,
      }))
      const pending = login && pr.author && isSelf(pr.author) ? pendingGithubComment(activity, isSelf) : undefined
      const selfReview = latestGithubReview(activity, isSelf)
      const current = openPrObservation(repo, pr)
      const metadata: Record<string, JsonValue> = {
        number: pr.number,
        title: pr.title,
        url: safeHttpUrl(pr.url),
        author: pr.author ?? null,
        viewerLogin: pr.viewerLogin ?? null,
        latestReplyAuthor: pr.latestReply?.author ?? null,
        latestReplyIsFromViewer: pr.latestReply?.isFromViewer ?? false,
        pendingCommentBy: pending?.author ?? null,
        selfReview: selfReview ?? null,
        updatedAt: pr.updatedAt,
        isDraft: pr.isDraft,
        state: 'OPEN',
        merged: false,
        reviewDecision: pr.reviewDecision,
        ci: pr.ci,
        reviewers: [...pr.reviewers],
        observation: current,
      }
      const prKey = `${repo}#${pr.number}`
      const prevRec = asRecord(prevPrsObj?.[prKey])
      const prevSig = prevRec ? String(prevRec.sig ?? '') : null
      // Reviewers are part of the signature, so a reviewer-only change refreshes the cold index (Day-1 reads review
      // requests from it); the proactive change below still only speaks of CI and review state.
      const status = `${pr.title}|${pr.ci}|${pr.reviewDecision ?? ''}|${pr.isDraft ? 'draft' : 'ready'}`
      const currSig = [status, [...pr.reviewers].map((login) => login.toLowerCase()).sort().join(','),
        pr.author ?? '', login ?? '', pending?.at ?? '', pending?.author ?? '', selfReview ?? '', metadata.url ?? ''].join('\u001f')
      const prevStatus = prevSig === null ? null : prevSig.split('\u001f')[0]

      nextPrs[prKey] = {
        sig: currSig,
        title: pr.title,
        ci: pr.ci,
        reviewDecision: pr.reviewDecision,
        updatedAt: pr.updatedAt,
        url: pr.url,
        revision: current.revision,
      }

      if (prevSig === currSig && prevRec?.revision === current.revision) continue

      fragments.push({
        source: 'github',
        threadId: `github:${prKey}`,
        threadTitle: `${repo} #${pr.number}`,
        sender: 'GitHub',
        timestamp: pr.updatedAt,
        // The reviewers are in the text too, so the cold index never drops a reviewer-only revision as a duplicate.
        content: [
          pr.title, `CI: ${pr.ci} · Review: ${pr.reviewDecision ?? 'pending'} · ${pr.url}`,
          pr.author && `Author: ${pr.author}`, login && `Viewer: ${login}`,
          pr.reviewers.length > 0 && `Reviewers: ${[...pr.reviewers].sort().join(', ')}`,
          pending && `Pending comment: ${pending.author} (${pending.at})`,
          selfReview && `Your review: ${selfReview}`,
        ].filter(Boolean).join('\n'),
        workspaceHint: repo,
        metadata,
      })

      // A reviewer-only change refreshes the fragment above but is no change worth telling.
      if (!initialized || (prevRec && prevStatus === status)) continue

      const prevCi = prevRec && typeof prevRec.ci === 'string' ? prevRec.ci : null
      const prevReview = prevRec && typeof prevRec.reviewDecision === 'string' ? prevRec.reviewDecision : null
      let observation: string
      if (!prevRec) {
        observation = `新开放 PR ${prKey}「${pr.title}」· CI: ${pr.ci} · ${pr.url}`
      } else {
        const diffs: string[] = []
        if (prevCi && prevCi !== pr.ci) diffs.push(`CI 从 ${prevCi} 变为 ${pr.ci}`)
        if (prevReview !== (pr.reviewDecision ?? null)) {
          diffs.push(`评审状态变为 ${pr.reviewDecision ?? '待评审'}`)
        }
        if (diffs.length === 0) diffs.push(`状态更新（CI: ${pr.ci}）`)
        observation = `${prKey}「${pr.title}」${diffs.join('，')} · ${pr.url}`
      }

      changes.push({
        objectId: `github:pr:${prKey}`,
        observation,
        observedAt: pr.updatedAt,
        sender: 'GitHub',
        title: `${repo} #${pr.number}`,
        workspaceHint: repo,
        metadata,
      })
    }
  }

  // Merged PRs only feed the cold index (each once, at its merge time); they are not proactive changes.
  const prevMerged = asRecord(previousCursor.mergedPullRequests) ?? {}
  const polledRepos = new Set(mergedPrsByRepo.map(({ repo }) => repo))
  const nextMerged: Record<string, JsonValue> = Object.fromEntries(Object.entries(prevMerged)
    .filter(([key]) => !polledRepos.has(key.slice(0, key.lastIndexOf('#')))) as [string, JsonValue][])
  for (const { repo, prs } of mergedPrsByRepo) {
    for (const pr of prs) {
      const prKey = `${repo}#${pr.number}`
      delete nextPrs[prKey]
      nextMerged[prKey] = pr.mergedAt
      if (prevMerged[prKey] === pr.mergedAt) continue
      const current = prObservation(repo, pr.number, 'MERGED', pr.updatedAt, pr.title)
      fragments.push({
        source: 'github',
        threadId: `github:${prKey}`,
        threadTitle: `${repo} #${pr.number}`,
        sender: 'GitHub',
        timestamp: pr.mergedAt,
        content: [pr.title, pr.body && bodyExcerpt(pr.body), `已合入 · ${pr.url}`].filter(Boolean).join('\n'),
        workspaceHint: repo,
        metadata: {
          number: pr.number, title: pr.title, url: pr.url, updatedAt: pr.updatedAt, mergedAt: pr.mergedAt,
          isDraft: false, state: 'MERGED', merged: true, observation: current,
        },
      })
    }
  }

  for (const { repo, number, details } of terminalPrs) {
    const state = details.state
    if (state !== 'CLOSED' && state !== 'MERGED') continue
    const key = `${repo}#${number}`
    const previous = asRecord(nextPrs[key])
    if (!previous) continue
    delete nextPrs[key]
    const title = asString(details.title) ?? asString(previous.title) ?? `PR #${number}`
    const url = safeHttpUrl(details.url) ?? safeHttpUrl(previous.url)
    const updatedAt = asString(details.updatedAt)
    const current = prObservation(repo, number, state, updatedAt, title)
    fragments.push({
      source: 'github', threadId: `github:${key}`, threadTitle: `${repo} #${number}`, sender: 'GitHub',
      timestamp: updatedAt && Number.isFinite(Date.parse(updatedAt)) ? updatedAt : now.toISOString(),
      content: `${title}\n${state === 'CLOSED' ? '已关闭（未合并）' : '已合入'}${url ? ` · ${url}` : ''}`, workspaceHint: repo,
      metadata: { number, title, url, state, merged: state === 'MERGED', observation: current },
    })
  }

  // Remote branch heads: the first look at a repo only records them; afterwards a head that moved (or a new branch) is
  // a push, wherever it came from. Pushes only feed the cold index, where the attention engine reads them as shifts.
  const prevHeads = asRecord(previousCursor.branchHeads) ?? {}
  const nextHeads: Record<string, JsonValue> = { ...prevHeads } as Record<string, JsonValue>
  for (const { repo, heads } of headsByRepo) {
    const known = asRecord(prevHeads[repo])
    nextHeads[repo] = Object.fromEntries(heads.map(({ ref, oid }) => [ref, oid]))
    if (!known) continue
    for (const head of heads) {
      if (known[head.ref] === head.oid) continue
      const branch = head.ref.replace(/^refs\/heads\//, '')
      fragments.push({
        source: 'github',
        threadId: `github:push:${repo}@${head.ref}`,
        threadTitle: `${repo} ${branch}`,
        sender: 'GitHub',
        // When the poll saw the move, not the commit date: a head that comes back (A, B, then a force-push to A again)
        // is a new transition, and the commit date alone would make it a duplicate of the first sighting of A.
        timestamp: now.toISOString(),
        content: `推送到 ${repo} ${branch}（${head.oid.slice(0, 7)}）`,
        workspaceHint: repo,
        metadata: { event: 'push', repo, ref: head.ref, headOid: head.oid, ...(head.committedAt ? { committedAt: head.committedAt } : {}),
          observation: { objectKey: `gh:ref:${repo.toLowerCase()}:${createHash('sha256').update(head.ref).digest('hex')}`,
            materialKey: head.oid, revision: `${now.toISOString()}:${head.oid}` } },
      })
    }
  }

  return {
    changes: initialized ? changes : [],
    fragments,
    baselineEstablished: !initialized,
    nextCursor: { pullRequests: nextPrs, mergedPullRequests: nextMerged, branchHeads: nextHeads },
  }
}

export interface GithubBuiltinOptions {
  readonly runner: CommandRunner['Service']
  readonly getConfiguredRepositories?: () => Promise<readonly string[]>
  readonly findGhExecutable?: () => string | null
}

export function createGithubBuiltinConnectorPlugin(options: GithubBuiltinOptions): ConnectorPlugin {
  const guardedRunner = createReadOnlyGhRunner(options.runner)

  /** Aborting the signal interrupts the run, which kills the in-flight gh process. */
  const runRead = <A, E>(effect: Effect.Effect<A, E>, signal?: AbortSignal) => {
    signal?.throwIfAborted()
    return Effect.runPromise(effect, signal ? { signal } : undefined)
  }

  const listOpenPullRequests = async (repo: string, signal?: AbortSignal): Promise<readonly GithubPrSummaryItem[]> => {
    const cleanRepo = repo.trim().toLowerCase()
    if (!GITHUB_REPO_PATTERN.test(cleanRepo)) {
      throw new ValidationError({ message: `Invalid GitHub repository "${repo}". Expected owner/repo.` })
    }
    const { prs, viewerLogin } = await runRead(readGithubOpenPullRequests(guardedRunner, cleanRepo), signal)
    return prs.map((pr) => ({ ...pr, ...githubPrActivity(pr), author: pr.author?.login ?? null, viewerLogin }))
  }

  const listMergedPullRequests = async (repo: string, signal?: AbortSignal): Promise<readonly GithubMergedPrSummaryItem[]> => {
    const cleanRepo = repo.trim().toLowerCase()
    if (!GITHUB_REPO_PATTERN.test(cleanRepo)) {
      throw new ValidationError({ message: `Invalid GitHub repository "${repo}". Expected owner/repo.` })
    }
    const { stdout } = await runRead(guardedRunner.run({
      command: 'gh',
      args: ['pr', 'list', '--repo', cleanRepo, '--state', 'merged', '--limit', '20', '--json', 'number,title,url,updatedAt,mergedAt,isDraft,state,body'],
      timeoutMs: GITHUB_MERGED_LIST_BUDGET_MS,
    }), signal)
    const parsed = JSON.parse(stdout) as unknown
    if (!Array.isArray(parsed)) throw new Error(`Unexpected response from gh pr list --state merged for ${cleanRepo}`)
    return parsed.flatMap((raw): GithubMergedPrSummaryItem[] => {
      const pr = asRecord(raw)
      if (!pr || typeof pr.number !== 'number' || typeof pr.title !== 'string' || typeof pr.url !== 'string'
        || typeof pr.mergedAt !== 'string' || pr.state !== 'MERGED' || pr.isDraft === true) return []
      return [{
        number: pr.number, title: pr.title, url: pr.url, updatedAt: typeof pr.updatedAt === 'string' ? pr.updatedAt : pr.mergedAt, mergedAt: pr.mergedAt,
        ...(typeof pr.body === 'string' ? { body: pr.body } : {}),
      }]
    })
  }

  const listBranchHeads = async (repo: string, signal?: AbortSignal): Promise<readonly GithubBranchHead[]> => {
    const cleanRepo = repo.trim().toLowerCase()
    if (!GITHUB_REPO_PATTERN.test(cleanRepo)) {
      throw new ValidationError({ message: `Invalid GitHub repository "${repo}". Expected owner/repo.` })
    }
    const [owner, name] = cleanRepo.split('/') as [string, string]
    const { stdout } = await runRead(guardedRunner.run({
      command: 'gh',
      // Same host as the open-PR read, so the heads and the PRs always come from one place.
      args: ['api', 'graphql', '--hostname', 'github.com', '-f', `query=${GITHUB_BRANCH_HEADS_QUERY}`, '-F', `owner=${owner}`, '-F', `name=${name}`],
      timeoutMs: GITHUB_MERGED_LIST_BUDGET_MS,
    }), signal)
    return parseBranchHeads(stdout)
  }

  const getPullRequestDetails = async (repo: string, prNumber: number, signal?: AbortSignal): Promise<Record<string, JsonValue>> => {
    const cleanRepo = repo.trim().toLowerCase()
    if (!GITHUB_REPO_PATTERN.test(cleanRepo)) {
      throw new ValidationError({ message: `Invalid GitHub repository "${repo}". Expected owner/repo.` })
    }
    if (!Number.isInteger(prNumber) || prNumber < 1) {
      throw new ValidationError({ message: 'PR number must be a positive integer.' })
    }
    const { stdout } = await runRead(
      guardedRunner.run({
        command: 'gh',
        args: [
          'pr',
          'view',
          String(prNumber),
          '--repo',
          cleanRepo,
          '--json',
          'number,title,state,isDraft,url,author,body,headRefName,baseRefName,reviewDecision,reviews,comments,statusCheckRollup,updatedAt',
        ],
        timeoutMs: GITHUB_READ_TIMEOUT_MS,
      }), signal,
    )
    const parsed = JSON.parse(stdout) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Unexpected response from gh pr view for ${cleanRepo}#${prNumber}`)
    }
    return parsed as Record<string, JsonValue>
  }

  const readPullRequestState: NonNullable<GithubReadOnlyNativeClient['readPullRequestState']> = async (repo, number, signal) => {
    if (!GITHUB_REPO_PATTERN.test(repo) || !Number.isSafeInteger(number) || number < 1) throw new Error('Invalid PR reference')
    const { stdout } = await runRead(guardedRunner.run({
      command: 'gh', args: ['pr', 'view', String(number), '--repo', repo, '--json', 'state,url,title,updatedAt'],
      timeoutMs: GITHUB_MERGED_LIST_BUDGET_MS,
    }), signal)
    return JSON.parse(stdout) as Record<string, JsonValue>
  }

  const readVerificationState: NonNullable<GithubReadOnlyNativeClient['readVerificationState']> = async (repo, number, signal) => {
    if (!GITHUB_REPO_PATTERN.test(repo) || !Number.isSafeInteger(number) || number < 1 || number > 2_147_483_647) {
      throw new Error('Invalid PR reference')
    }
    const { stdout } = await runRead(guardedRunner.run({
      command: 'gh', args: githubPullRequestArgs(repo, number), timeoutMs: GITHUB_MERGED_LIST_BUDGET_MS,
    }), signal)
    return parseGithubPullRequest(stdout)
  }

  return {
    id: 'github',
    kind: 'local-plugin',
    name: 'GitHub',
    description: '复用本机 gh CLI 登录态，只读查询关注仓库的开放 PR 与评审详情。',
    builtIn: true,
    configSchema: [
      {
        key: 'hostname',
        label: 'GitHub 主机名',
        type: 'string',
        defaultValue: 'github.com',
        placeholder: 'github.com',
        description: '默认使用 github.com，对应本机 gh auth status 登录态。',
      },
    ],
    readOnlyNativeMethods: ['listOpenPullRequests', 'listMergedPullRequests', 'listBranchHeads', 'getPullRequestDetails', 'readPullRequestState', 'readVerificationState'],
    verification: githubVerification,

    async probe(ctx) {
      const ghPath = (options.findGhExecutable ?? (() => findExecutable('gh')))()
      if (!ghPath) {
        return {
          status: 'unconfigured',
          detail: '未检测到 gh CLI 可执行文件，请先安装 GitHub CLI (https://cli.github.com/)。',
        }
      }
      const hostname = asString(ctx.config.hostname) ?? 'github.com'
      try {
        await Effect.runPromise(
          guardedRunner.run({
            command: 'gh',
            args: ['auth', 'status', '--hostname', hostname, '--active'],
            timeoutMs: 5_000,
          }),
        )
        return {
          status: 'ready',
          detail: `GitHub (${hostname}) 登录正常；仓库权限以同步结果为准。`,
        }
      } catch (error) {
        const exitCode = (error as { exitCode?: unknown } | null)?.exitCode
        if (exitCode === 1 || exitCode === 4) {
          return {
            status: 'unconfigured',
            detail: '请先在终端运行 gh auth login 完成 GitHub 授权。',
          }
        }
        return {
          status: 'error',
          detail: '无法检测 GitHub CLI 登录状态。',
        }
      }
    },

    createReadOnlyClient(): Readonly<Record<string, unknown>> {
      const client: GithubReadOnlyNativeClient = {
        listOpenPullRequests,
        listMergedPullRequests,
        listBranchHeads,
        getPullRequestDetails,
        readPullRequestState,
        readVerificationState,
      }
      return client as unknown as Readonly<Record<string, unknown>>
    },

    getTools(ctx): readonly ConnectorTool[] {
      if (!ctx.enabled) return []
      return [
        {
          name: 'connector_github_list_prs',
          description:
            'List open pull requests (title, CI status, review decision, reviewers, URL) for one or more GitHub repositories using the local read-only gh CLI. Defaults to the configured GitHub sensor repositories when omitted.',
          readOnly: true,
          inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              repo: {
                type: 'string',
                description: 'Single repository in owner/repo format (optional if repos or configured repositories exist).',
              },
              repos: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional list of repositories in owner/repo format.',
              },
            },
          },
          async execute(args, signal) {
            const explicitRepo = asString(args.repo)
            const explicitRepos = asStringList(args.repos)
            const configured = options.getConfiguredRepositories
              ? await options.getConfiguredRepositories()
              : []
            const targetRepos = explicitRepo
              ? [explicitRepo]
              : explicitRepos.length > 0
                ? explicitRepos
                : [...configured]
            if (targetRepos.length === 0) {
              throw new ValidationError({
                message: 'No GitHub repository specified and no repositories are configured in github-prs sensor.',
              })
            }
            const normalizedRepos = [...new Set(targetRepos.map((r) => r.trim().toLowerCase()))]
            const results = await Promise.all(
              normalizedRepos.map(async (repo) => {
                const prs = await listOpenPullRequests(repo, signal)
                return {
                  repo,
                  prs: prs.map((pr) => ({
                    repo,
                    number: pr.number,
                    title: pr.title,
                    url: pr.url,
                    updatedAt: pr.updatedAt,
                    isDraft: pr.isDraft,
                    reviewDecision: pr.reviewDecision,
                    ci: pr.ci,
                    reviewers: [...pr.reviewers],
                    author: pr.author ?? null,
                  })),
                }
              }),
            )
            return {
              repositories: normalizedRepos,
              pullRequests: results.flatMap((entry) => entry.prs),
            }
          },
        },
        {
          name: 'connector_github_pr_details',
          description:
            'Read full details (description, reviews, comments, CI checks, branch names) of a specific GitHub pull request using the local read-only gh CLI.',
          readOnly: true,
          inputSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['repo', 'number'],
            properties: {
              repo: { type: 'string', description: 'Repository in owner/repo format.' },
              number: { type: 'integer', minimum: 1, description: 'Pull request number.' },
            },
          },
          async execute(args, signal) {
            const repo = asString(args.repo)
            const prNumber = typeof args.number === 'number' ? args.number : Number(args.number)
            if (!repo) {
              throw new ValidationError({ message: 'repo (owner/repo) is required.' })
            }
            return await getPullRequestDetails(repo, prNumber, signal)
          },
        },
      ]
    },
  }
}

export function createGithubPrsSensorPlugin(options: { readonly mergedListBudgetMs?: number } = {}): SensorPlugin {
  return {
    id: LEGACY_MIGRATED_SENSOR_IDS.github,
    name: 'GitHub PR 动态感知',
    description: '定时只读拉取关注仓库中的开放 PR、CI 与评审状态增量变化。',
    mode: 'pull',
    connectorId: 'github',
    defaultIntervalSec: 120,
    builtIn: true,
    configSchema: [
      {
        key: 'repositories',
        label: '关注仓库白名单',
        type: 'string_list',
        placeholder: 'owner/repo',
        defaultValue: [],
        description: '仅拉取白名单仓库的开放 PR。',
      },
      { key: 'reviewerLogin', label: '我的 GitHub 用户名（可选）', type: 'string', defaultValue: '' },
    ],

    async poll(ctx): Promise<SensorPollResult> {
      const repositories = [...new Set(asStringList(ctx.config.repositories).map((r) => r.toLowerCase()))]
      if (repositories.length === 0) {
        throw new Error('请先配置关注仓库白名单。')
      }
      const native = ctx.connector?.native as Partial<GithubReadOnlyNativeClient> | undefined
      if (!native?.listOpenPullRequests) {
        throw new Error('GitHub read-only connector client is unavailable.')
      }

      const stopMerged = new AbortController()
      const onAbort = () => stopMerged.abort()
      ctx.signal.addEventListener('abort', onAbort, { once: true })
      if (ctx.signal.aborted) stopMerged.abort()
      const prsByRepo: Array<{ repo: string; prs: readonly GithubPrSummaryItem[] }> = []
      let mergedPrsByRepo: Array<{ repo: string; prs: readonly GithubMergedPrSummaryItem[] }>
      let headsByRepo: Array<{ repo: string; heads: readonly GithubBranchHead[] }>
      try {
        const budget = options.mergedListBudgetMs ?? GITHUB_MERGED_LIST_BUDGET_MS
        const merged = listWithin(native.listMergedPullRequests, repositories, budget, stopMerged.signal)
        const heads = listWithin(native.listBranchHeads, repositories, budget, stopMerged.signal)
        for (const repo of repositories) {
          const prs = await native.listOpenPullRequests(repo, ctx.signal)
          prsByRepo.push({ repo, prs })
        }
        mergedPrsByRepo = (await merged).map(({ repo, items }) => ({ repo, prs: items }))
        headsByRepo = (await heads).map(({ repo, items }) => ({ repo, heads: items }))
      } finally {
        stopMerged.abort()
        ctx.signal.removeEventListener('abort', onAbort)
      }

      const open = new Set(prsByRepo.flatMap(({ repo, prs }) => prs.map(({ number }) => `${repo}#${number}`)))
      const merged = new Set(mergedPrsByRepo.flatMap(({ repo, prs }) => prs.map(({ number }) => `${repo}#${number}`)))
      const knownRepos = new Set(prsByRepo.map(({ repo }) => repo))
      const missing = Object.keys(asRecord(ctx.cursor.pullRequests) ?? {}).flatMap((key) => {
        const [repo, raw] = key.split('#')
        const number = Number(raw)
        return repo && knownRepos.has(repo) && GITHUB_REPO_PATTERN.test(repo) && /^\d+$/.test(raw ?? '') && Number.isSafeInteger(number)
          && number > 0 && !open.has(key) && !merged.has(key) ? [{ repo, number }] : []
      }).slice(0, 10)
      const readState = native.readPullRequestState
      const terminalPrs = ctx.baselineEstablished && readState
        ? (await listWithin(async (item, signal) =>
          [{ ...item, details: await readState(item.repo, item.number, signal) }],
        missing, GITHUB_MERGED_LIST_BUDGET_MS, ctx.signal)).flatMap(({ items }) => items)
        : []

      const polled = processGithubPrsPoll({
        prsByRepo,
        mergedPrsByRepo,
        headsByRepo,
        terminalPrs,
        reviewerLogin: asString(ctx.config.reviewerLogin),
        previousCursor: ctx.cursor,
        initialized: ctx.baselineEstablished,
        now: ctx.now,
      })

      const events: SensorEvent[] = polled.changes.map((c) => ({
        objectId: c.objectId,
        observation: c.observation,
        observedAt: c.observedAt,
        source: 'github',
        ...(c.sender ? { sender: c.sender } : {}),
        ...(c.title !== undefined ? { title: c.title } : {}),
        ...(c.workspaceHint !== undefined ? { workspaceHint: c.workspaceHint } : {}),
        ...(c.metadata !== undefined ? { metadata: c.metadata } : {}),
      }))

      const fragments: SensorFragmentInput[] = (polled.fragments ?? []).map((f) => ({
        source: f.source,
        threadId: f.threadId,
        threadTitle: f.threadTitle ?? null,
        sender: f.sender,
        timestamp: f.timestamp,
        content: f.content,
        workspaceHint: f.workspaceHint ?? null,
        metadata: f.metadata ?? {},
      }))

      return {
        nextCursor: polled.nextCursor,
        events,
        fragments,
        baselineEstablished: true,
      }
    },
  }
}
