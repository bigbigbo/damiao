import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { AttentionOnboarding, CaptureLoopInput, OnboardingCandidate } from '@damiao/contracts'
import { bootstrapRhythm, digestOf, type Rhythm } from './domain.js'
import type { ProbeCommand } from './probes/index.js'
import type { SelfIdentity } from './probes/self-identity.js'
import { writeAtomically } from './projection.js'
import { calendarOnboardingKind, repositoryDirectories } from '../connectors/fragment-facts.js'

/**
 * Day-1 playbook. Nothing local is read before the user says yes to the invite; then one 0-token, strictly local scan
 * (git repositories on disk, plus what the sensors already cached: review requests, calendar events) offers at most
 * three things from the last 72 hours that wait on the user, and 60 days of the user's own commit times seed the
 * arrival and wrap hours. Nothing is the user's without a verified email or login. The whole scan has one deadline.
 */
const HOUR = 3_600_000
const RECENT_MS = 72 * HOUR
const BOOTSTRAP_DAYS = 60
const MAX_REPOS = 40
const SCAN_REPOS = 20
const MAX_CANDIDATES = 3
const COMMAND_TIMEOUT_MS = 5_000
export const SCAN_DEADLINE_MS = 10_000
const CODE_DIRS = ['code', 'src', 'projects', 'dev', 'work', 'workspace', ...repositoryDirectories, 'repos', 'Developer']
const GIT_REF = /^(?!-)[A-Za-z0-9._/-]{1,200}$/

export interface StoredCandidate extends OnboardingCandidate {
  readonly capture: CaptureLoopInput
}

export interface OnboardingState {
  readonly status: AttentionOnboarding['status']
  readonly candidates: readonly StoredCandidate[]
  readonly hint: string | null
  /** Repositories found by the consented scan; watched afterwards for commit and push shifts. */
  readonly repos: readonly string[]
  readonly at: string | null
  /** When the user said yes; kept for good, so a restart never asks again. */
  readonly consentedAt: string | null
  /** When the one scan was claimed (written before it starts); a `scanning` claim no process runs was cut short. */
  readonly claimedAt: string | null
}

const EMPTY: OnboardingState = { status: 'pending', candidates: [], hint: null, repos: [], at: null, consentedAt: null, claimedAt: null }

const STATUSES: readonly AttentionOnboarding['status'][] = ['pending', 'declined', 'scanning', 'scanned', 'empty', 'confirmed']
const stamp = (value: unknown) => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null)

export const onboardingPath = (directory: string) => join(directory, 'attention-onboarding.json')

export async function readOnboarding(directory: string): Promise<OnboardingState> {
  try {
    const raw = JSON.parse(await readFile(onboardingPath(directory), 'utf8')) as Partial<OnboardingState>
    const status = STATUSES.includes(raw.status as AttentionOnboarding['status']) ? raw.status! : 'pending'
    return {
      status,
      candidates: Array.isArray(raw.candidates) ? raw.candidates.slice(0, MAX_CANDIDATES) : [],
      hint: typeof raw.hint === 'string' ? raw.hint : null,
      repos: Array.isArray(raw.repos) ? raw.repos.filter((repo): repo is string => typeof repo === 'string' && repo.startsWith('/')) : [],
      at: typeof raw.at === 'string' ? raw.at : null,
      consentedAt: stamp(raw.consentedAt),
      claimedAt: stamp(raw.claimedAt),
    }
  } catch {
    return EMPTY
  }
}

export const writeOnboarding = (directory: string, state: OnboardingState) =>
  writeAtomically(onboardingPath(directory), `${JSON.stringify(state, null, 2)}\n`)

export const publicOnboarding = (state: OnboardingState): AttentionOnboarding => ({
  status: state.status,
  candidates: state.candidates.map(({ capture: _capture, ...candidate }) => candidate),
  hint: state.hint,
})

/** A pull request the GitHub sensor already put in the local cold index, latest fragment per thread. */
export interface CachedReview {
  readonly repo: string
  readonly number: number
  readonly title: string
  readonly updatedAt: string
  readonly reviewers: readonly string[]
}

export interface ScanDeps {
  readonly run: ProbeCommand
  readonly home: string
  readonly identity: SelfIdentity
  readonly now: Date
  /** Repositories the ledger already knows (git_ref probes). */
  readonly knownRepos: readonly string[]
  /** Calendar events already in the local cold index: `{ title, startsAt }`. */
  readonly events: readonly { readonly title: string; readonly startsAt: string }[]
  /** Open pull requests from the local cold index; the scan itself never calls `gh` or any network. */
  readonly reviews: readonly CachedReview[]
  /** Aborts the scan early; the scan also stops itself at `deadlineMs`. */
  readonly signal?: AbortSignal
  readonly deadlineMs?: number
}

