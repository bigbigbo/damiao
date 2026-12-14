import { readFile } from 'node:fs/promises'
import { Effect, Layer, Schema } from 'effect'
import { CommandRunner } from '../../platform/command-runner.js'
import { DaemonConfig } from '../../platform/config.js'
import { PluginHost } from '../../platform/plugin-host.js'
import { connectorsConfigPath } from '../connectors/config.js'
import { GITHUB_PR_FIELDS, GithubActor, GithubComment, githubNodes, githubPrActivity, GithubPullRequest, GithubReview } from '../connectors/github-pr-read.js'
import { isGithubBot } from '../connectors/github-pr-role.js'
import { LEGACY_MIGRATED_SENSOR_IDS } from '../connectors/migration.js'
import { readSensorConfigFile } from '../connectors/sensor-runtime.js'

export const GITHUB_REPO_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,38})\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/i
export const GITHUB_READ_TIMEOUT_MS = 12_000

const OPEN_PULL_REQUESTS = `
query($owner: String!, $repo: String!, $endCursor: String) {
  viewer { login }
  repository(owner: $owner, name: $repo) {
    pullRequests(first: 20, after: $endCursor, states: OPEN, orderBy: {field: UPDATED_AT, direction: DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes { ${GITHUB_PR_FIELDS} }
    }
  }
}`

const decodePages = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Struct({
  data: Schema.Struct({
    viewer: Schema.optionalKey(Schema.NullOr(GithubActor)),
    repository: Schema.Struct({ pullRequests: Schema.Struct({ nodes: githubNodes(GithubPullRequest) }) }),
  }),
  errors: Schema.optionalKey(Schema.Array(Schema.Unknown)),
}))))
const repositoriesSchema = Schema.Array(Schema.String)
const decodeRequest = Schema.decodeUnknownSync(Schema.NullOr(Schema.Struct({
  repo: Schema.optionalKey(Schema.String),
  repos: Schema.optionalKey(repositoriesSchema),
  configOnly: Schema.optionalKey(Schema.Boolean),
})))
const decodeConfiguredRepos = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  github: Schema.optionalKey(Schema.Struct({ repositories: Schema.optionalKey(repositoriesSchema) })),
})))

function readRepository(runner: CommandRunner['Service'], repo: string) {
  return Effect.gen(function* () {
    if (!GITHUB_REPO_PATTERN.test(repo)) throw new Error('Expected a GitHub repository in owner/repo format')
    const [owner, name] = repo.split('/')
    const { stdout } = yield* runner.run({
      command: 'gh',
      args: [
        'api', 'graphql', '--hostname', 'github.com', '--paginate', '--slurp',
        '-f', `query=${OPEN_PULL_REQUESTS}`, '-f', `owner=${owner}`, '-f', `repo=${name}`,
      ],
      timeoutMs: GITHUB_READ_TIMEOUT_MS,
      env: { ...process.env, GH_PROMPT_DISABLED: '1' },
    })

    const pages = decodePages(stdout)
    const viewerLogin = pages[0]?.data.viewer?.login ?? null
    const prs = new Map<number, ReturnType<typeof pullRequestSummary>>()
    for (const page of pages) {
      if (page.errors?.length) throw new Error('GitHub returned an incomplete PR page')
      for (const pr of page.data.repository.pullRequests.nodes) {
        if (!pr || prs.has(pr.number)) continue
        prs.set(pr.number, pullRequestSummary(pr, viewerLogin))
      }
    }
    return { viewerLogin, prs: [...prs.values()] }
  })
}

export function readGithubPullRequests(runner: CommandRunner['Service'], repo: string) {
  return readRepository(runner, repo).pipe(Effect.map(({ prs }) => prs))
}

type Reply = {
  id: string
  author: string | null
  kind: 'comment' | 'review' | 'review_comment'
  state?: string
  body: string
  bodyTruncated?: boolean
  createdAt: string
  url: string
  isFromViewer: boolean
  isBot?: boolean
  path?: string
  isResolved?: boolean
}

const MAX_FULL_BODY_CHARS = 1200
const MAX_TIMELINE_REPLIES = 30

type FenceSpec = { readonly char: '`' | '~'; readonly len: number }

function matchOpenFence(line: string): FenceSpec | null {
  const match = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line)
  if (!match) return null
  const marker = match[1]!
  const info = match[2]!
  const char = marker[0] as '`' | '~'
  if (char === '`' && info.includes('`')) return null
  return { char, len: marker.length }
}

