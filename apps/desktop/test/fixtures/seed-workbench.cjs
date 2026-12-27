const { randomUUID } = require('node:crypto')

const command = (expectedVersion = 0) => ({ clientRequestId: randomUUID(), expectedVersion })

const boardHtml = `<!doctype html>
<html lang="zh">
<head>
  <meta charset="utf-8">
  <style>
    body { font: 16px/2 system-ui; padding: 24px; color: #394659; background: #f6f8fb }
    h1 { font-size: 22px }
    section { background: white; border-radius: 16px; padding: 18px 26px }
    button { margin: 16px 12px 0 0; font: inherit }
  </style>
</head>
<body>
  <h1>桌面版内测</h1>
  <section>✓ 本地启动<br>✓ 窗口恢复<br>○ 收集试用反馈</section>
  <button type="button">检查连接</button>
  <span role="status"></span>
  <script>
    const button = document.querySelector('button')
    const statusText = document.querySelector('[role="status"]')
    button.addEventListener('click', async () => {
      button.disabled = true
      statusText.textContent = '检查中…'
      try {
        const result = await window.damiao.request('/check')
        statusText.textContent = result.ok && result.body?.ready === true ? '连接正常' : '连接失败'
      } catch {
        statusText.textContent = '连接失败'
      } finally {
        button.disabled = false
      }
    })
  </script>
</body>
</html>`

async function installBoard(api) {
  const id = 'release-board'
  const { decisionId } = await api('/apps/install', {
    appId: id, version: 'v1', proposeEnable: true,
    manifest: {
      id, version: 'v1', name: '发布看板', description: '检查内测进度',
      uiEntry: 'ui/index.html', serverEntry: 'server/index.mjs', permissions: [],
      endpoints: [{ method: 'GET', path: '/check', description: 'Check readiness' }],
    },
    files: {
      'ui/index.html': boardHtml,
      'server/index.mjs': 'export default async function handle() { return { status: 200, body: { ready: true } } }',
    },
  })
  const decision = await api(`/decisions/${decisionId}`)
  if (decision.kind !== 'app_enable' || decision.proposal.appId !== id) {
    throw new Error('Unexpected Mini-App decision')
  }
  await api(`/decisions/${decisionId}/answer`, {
    ...command(decision.version), status: 'approved', answer: { enabled: true },
  })
  return id
}

// Use a new, isolated test Agent Home without credentials. All data is synthetic.
async function seed({ origin, token }) {
  const base = new URL(origin)
  if (base.protocol !== 'http:' || base.hostname !== '127.0.0.1') throw new Error('Use a local test daemon only')
  async function api(route, payload, method = payload ? 'POST' : 'GET') {
    const response = await fetch(`${base.origin}/v1${route}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${token.trim()}`, 'Content-Type': 'application/json' },
      body: payload && JSON.stringify(payload),
    })
    if (!response.ok) throw new Error(`${route} returned ${response.status}: ${(await response.text()).slice(0, 240)}`)
    return response.json()
  }

  const start = await api('/bootstrap')
  if (start.effectiveBrainModel?.modelReady || start.effectiveBrainModel?.hasAnyConfiguredProvider) {
    throw new Error('Use isolated test HOME without credentials')
  }
  if (start.messages?.length || start.enabledMiniApps?.length) return { skipped: 'already populated' }

  await api('/system/soul', {
    name: '大喵', personality: '留意团队的进度，说话简洁。需要我判断时，告诉我接下来有哪些选择。',
  }, 'PUT')
  await api('/onboarding/rail/dismiss', {})
  const thread = await api('/threads', {
    ...command(), title: '工作台布局方案', openingMessage: '左侧保留项目导航，右侧用于并排检查任务。',
  })
  const note = await api(`/threads/${thread.id}/messages`, {
    ...command(thread.version), role: 'user', content: '工作日早上九点半提醒我检查试用反馈。',
  })
  await api('/schedules', {
    ...command(), originMessageId: note.message.id, kind: 'reminder',
    title: '整理试用反馈', messageText: '检查新反馈，整理需要复现的问题。',
    timezone: 'Asia/Shanghai', rule: { kind: 'weekdays', time: '09:30' },
  })
  await api('/threads', {
    ...command(), title: '发布说明', openingMessage: '将安装步骤、已知限制和反馈入口放在一起。',
  })
  await api('/proactive/todos', { title: '检查工作台快捷键', owner: 'user' })
  await api('/proactive/todos', { title: '整理第一轮试用反馈', owner: 'user' })
  await api('/proactive/focus', { label: '桌面版内测准备' }, 'PUT')
  await api('/proactive/facts', {
    factKey: 'desktop.beta', summary: '首轮内测使用本地测试账号。', impact: 'normal', ttlDays: 5,
  })

  const app = await installBoard(api)
  const send = (content) => api('/messages', { ...command(), role: 'assistant', content })
  await send('今天先看 **桌面版内测**。我把发布清单整理好了。')
  await send('### 试用准备\n\n- 已确认首次启动和窗口恢复\n- 工作日 **09:30** 提醒你整理反馈\n- 发布看板里可以查看剩余事项\n\n接下来要先过一遍快捷键吗？')
  return { thread: thread.id, app, ready: true }
}

module.exports = seed
module.exports.seed = seed
