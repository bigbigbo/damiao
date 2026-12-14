import type { ProbeKind, SensorProbeBinding } from '@damiao/contracts'
import { validateReadOnlyRecheckCommand } from '../../brain/command-guards.js'
import { githubPrActivity, githubPullRequestArgs, parseGithubPullRequest } from '../../connectors/github-pr-read.js'
import { githubPrRole, latestGithubReview, pendingGithubComment } from '../../connectors/github-pr-role.js'
import { buildJiraAuthHeader, isJiraDone, isJiraVersionUnavailable, jiraHttpStatus } from '../../connectors/jira-connector.js'
import { digestOf, parseProbeArgs, PROBE_MAX_LEVEL, probeTargetKey, safeHttpUrl, type Observation, type ProbeArgs } from '../domain.js'
import { isSelfActor, type SelfIdentity } from './self-identity.js'

/** Runs one read-only executable; resolves with its exit code and rejects only when it could not run or timed out. */
export type ProbeCommand = (
  command: string,
  args: readonly string[],
  options?: { readonly cwd?: string; readonly timeoutMs?: number; readonly signal?: AbortSignal },
) => Promise<{ readonly stdout: string; readonly exitCode: number }>

export interface ProbeDeps {
  readonly run: ProbeCommand
  readonly readFile: (path: string, signal?: AbortSignal) => Promise<string>
  readonly fetchJson: (url: string, headers: Record<string, string>, signal?: AbortSignal) => Promise<unknown>
  readonly jira: { readonly baseUrl: string; readonly email: string | null; readonly apiToken: string } | null
  /** Replies already in the local cold index; a Slack probe never calls Slack. */
  readonly slackReplies: (channel: string, threadTs: string) => Promise<readonly { readonly sender: string; readonly timestamp: string }[]>
  readonly identity: SelfIdentity
  readonly now: () => Date
  /** Aborted when the daemon scope closes, so no probe outlives it. */
  readonly signal?: AbortSignal
  readonly lifecycleSignal?: AbortSignal
}

const PROBE_TIMEOUT_MS = 10_000

async function succeed(deps: ProbeDeps, command: string, args: readonly string[], cwd?: string) {
  const result = await deps.run(command, args, { timeoutMs: PROBE_TIMEOUT_MS, ...(cwd ? { cwd } : {}), ...(deps.signal ? { signal: deps.signal } : {}) })
  if (result.exitCode !== 0) throw new Error(`${command} exited with ${result.exitCode}`)
  return result.stdout
}

type Reading = Pick<Observation, 'verdict' | 'summary' | 'actorIsSelf' | 'pin' | 'court' | 'url' | 'initialMisclassification'> & { readonly state: unknown }

interface CheckRun {
  readonly name?: string; readonly context?: string; readonly conclusion?: string | null; readonly state?: string | null
  readonly startedAt?: string; readonly completedAt?: string; readonly detailsUrl?: string; readonly targetUrl?: string
}

const CI_OK = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED'])
const CI_FAILED = new Set(['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'])