export interface ScanResult {
  readonly candidates: readonly StoredCandidate[]
  readonly repos: readonly string[]
  readonly rhythm: Rhythm | null
}

const isRepo = (dir: string) => stat(join(dir, '.git')).then(() => true, () => false)

async function subdirs(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
      .map((entry) => join(dir, entry.name))
  } catch { return [] }
}

/** Repositories at most two levels under the usual code folders; capped, so a huge home never stalls the scan. */
export async function discoverRepos(home: string, known: readonly string[], signal?: AbortSignal): Promise<string[]> {
  const found = new Set<string>()
  const full = () => found.size >= MAX_REPOS || signal?.aborted === true
  for (const repo of known) if (!full() && await isRepo(repo)) found.add(repo)
  for (const root of CODE_DIRS.map((dir) => join(home, dir))) {
    for (const first of await subdirs(root)) {
      if (full()) return [...found]
      if (await isRepo(first)) { found.add(first); continue }
      for (const second of await subdirs(first)) {
        if (full()) return [...found]
        if (await isRepo(second)) found.add(second)
      }
    }
  }
  return [...found]
}

const FAILED = { stdout: '', exitCode: -1 } as const

/** A git read that gives up at the scan's deadline even when the command itself ignores the signal. */
const git = (run: ProbeCommand, repo: string, args: readonly string[], signal: AbortSignal) => {
  if (signal.aborted) return Promise.resolve(FAILED)
  return new Promise<{ readonly stdout: string; readonly exitCode: number }>((resolve) => {
    const onAbort = () => resolve(FAILED)
    signal.addEventListener('abort', onAbort, { once: true })
    run('git', ['-C', repo, ...args], { timeoutMs: COMMAND_TIMEOUT_MS, signal }).then(resolve, () => resolve(FAILED))
      .finally(() => signal.removeEventListener('abort', onAbort))
  })
}

const bare = (email: string) => email.trim().replace(/^<|>$/g, '').toLowerCase()

/** Only a verified address is the user's: the global identity or the repository's own `user.email`; none, nobody. */
const isSelf = (email: string, verified: readonly string[]) => {
  const value = bare(email)
  return value.length > 0 && verified.some((known) => bare(known) === value)
}

async function verifiedEmails(run: ProbeCommand, repo: string, identity: SelfIdentity, signal: AbortSignal): Promise<string[]> {
  const local = await git(run, repo, ['config', 'user.email'], signal)
  const own = local.exitCode === 0 ? local.stdout.trim() : ''
  return [...new Set([...identity.emails, ...(own ? [own] : [])].map(bare).filter(Boolean))]
}

async function defaultBranch(run: ProbeCommand, repo: string, signal: AbortSignal): Promise<string> {
  const head = await git(run, repo, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], signal)
  const remote = head.stdout.trim()
  if (head.exitCode === 0 && GIT_REF.test(remote)) return remote
  return (await git(run, repo, ['rev-parse', '--verify', '--quiet', 'main'], signal)).exitCode === 0 ? 'main' : 'master'
}

