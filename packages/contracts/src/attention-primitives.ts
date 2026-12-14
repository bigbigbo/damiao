import { Schema } from 'effect'

export const LoopCourt = Schema.Literals(['you', 'me', 'them', 'time'])
export type LoopCourt = typeof LoopCourt.Type

export const ProbeKind = Schema.Literals(['gh_pr', 'gh_ci', 'jira', 'git_ref', 'calendar', 'file', 'slack_thread', 'shell_ro'])
export type ProbeKind = typeof ProbeKind.Type