export function inferProbeFromObjectKeys(objectKeys: readonly string[]): ProbeArgs | null {
  const candidates = new Map<string, ProbeArgs>()
  for (const key of objectKeys) {
    const pr = /^(?:gh:(?:pr:)?|github:)([^#]+)#(\d+)$/i.exec(key)
    const issue = /^jira:([a-z][a-z0-9_]*-\d+)$/i.exec(key)
    try {
      const args = pr ? parseProbeArgs('gh_pr', { repo: pr[1]?.toLowerCase(), number: Number(pr[2]) })
        : issue ? parseProbeArgs('jira', { key: issue[1]?.toUpperCase() }) : null
      if (args) candidates.set(probeTargetKey(args), args)
    } catch { /* Invalid legacy keys are not probe targets. */ }
  }
  return candidates.size === 1 ? candidates.values().next().value! : null
}

export function sensorProbeArgs(probe: SensorProbeBinding | undefined, objectKey: string): ProbeArgs | undefined {
  // Sensor input must not grant access to local files, repositories or executable commands.
  if (!probe || !['gh_pr', 'gh_ci', 'jira', 'calendar', 'slack_thread'].includes(probe.kind)) return undefined
  try {
    const args = parseProbeArgs(probe.kind, probe.args)
    return probeTargetKey(args) === objectKey.toLowerCase() ? args : undefined
  } catch { return undefined }
}

type JiraUser = { accountId?: string; emailAddress?: string; name?: string; key?: string; displayName?: string }
type JiraIssue = { fields?: { status?: { name?: string; statusCategory?: { key?: string } }; assignee?: JiraUser | null; updated?: string } }
const jiraIdentities = new WeakMap<ProbeDeps['fetchJson'], {
  credentials: string; expiresAt: number; reading: Promise<JiraUser | null>
}>()
const jiraVersionUnavailable = (error: unknown) => isJiraVersionUnavailable(jiraHttpStatus(error))

async function awaitJiraIdentity(reading: Promise<JiraUser | null>, signal?: AbortSignal): Promise<JiraUser | null> {
  if (!signal) return reading
  signal.throwIfAborted()
  let abort!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([reading, cancelled])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

function jiraCourt(assignee: JiraUser | null, self: JiraUser | null, identity: SelfIdentity, email: string | null) {
  if (!assignee) return 'them'
  if (assignee.accountId && self?.accountId) return assignee.accountId === self.accountId ? 'you' : 'them'
  const normalize = (value?: string | null) => value?.trim().toLowerCase()
  const jiraIdentifiers = [
    [normalize(assignee.emailAddress), [normalize(self?.emailAddress), normalize(email)]],
    [normalize(assignee.name), [normalize(self?.name)]],
    [normalize(assignee.key), [normalize(self?.key)]],
  ] as const
  if (jiraIdentifiers.some(([value, known]) => value && known.includes(value))) return 'you'
  if (jiraIdentifiers.some(([value, known]) => value && known.some(Boolean))) return 'them'

  // Cross-tool aliases and display names can confirm a match, never prove reassignment.
  const aliases = [
    [normalize(assignee.emailAddress), identity.emails],
    [normalize(assignee.name), identity.logins],
    [normalize(assignee.key), identity.logins],
    [normalize(assignee.displayName), [...identity.names, self?.displayName]],
  ] as const
  return aliases.some(([value, known]) => value && known.some((alias) => normalize(alias) === value)) ? 'you' : undefined
}

async function readJira(key: string, deps: ProbeDeps): Promise<Reading> {
  const config = deps.jira
  if (!config) throw new Error('Jira 连接器未配置')
  const baseUrl = config.baseUrl.replace(/\/+$/, '')
  let version = 3
  const headers = { Authorization: buildJiraAuthHeader(config)!, Accept: 'application/json' }
  const get = (version: number, path: string, signal?: AbortSignal) =>
    deps.fetchJson(`${baseUrl}/rest/api/${version}/${path}`, headers, signal)
  const fields = `issue/${key}?fields=status,assignee,updated,summary`
  const issue = await get(version, fields, deps.signal).catch((error: unknown) => {
    if (!jiraVersionUnavailable(error)) throw error
    version = 2
    return get(version, fields, deps.signal)
  }) as JiraIssue
  const status = issue.fields?.status
  if (!status?.name) throw new Error(`${key} 没有状态`)
  const url = safeHttpUrl(`${baseUrl}/browse/${key}`)
  if (isJiraDone(status.name, status.statusCategory?.key)) return {
    state: [status.name, 'done'], verdict: 'done', actorIsSelf: false, url, summary: `${key} 已完成（${status.name}）`,
  }
  const assignee = issue.fields?.assignee
  const state = [status.name, status.statusCategory?.key, issue.fields?.updated, assignee?.accountId, assignee?.name, assignee?.displayName]
  if (assignee === undefined) return { state, verdict: 'open', actorIsSelf: false, url, summary: `${key} 状态为 ${status.name}` }
  const credentials = digestOf([baseUrl, headers.Authorization])
  const now = deps.now().getTime()
  deps.signal?.throwIfAborted()
  let cached = jiraIdentities.get(deps.fetchJson)
  if (assignee && (!cached || cached.credentials !== credentials || cached.expiresAt <= now)) {
    const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS)
    const signal = deps.lifecycleSignal ? AbortSignal.any([deps.lifecycleSignal, timeout]) : timeout
    const reading = get(version, 'myself', signal).catch((error: unknown) => {
      if (version !== 3 || !jiraVersionUnavailable(error)) throw error
      return get(2, 'myself', signal)
    }).then((user) => {
      const value = user as JiraUser | null
      if (!value || ![value.accountId, value.emailAddress, value.name, value.key, value.displayName].some(Boolean)) return null
      return value
    }).catch(() => null)
    const entry = { credentials, expiresAt: now + 3_600_000, reading }
    cached = entry
    jiraIdentities.set(deps.fetchJson, entry)
    void reading.then((user) => {
      if (!user && jiraIdentities.get(deps.fetchJson) === entry) jiraIdentities.delete(deps.fetchJson)
    })
  }
  const self = assignee ? await awaitJiraIdentity(cached!.reading, deps.signal) : null
  deps.signal?.throwIfAborted()
  const court = jiraCourt(assignee, self, deps.identity, config.email)
  return {
    state: [...state, court], verdict: court === 'them' ? 'progressed' : 'open', actorIsSelf: false, url,
    ...(court ? { court } : {}),
    summary: court === 'them' ? `${key} 当前负责人为 ${assignee?.displayName ?? assignee?.name ?? assignee?.accountId ?? '未分配'}（状态 ${status.name}），不再指派给你`
      : `${key} 状态为 ${status.name}${court === 'you' ? '，仍指派给你' : ''}`,
  }
}

async function read(args: ProbeArgs, deps: ProbeDeps): Promise<Reading> {
  switch (args.kind) {
    case 'gh_pr': {
      const { pr, viewerLogin, open } = parseGithubPullRequest(await succeed(deps, 'gh', githubPullRequestArgs(args.repo, args.number)))
      const by = pr.mergedBy?.login ?? null
      const url = safeHttpUrl(pr.url)
      if (pr.state === 'MERGED') {
        return {
          state: [pr.state, by, pr.mergedAt ?? null, pr.mergeCommit?.oid ?? null], verdict: 'done', actorIsSelf: isSelfActor(by, deps.identity),
          summary: `#${args.number} 已合入${by ? `（${by}）` : ''}`, url,
        }
      }
      if (pr.state === 'CLOSED') return { state: ['CLOSED'], verdict: 'done', actorIsSelf: false, summary: `#${args.number} 已关闭（未合并）`, url }
      if (!open) throw new Error('PR 没有有效状态')
      const githubIdentity = { emails: [], names: [], logins: viewerLogin ? [viewerLogin] : deps.identity.logins }
      const isSelf = (login: string) => isSelfActor(login, githubIdentity)
      const { reviewers, ci, activity } = githubPrActivity(open)
      const selfReview = latestGithubReview(activity, isSelf)
      const pending = open.author?.login && isSelf(open.author.login) ? pendingGithubComment(activity, isSelf) : undefined
      const role = githubPrRole({
        number: args.number, author: open.author?.login, isSelf, hasIdentity: githubIdentity.logins.length > 0, reviewers,
        reviewDecision: open.reviewDecision, ci, isDraft: open.isDraft, pendingCommentBy: pending?.author, selfReview,
      })
      return {
        state: [pr.state, open.author?.login, open.reviewDecision, open.isDraft, reviewers.some(isSelf), selfReview, ci, pending?.at, role.courtHint],
        verdict: role.state === 'progressed' ? 'progressed' : 'open', actorIsSelf: false, url,
        ...(role.initialMisclassification && { initialMisclassification: true }),
        ...(role.courtHint ? { court: role.courtHint } : {}), summary: role.changeSummary ?? `#${args.number} 仍未合入`,
      }
    }
    case 'gh_ci': {
      const pr = JSON.parse(await succeed(deps, 'gh', ['pr', 'view', String(args.number), '--repo', args.repo, '--json', 'statusCheckRollup,headRefOid'])) as {
        statusCheckRollup?: CheckRun[]; headRefOid?: string
      }
      const rollup = pr.statusCheckRollup ?? []
      const checks = rollup.map((check) => check.conclusion || check.state || 'PENDING')
      const failed = checks.some((value) => CI_FAILED.has(value))
      const green = checks.length > 0 && checks.every((value) => CI_OK.has(value))
      // Each run's identity and time make a rerun on the same commit a new state, while re-reading one run is not.
      const runs = rollup.map((check, index) => JSON.stringify([
        check.name ?? check.context ?? null, checks[index], check.completedAt ?? check.startedAt ?? null, check.detailsUrl ?? check.targetUrl ?? null,
      ])).toSorted()
      return {
        state: [pr.headRefOid ?? null, ...runs], actorIsSelf: false,
        verdict: green ? 'done' : failed ? 'progressed' : 'open',
        summary: `#${args.number} CI ${green ? '全绿' : failed ? '有失败' : '运行中'}`,
      }
    }
    case 'jira': return readJira(args.key, deps)
    case 'git_ref': return readGitRef(args, deps)
    case 'calendar': {
      const ended = deps.now().getTime() >= Date.parse(args.endsAt)
      return { state: [ended], verdict: ended ? 'done' : 'open', actorIsSelf: false, summary: ended ? '日程已结束' : '日程未结束' }
    }
    case 'file': {
      const content = await deps.readFile(args.path, deps.signal).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null
        throw error
      })
      const done = content !== null && (args.contains === undefined || content.includes(args.contains))
      return { state: [content !== null, done], verdict: done ? 'done' : 'open', actorIsSelf: false, summary: done ? '文件已就绪' : '文件尚未就绪' }
    }
    case 'slack_thread': {
      const replies = (await deps.slackReplies(args.channel, args.threadTs))
        .filter((reply) => !isSelfActor(reply.sender, deps.identity))
      return { state: [replies.length], verdict: replies.length > 0 ? 'done' : 'open', actorIsSelf: false, summary: replies.length > 0 ? `对方已回复 ${replies.length} 条` : '对方尚未回复' }
    }
    case 'shell_ro': {
      const stdout = (await succeed(deps, '/bin/sh', ['-c', validateReadOnlyRecheckCommand(args.command)], args.cwd)).replace(/\r\n/g, '\n').trim()
      const done = args.expect !== undefined && new RegExp(args.expect).test(stdout)
      return { state: stdout, verdict: done ? 'done' : 'open', actorIsSelf: false, summary: done ? '复查命令命中完成判据' : '复查命令已运行' }
    }
  }
}