function isCloseFence(line: string, openFence: FenceSpec): boolean {
  const match = openFence.char === '`'
    ? /^ {0,3}(`{3,})[ \t]*$/.exec(line)
    : /^ {0,3}(~{3,})[ \t]*$/.exec(line)
  return Boolean(match && match[1]!.length >= openFence.len)
}

function truncatePreview(text: string, maxLength: number) {
  const chars = [...text]
  return chars.length > maxLength ? chars.slice(0, maxLength).join('') + '…' : text
}

function inspectFenceState(text: string) {
  const lines = text.split('\n')
  let openFence: FenceSpec | null = null
  let openFenceLineStart = -1
  let openFenceLineEnd = -1
  let offset = 0
  let lastLineStart = 0
  let lastLineClosedFence = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const lineStart = offset
    const lineEnd = offset + line.length
    lastLineStart = lineStart
    lastLineClosedFence = false
    if (!openFence) {
      const opened = matchOpenFence(line)
      if (opened) {
        openFence = opened
        openFenceLineStart = lineStart
        openFenceLineEnd = lineEnd
      }
    } else if (isCloseFence(line, openFence)) {
      openFence = null
      openFenceLineStart = -1
      openFenceLineEnd = -1
      lastLineClosedFence = true
    }
    offset = lineEnd + 1
  }
  return {
    openFence,
    openFenceLineStart,
    openFenceLineEnd,
    lastLineStart,
    lastLine: lines.at(-1) ?? '',
    lastLineClosedFence,
  }
}

function isPartialOpenFenceAt(lastLine: string, fullText: string, lineStart: number): boolean {
  if (!/^ {0,3}(?:`{1,}|~{1,})$/.test(lastLine)) return false
  const fullLine = fullText.slice(lineStart).split('\n', 1)[0] ?? ''
  return matchOpenFence(fullLine) !== null
}

