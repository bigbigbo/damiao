function shortToolPath(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return ''
  const cleaned = raw.trim().replace(/\/+$/, '')
  const segments = cleaned.split('/').filter(Boolean)
  if (segments.length <= 2) return cleaned
  return segments.slice(-2).join('/')
}

export function compactOneLine(raw: unknown, maxLen = 64): string {
  if (typeof raw !== 'string') return ''
  const single = raw.replace(/\s+/g, ' ').trim()
  if (single.length <= maxLen) return single
  return `${single.slice(0, maxLen - 1)}…`
}

export function describePiToolStep(toolName: string, args: unknown): string {
  const rec = (typeof args === 'object' && args !== null && !Array.isArray(args))
    ? (args as Record<string, unknown>)
    : {}
  switch (toolName) {
    case 'read': {
      const target = shortToolPath(rec.path)
      return target ? `读取 ${target}` : '读取文件'
    }
    case 'edit': {
      const target = shortToolPath(rec.path)
      return target ? `编辑 ${target}` : '编辑文件'
    }
    case 'write': {
      const target = shortToolPath(rec.path)
      return target ? `写入 ${target}` : '写入文件'
    }
    case 'grep': {
      const pattern = compactOneLine(rec.pattern, 32)
      const target = shortToolPath(rec.path)
      if (pattern && target) return `搜索 "${pattern}" (${target})`
      if (pattern) return `搜索 "${pattern}"`
      return '检索代码'
    }
    case 'find': {
      const target = shortToolPath(rec.path)
      const pattern = compactOneLine(rec.pattern, 24)
      if (pattern && target) return `查找 ${pattern} (${target})`
      return target ? `查找文件 ${target}` : '查找文件'
    }
    case 'ls': {
      const target = shortToolPath(rec.path)
      return target ? `浏览目录 ${target}` : '浏览目录'
    }
    case 'bash': {
      const cmd = compactOneLine(rec.command, 60)
      return cmd ? `执行: ${cmd}` : '执行终端命令'
    }
    case 'asset_path': {
      const title = compactOneLine(rec.title, 32)
      const zone = rec.zone === 'scratch' ? '中间物' : '产出'
      return title ? `规划${zone}落点: ${title}` : `规划${zone}落点`
    }
    case 'asset': {
      const action = typeof rec.action === 'string' ? rec.action : ''
      if (action === 'promote') return '收进资料库'
      if (action === 'archive') return '归档产出'
      if (action === 'restore') return '恢复产出'
      const q = compactOneLine(rec.q, 32)
      return q ? `检索资料库: ${q}` : '检索资料库'
    }
    case 'herdr_dispatch':
      return '派发 Herdr 任务'
    case 'herdr_reply':
      return rec.continue === true ? '继续 Herdr 协调' : '将用户答复送回 Herdr 工位'
    case 'herdr_status':
      return '查看 Herdr 工位进展'
    case 'herdr_cleanup':
      return rec.mode === 'stop' ? '停止 Herdr 协调' : '检查并清理 Herdr 工作区'
    case 'tool_search': {
      const q = compactOneLine(rec.query, 36)
      return q ? `查找扩展工具: ${q}` : '查找扩展工具'
    }
    case 'connector_github_list_prs': {
      const repo = compactOneLine(rec.repo, 40)
      return repo ? `查询 GitHub PR: ${repo}` : '查询 GitHub 开放 PR'
    }
    case 'connector_github_pr_details': {
      const repo = compactOneLine(rec.repo, 36)
      const num = typeof rec.number === 'number' ? `#${rec.number}` : ''
      return repo ? `查看 GitHub PR ${repo}${num}` : '查看 GitHub PR 详情'
    }
    case 'connector_jira_search_issues': {
      const jql = compactOneLine(rec.jql, 36)
      return jql ? `检索 Jira 工单: ${jql}` : '检索 Jira 工单'
    }
    case 'connector_slack_read_channel': {
      const ch = compactOneLine(rec.channel, 36)
      return ch ? `读取 Slack 频道: ${ch}` : '读取 Slack 频道消息'
    }
    default:
      if (/^(?:composio|mcp)_/.test(toolName)) return '调用连接器工具'
      return `调用 ${toolName}`
  }
}