const REVERTS_COMMIT = /This reverts commit ([0-9a-f]{7,64})/gi

/**
 * A ref merged into its target, unless an ordinary `git revert` of it (or of its merge commit) landed afterwards. Only
 * revert commits are listed (git's own `--grep`, never a count cap), oldest first over the whole range, so a revert
 * stays visible however many commits land after it, and a revert of the revert puts the change back. A revert reads
 * as `reopened`: the closing matrix reopens a soft-closed loop and the earlier `done` cannot close it again.
 *
 * The integrated commit is returned as `pin` and kept on the probe: when the branch later moves on (unmerged commits)
 * or is deleted, the pinned commit stays the identity that was merged, instead of the loop flipping back to open.
 * Once pinned, the pin is the only identity read: a later commit on the same branch that also merges never replaces
 * it (that would hide a revert of the pinned change), and a pinned commit no longer in `into` reads open. The tip is
 * only resolved to find the first integration (and to say when the branch has moved on since).
 */
async function readGitRef(args: Extract<ProbeArgs, { kind: 'git_ref' }>, deps: ProbeDeps): Promise<Reading> {
  const git = (gitArgs: readonly string[]) => deps.run('git', ['-C', args.repo, ...gitArgs], {
    timeoutMs: PROBE_TIMEOUT_MS, ...(deps.signal ? { signal: deps.signal } : {}),
  })
  const merged = async (oid: string) => {
    const ancestor = await git(['merge-base', '--is-ancestor', oid, args.into])
    if (ancestor.exitCode !== 0 && ancestor.exitCode !== 1) throw new Error(`git merge-base exited with ${ancestor.exitCode}`)
    return ancestor.exitCode === 0
  }
  const resolved = await git(['rev-parse', '--verify', '--quiet', `${args.ref}^{commit}`])
  const tipOid = resolved.exitCode === 0 ? resolved.stdout.trim() : null
  let refOid: string
  if (args.pinned !== undefined) {
    // An unreadable pin (pruned, or a clone without it) is a failed read, never a silent switch to the tip.
    const exists = await git(['cat-file', '-e', `${args.pinned}^{commit}`])
    if (exists.exitCode !== 0) throw new Error(`git cat-file ${args.pinned.slice(0, 7)} exited with ${exists.exitCode}`)
    if (!await merged(args.pinned)) {
      return { state: [false, args.pinned], verdict: 'open', actorIsSelf: false, summary: `${args.ref} 合入过的提交已不在 ${args.into} 上` }
    }
    refOid = args.pinned
  } else {
    if (!tipOid) throw new Error(`git rev-parse ${args.ref} exited with ${resolved.exitCode}`)
    if (!await merged(tipOid)) return { state: [false], verdict: 'open', actorIsSelf: false, summary: `${args.ref} 尚未合入 ${args.into}` }
    refOid = tipOid
  }

  const range = `${refOid}..${args.into}`
  const merge = await git(['log', '--ancestry-path', '--merges', '--reverse', '--format=%H', range])
  if (merge.exitCode !== 0) throw new Error(`git log exited with ${merge.exitCode}`)
  const mergeOid = merge.stdout.split('\n').find(Boolean)?.trim() ?? null
  const log = await git(['log', '--reverse', '--fixed-strings', '--regexp-ignore-case', '--grep=This reverts commit', '--format=%H%x1f%B%x1e', range])
  if (log.exitCode !== 0) throw new Error(`git log exited with ${log.exitCode}`)
  // Commits that put the change in (the ref, its merge, a revert of a revert) and those that took it out.
  const landing = new Set([refOid, ...(mergeOid ? [mergeOid] : [])])
  const reverting = new Set<string>()
  let revertOid: string | null = null
  let relandOid: string | null = null
  const matches = (set: ReadonlySet<string>, target: string) => [...set].some((oid) => oid.startsWith(target.toLowerCase()))
  for (const entry of log.stdout.split('\x1e')) {
    const [oid, body = ''] = entry.trim().split('\x1f')
    if (!oid) continue
    for (const [, target] of body.matchAll(REVERTS_COMMIT)) {
      if (matches(landing, target!)) {
        reverting.add(oid)
        revertOid = oid
        relandOid = null
      } else if (matches(reverting, target!)) {
        landing.add(oid)
        revertOid = null
        relandOid = oid
      }
    }
  }
  if (revertOid) {
    return {
      state: ['reverted', refOid, revertOid], verdict: 'reopened', actorIsSelf: false, pin: refOid,
      summary: `${args.ref} 合入 ${args.into} 后被 revert（${revertOid.slice(0, 7)}）`,
    }
  }
  return {
    state: [true, refOid, mergeOid, relandOid], verdict: 'done', actorIsSelf: false, pin: refOid,
    summary: `${args.ref} 已合入 ${args.into}${relandOid ? '（revert 后又恢复）' : ''}${refOid !== tipOid ? '（分支之后的新提交不算）' : ''}`,
  }
}

