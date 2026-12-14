export const jiraProbeKind = 'jira'
export const calendarProbeKind = 'calendar'
export const silentProbeKinds = ['gh_pr', jiraProbeKind, 'git_ref', calendarProbeKind] as const

export const probeSourceLabels: Record<string, string> = {
  gh_pr: 'GitHub PR',
  gh_ci: 'GitHub CI',
  jira: 'Jira',
  git_ref: '本地分支',
  calendar: '日历',
  file: '本地文件',
  slack_thread: 'Slack 对话',
  shell_ro: '命令检查',
}