/** Own branches with commits in the last 72 hours that are not yet in the default branch. */
async function openBranches(run: ProbeCommand, repo: string, verified: readonly string[], now: Date, signal: AbortSignal): Promise<StoredCandidate[]> {
  if (verified.length === 0) return []
  const listed = await git(run, repo, ['for-each-ref', '--sort=-committerdate', '--count=15',
    '--format=%(refname:short)%09%(committerdate:iso-strict)%09%(authoremail)', 'refs/heads/'], signal)
  if (listed.exitCode !== 0) return []
  const into = await defaultBranch(run, repo, signal)
  const candidates: StoredCandidate[] = []
  for (const line of listed.stdout.split('\n')) {
    const [branch, committed, email] = line.split('\t')
    if (!branch || !committed || !GIT_REF.test(branch) || branch === into.replace(/^origin\//, '')) continue
    const at = Date.parse(committed)
    if (!Number.isFinite(at) || now.getTime() - at > RECENT_MS || !isSelf(email ?? '', verified)) continue
    if ((await git(run, repo, ['merge-base', '--is-ancestor', branch, into], signal)).exitCode !== 1) continue
    const name = basename(repo)
    candidates.push({
      id: `cand_${digestOf(['branch', repo, branch])}`, kind: 'branch', title: `收尾分支 ${branch}（${name}）`,
      detail: `最近一次提交在 72 小时内，还没合入 ${into}`, at: new Date(at).toISOString(),
      capture: {
        title: `收尾分支 ${branch}（${name}）`.slice(0, 120), court: 'you', lane: 'work',
        probe: { kind: 'git_ref', args: { repo, ref: branch, into } },
      },
    })
  }
  return candidates
}

async function commitTimes(run: ProbeCommand, repo: string, verified: readonly string[], now: Date, signal: AbortSignal): Promise<Date[]> {
  if (verified.length === 0) return []
  const since = new Date(now.getTime() - BOOTSTRAP_DAYS * 24 * HOUR).toISOString()
  const log = await git(run, repo, ['log', '--all', `--since=${since}`, '--no-merges', '--max-count=2000', '--format=%aI%x09%ae'], signal)
  if (log.exitCode !== 0) return []
  return log.stdout.split('\n').flatMap((line) => {
    const [at, email] = line.split('\t')
    return at && isSelf(email ?? '', verified) ? [new Date(at)] : []
  })
}

/** Cached open PRs, touched in the last 72 hours, that list the user (login, name or email) as a requested reviewer. */
export function reviewCandidates(reviews: readonly CachedReview[], identity: SelfIdentity, now: Date): StoredCandidate[] {
  const self = new Set([...identity.logins, ...identity.names, ...identity.emails].map((value) => value.trim().toLowerCase()).filter(Boolean))
  if (self.size === 0) return []
  return reviews.flatMap((review) => {
    const at = Date.parse(review.updatedAt)
    if (!Number.isFinite(at) || now.getTime() - at > RECENT_MS) return []
    if (!review.reviewers.some((reviewer) => self.has(reviewer.trim().toLowerCase()))) return []
    const label = `评审 ${review.repo}#${review.number}${review.title ? `：${review.title}` : ''}`.slice(0, 120)
    return [{
      id: `cand_${digestOf(['review', review.repo, review.number])}`, kind: 'review' as const, title: label, detail: '有人请你评审，还没合入',
      at: new Date(at).toISOString(),
      // Reviewing is the user's act, not the PR's merge: no probe, the user crosses it off.
      capture: { title: label, court: 'you' as const, lane: 'work' as const, objects: [`${review.repo}#${review.number}`] },
    }]
  })
}

export async function scanLocal(deps: ScanDeps): Promise<ScanResult> {
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(), deps.deadlineMs ?? SCAN_DEADLINE_MS)
  const signal = deps.signal ? AbortSignal.any([deps.signal, deadline.signal]) : deadline.signal
  try {
    const repos = await discoverRepos(deps.home, deps.knownRepos, signal)
    const branches: StoredCandidate[] = []
    const commits: Date[] = []
    for (const repo of repos.slice(0, SCAN_REPOS)) {
      if (signal.aborted) break
      const verified = await verifiedEmails(deps.run, repo, deps.identity, signal)
      branches.push(...await openBranches(deps.run, repo, verified, deps.now, signal))
      commits.push(...await commitTimes(deps.run, repo, verified, deps.now, signal))
    }
    const reviews = reviewCandidates(deps.reviews, deps.identity, deps.now)
    const events: StoredCandidate[] = deps.events.flatMap((event) => {
      const at = Date.parse(event.startsAt)
      if (!Number.isFinite(at) || at < deps.now.getTime() || at - deps.now.getTime() > RECENT_MS) return []
      const title = `准备「${event.title}」`.slice(0, 120)
      return [{
        id: `cand_${digestOf([calendarOnboardingKind, event.title, event.startsAt])}`, kind: calendarOnboardingKind, title, detail: '72 小时内的日程',
        at: new Date(at).toISOString(), capture: { title, court: 'you' as const, dueAt: new Date(at).toISOString() },
      }]
    })
    const newest = (a: StoredCandidate, b: StoredCandidate) => Date.parse(b.at) - Date.parse(a.at)
    const candidates = [...reviews.sort(newest), ...branches.sort(newest), ...events.sort(newest)].slice(0, MAX_CANDIDATES)
    return { candidates, repos, rhythm: bootstrapRhythm(commits) }
  } finally {
    clearTimeout(timer)
  }
}

/** The quiet line left when the consented scan was cut short (a restart mid-scan). */
export const INTERRUPTED_HINT = '上次扫描中途被打断了，没有保存结果。之后在聊天里提到的事项会自动帮你记下来。'

export function emptyHint(repos: number): string {
  return repos === 0
    ? '刚帮你看了下，没找到本地代码仓库，暂时也没有待处理的事项。之后聊天里提到的我会自动帮你记下。'
    : '刚帮你看了下，最近 3 天没有需要你处理的事项。之后聊天里提到的我会自动帮你记下。'
}
