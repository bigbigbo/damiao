import { join } from 'node:path'
import type { ProbeCommand } from './index.js'

/** Who "the user" is across tools, so the user's own merges and status changes are never reported back. */
export interface SelfIdentity {
  readonly emails: readonly string[]
  readonly logins: readonly string[]
  readonly names: readonly string[]
}

export const emptyIdentity: SelfIdentity = { emails: [], logins: [], names: [] }

export function isSelfActor(actor: string | null | undefined, identity: SelfIdentity): boolean {
  const value = actor?.trim().toLowerCase()
  return Boolean(value) && [...identity.emails, ...identity.logins, ...identity.names].some((known) => known.toLowerCase() === value)
}

/** Local sources only (git config, gh hosts file, connector config), each bounded, so startup never waits on a network. */
export async function resolveSelfIdentity(options: {
  readonly run: ProbeCommand
  readonly readFile: (path: string, signal?: AbortSignal) => Promise<string>
  readonly home: string
  readonly directory: string
  readonly signal?: AbortSignal
}): Promise<SelfIdentity> {
  const quiet = <Value>(work: Promise<Value>, fallback: Value) => work.catch(() => fallback)
  const gitConfig = (key: string) => quiet(options.run('git', ['config', '--global', key], { timeoutMs: 2_000, signal: options.signal })
    .then(({ stdout, exitCode }) => (exitCode === 0 ? stdout.trim() : '')), '')
  const [email, name, hosts, connectors, registry] = await Promise.all([
    gitConfig('user.email'),
    gitConfig('user.name'),
    quiet(options.readFile(join(options.home, '.config', 'gh', 'hosts.yml'), options.signal), ''),
    quiet(options.readFile(join(options.directory, 'connectors', 'config.json'), options.signal), '{}'),
    quiet(options.readFile(join(options.directory, 'connectors', 'registry.json'), options.signal), '{}'),
  ])
  const logins = [...hosts.matchAll(/^\s+user:\s*(\S+)\s*$/gm)].map((match) => match[1]!)
  const json = (text: string) => {
    try { return JSON.parse(text) } catch { return null }
  }
  const jira = json(registry)?.connectors?.jira
  const jiraEmail = jira ? (jira.enabled === false ? undefined : jira.config?.email) : json(connectors)?.jira?.email
  const unique = (values: readonly unknown[]) => [...new Set(values.flatMap((value) => typeof value === 'string' && value.trim() ? [value.trim()] : []))]
  return { emails: unique([email, jiraEmail]), logins: unique(logins), names: unique([name]) }
}