function isPartialCloseFenceAt(lastLine: string, fullText: string, lineStart: number, openFence: FenceSpec): boolean {
  const partialRe = openFence.char === '`' ? /^ {0,3}`+[ \t]*$/ : /^ {0,3}~+[ \t]*$/
  if (!partialRe.test(lastLine)) return false
  const fullLine = fullText.slice(lineStart).split('\n', 1)[0] ?? ''
  return isCloseFence(fullLine, openFence)
}

function finalizeClosedPrefix(prefix: string, normalized: string, maxChars: number): string | null {
  let safePrefix = prefix
  const state = inspectFenceState(safePrefix)
  if (!state.openFence && !state.lastLineClosedFence && isPartialOpenFenceAt(state.lastLine, normalized, state.lastLineStart)) {
    safePrefix = safePrefix.slice(0, state.lastLineStart)
  }
  const trimmed = safePrefix.replace(/\n+$/, '')
  const trimmedState = inspectFenceState(trimmed)
  if (trimmedState.openFence) return null
  if (trimmedState.lastLineClosedFence) {
    return [...trimmed].length + 2 <= maxChars ? `${trimmed}\n…` : null
  }
  return `${trimmed}…`
}

function normalizeFullBody(raw: string): { body: string; truncated: boolean } {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n')
  const normalizedLines: string[] = []
  let openFence: FenceSpec | null = null
  let blankRun = 0
  for (const line of lines) {
    if (!openFence) {
      const opened = matchOpenFence(line)
      if (opened) {
        openFence = opened
        blankRun = 0
        normalizedLines.push(line.replace(/[ \t]+$/, ''))
        continue
      }
      if (line.trim().length === 0) {
        blankRun++
        if (blankRun <= 1) normalizedLines.push('')
      } else {
        blankRun = 0
        normalizedLines.push(line.replace(/[ \t]+$/, ''))
      }
    } else if (isCloseFence(line, openFence)) {
      openFence = null
      blankRun = 0
      normalizedLines.push(line.replace(/[ \t]+$/, ''))
    } else {
      // Preserve meaningful indentation and trailing whitespace inside fenced code blocks.
      normalizedLines.push(line)
    }
  }
  while (normalizedLines.length > 0 && normalizedLines[0]!.trim().length === 0) normalizedLines.shift()
  if (!openFence) {
    while (normalizedLines.length > 0 && normalizedLines.at(-1)!.trim().length === 0) normalizedLines.pop()
  }

  const normalized = normalizedLines.join('\n')
  const chars = [...normalized]
  if (chars.length <= MAX_FULL_BODY_CHARS) {
    return { body: normalized, truncated: false }
  }

  // Try closing outside any code fence first (reserving space for `…` or `\n…` when ending on a close fence).
  const initialPrefix = chars.slice(0, MAX_FULL_BODY_CHARS - 1).join('')
  const initialState = inspectFenceState(initialPrefix)
  if (!initialState.openFence) {
    const finalized = finalizeClosedPrefix(initialPrefix, normalized, MAX_FULL_BODY_CHARS)
    if (finalized !== null) return { body: finalized, truncated: true }
  }

  // Otherwise cut with budget for the matching closing fence + independent `\n…` line.
  const openInInitial = initialState.openFence ?? inspectFenceState(chars.slice(0, MAX_FULL_BODY_CHARS - 2).join('')).openFence
  if (!openInInitial) {
    const fallback = finalizeClosedPrefix(chars.slice(0, MAX_FULL_BODY_CHARS - 2).join(''), normalized, MAX_FULL_BODY_CHARS)
    return { body: fallback ?? chars.slice(0, MAX_FULL_BODY_CHARS - 1).join('').replace(/\n+$/, '') + '…', truncated: true }
  }

  const suffixFor = (fence: FenceSpec) => `\n${fence.char.repeat(fence.len)}\n…`
  let suffix = suffixFor(openInInitial)
  let shortPrefix = chars.slice(0, Math.max(0, MAX_FULL_BODY_CHARS - [...suffix].length)).join('')
  let finalState = inspectFenceState(shortPrefix)

  if (finalState.openFence) {
    const matchedSuffix = suffixFor(finalState.openFence)
    if (matchedSuffix !== suffix) {
      suffix = matchedSuffix
      shortPrefix = chars.slice(0, Math.max(0, MAX_FULL_BODY_CHARS - [...suffix].length)).join('')
      finalState = inspectFenceState(shortPrefix)
    }
  }

  if (!finalState.openFence) {
    const finalized = finalizeClosedPrefix(shortPrefix, normalized, MAX_FULL_BODY_CHARS)
    if (finalized !== null) return { body: finalized, truncated: true }
    return { body: shortPrefix.replace(/\n+$/, '') + '…', truncated: true }
  }

  // Avoid leaking a partial closing fence line into the code block body before appending the closing fence.
  if (isPartialCloseFenceAt(finalState.lastLine, normalized, finalState.lastLineStart, finalState.openFence)) {
    shortPrefix = shortPrefix.slice(0, finalState.lastLineStart)
    finalState = inspectFenceState(shortPrefix)
  }

  if (!finalState.openFence) {
    const finalized = finalizeClosedPrefix(shortPrefix, normalized, MAX_FULL_BODY_CHARS)
    return { body: finalized ?? shortPrefix.replace(/\n+$/, '') + '…', truncated: true }
  }

  const codeAfterFence = finalState.openFenceLineEnd < shortPrefix.length
    ? shortPrefix.slice(finalState.openFenceLineEnd + 1)
    : ''
  if (codeAfterFence.trim().length === 0) {
    const beforeFence = shortPrefix.slice(0, finalState.openFenceLineStart)
    const finalized = finalizeClosedPrefix(beforeFence, normalized, MAX_FULL_BODY_CHARS)
    return { body: finalized ?? beforeFence.replace(/\n+$/, '') + '…', truncated: true }
  }

  return { body: shortPrefix.replace(/\n+$/, '') + suffixFor(finalState.openFence), truncated: true }
}

function pullRequestSummary(pr: typeof GithubPullRequest.Type, viewerLogin: string | null) {
  const { commits, reviewRequests, author, totalCommentsCount, comments, reviews, reviewThreads, headRefName, baseRefName, ...fields } = pr
  const compactReplies = new Map<string, Reply>()
  const fullReplies = new Map<string, Reply>()
  function collect(
    raw: typeof GithubComment.Type | typeof GithubReview.Type,
    kind: Reply['kind'],
    meta?: { path?: string | null; isResolved?: boolean },
  ) {
    const createdAt = 'submittedAt' in raw ? raw.submittedAt : raw.createdAt
    const state = 'state' in raw ? raw.state : undefined
    const isDecisionReview = state === 'APPROVED' || state === 'CHANGES_REQUESTED'
    const compactText = raw.bodyText.trim().replace(/\s+/g, ' ')
    const hasCompactSubstance = compactText.length > 0 || isDecisionReview
    const rawMarkdown = typeof raw.body === 'string' && raw.body.trim().length > 0 ? raw.body : raw.bodyText
    const hasFullSubstance = compactText.length > 0 || rawMarkdown.trim().length > 0 || isDecisionReview
    if (!createdAt || !Number.isFinite(Date.parse(createdAt)) || (!hasCompactSubstance && !hasFullSubstance)) return
    const authorLogin = raw.author?.login ?? null
    const path = ('path' in raw ? raw.path : undefined) ?? meta?.path ?? undefined
    const shared = {
      id: raw.id,
      author: authorLogin,
      kind,
      ...(state ? { state } : {}),
      createdAt,
      url: raw.url,
      isFromViewer: Boolean(viewerLogin && viewerLogin.toLowerCase() === authorLogin?.toLowerCase()),
      ...(isGithubBot(authorLogin, raw.author?.__typename) ? { isBot: true } : {}),
      ...(path ? { path } : {}),
      ...(meta?.isResolved !== undefined ? { isResolved: meta.isResolved } : {}),
    }
    if (hasCompactSubstance) {
      compactReplies.set(raw.id, { ...shared, body: truncatePreview(compactText, 280) })
    }
    if (hasFullSubstance) {
      const { body: fullBody, truncated } = normalizeFullBody(rawMarkdown)
      fullReplies.set(raw.id, { ...shared, body: fullBody, ...(truncated ? { bodyTruncated: true } : {}) })
    }
  }
  for (const comment of comments?.nodes ?? []) if (comment) collect(comment, 'comment')
  for (const review of reviews?.nodes ?? []) if (review) collect(review, 'review')
  let unresolvedThreadCount = 0
  for (const thread of reviewThreads?.nodes ?? []) {
    if (!thread) continue
    if (!thread.isResolved) unresolvedThreadCount++
    for (const comment of thread.comments.nodes) {
      if (comment) collect(comment, 'review_comment', { path: thread.path, isResolved: thread.isResolved })
    }
  }
  const byNewest = (left: Reply, right: Reply) => Date.parse(right.createdAt) - Date.parse(left.createdAt)
  const orderedCompact = [...compactReplies.values()].sort(byNewest)
  const orderedFull = [...fullReplies.values()].sort(byNewest)
  const latestOtherReply = viewerLogin ? orderedCompact.find((reply) => reply.author && !reply.isFromViewer) : undefined
  return {
    ...fields,
    headRefName: headRefName ?? null,
    baseRefName: baseRefName ?? null,
    ...githubPrActivity(pr),
    author: author?.login ?? null,
    viewerLogin,
    commentCount: totalCommentsCount ?? comments?.totalCount ?? 0,
    unresolvedThreadCount,
    hasOlderReviewThreads: reviewThreads?.pageInfo?.hasPreviousPage ?? false,
    hasMoreReplies: orderedFull.length > MAX_TIMELINE_REPLIES,
    latestReply: latestOtherReply ?? orderedCompact[0] ?? null,
    recentReplies: orderedCompact.slice(0, 5),
    replies: orderedFull.slice(0, MAX_TIMELINE_REPLIES),
  }
}

async function configuredRepositories(directory: string): Promise<readonly string[]> {
  try {
    const sensorFile = await readSensorConfigFile(directory)
    const ghSensor = sensorFile.sensors[LEGACY_MIGRATED_SENSOR_IDS.github]
    if (ghSensor && Array.isArray(ghSensor.config.repositories)) {
      return ghSensor.config.repositories.filter((v): v is string => typeof v === 'string')
    }
  } catch {
    // Fall back to legacy connectors/config.json only when V2 sensors/config.json is absent or unreadable.
  }

  const source = await readFile(connectorsConfigPath(directory), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '{}'
    throw error
  })
  return decodeConfiguredRepos(source).github?.repositories ?? []
}

const repoError = (repo: string) => `无法读取 ${repo} 的 PR，请检查 gh 登录和仓库权限。`

export const GithubReadPluginLayer = Layer.effectDiscard(Effect.gen(function* () {
  const runner = yield* CommandRunner
  const plugins = yield* PluginHost
  const { directory } = yield* DaemonConfig
  yield* plugins.register('github.read', async (params: unknown) => {
    const { repo, repos, configOnly } = decodeRequest(params ?? null) ?? {}
    if (configOnly === true) {
      const requested = await configuredRepositories(directory)
      const repositories = [...new Set(requested.map((value) => value.trim().toLowerCase()).filter(Boolean))]
      return { repositories }
    }
    if (repo !== undefined) {
      if (!GITHUB_REPO_PATTERN.test(repo)) throw new Error('Expected a GitHub repository in owner/repo format')
      return Effect.runPromise(readGithubPullRequests(runner, repo)).catch(() => { throw new Error(repoError(repo)) })
    }
    const requested = repos?.length ? repos : await configuredRepositories(directory)
    const repositories = [...new Set(requested.map((value) => value.trim().toLowerCase()))]
    const results = await Promise.all(repositories.map(async (repo) => ({
      repo, result: GITHUB_REPO_PATTERN.test(repo) ? await Effect.runPromise(readRepository(runner, repo)).catch(() => null) : null,
    })))
    return {
      viewerLogin: results.find(({ result }) => result?.viewerLogin)?.result?.viewerLogin ?? null,
      repositories,
      prs: results.flatMap(({ repo, result }) => result?.prs.map((pr) => ({ ...pr, repo })) ?? []),
      errors: results.flatMap(({ repo, result }) => result ? [] : [{ repo, message: repoError(repo) }]),
    }
  })
}))