/** One read of the closed probe set: an unconfirmed observation, capped at the probe's evidence ceiling. */
export async function runProbe(args: ProbeArgs, deps: ProbeDeps): Promise<Observation> {
  const reading = await read(args, deps)
  return {
    objectKey: probeTargetKey(args),
    probe: args.kind,
    level: PROBE_MAX_LEVEL[args.kind],
    verdict: reading.verdict,
    actorIsSelf: reading.actorIsSelf,
    summary: reading.summary,
    digest: digestOf(reading.state),
    observedAt: deps.now().toISOString(),
    ...(reading.pin ? { pin: reading.pin } : {}),
    ...(reading.court ? { court: reading.court } : {}),
    ...(reading.initialMisclassification ? { initialMisclassification: true } : {}),
    ...(reading.url ? { url: reading.url } : {}),
  }
}

/** Dry run at birth: a probe that cannot be parsed or read right now never gets to decide that the loop is done. */
export async function dryRunProbe(kind: ProbeKind, rawArgs: unknown, deps: ProbeDeps):
  Promise<{ readonly ok: true; readonly args: ProbeArgs; readonly observation: Observation } | { readonly ok: false; readonly reason: string }> {
  try {
    const args = parseProbeArgs(kind, rawArgs)
    return { ok: true, args, observation: await runProbe(args, deps) }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}
