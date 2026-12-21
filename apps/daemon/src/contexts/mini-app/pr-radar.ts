import { MiniAppId } from '@damiao/contracts'
import { GITHUB_REPO_PATTERN } from './github-plugin.js'
import { buildMiniAppBundle, type MiniAppBundleChecks } from './scaffold.js'

export const PR_RADAR_ID = MiniAppId.make('pr-radar')

const server = String.raw`
import { createHash, randomUUID } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const repoPattern = ${GITHUB_REPO_PATTERN}
const empty = { watchlist: [], prs: [], alerts: [], scannedAt: null }
let writes = Promise.resolve()

async function readState(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return empty
    throw error
  }
}

async function saveState(file, state) {
  const temporary = file + '.' + randomUUID()
  try {
    await writeFile(temporary, JSON.stringify(state), { mode: 0o600 })
    await rename(temporary, file)
  } finally {
    await rm(temporary, { force: true })
  }
}

function serialWrite(run) {
  const result = writes.then(run)
  writes = result.catch(() => {})
  return result
}

function summarize(state) {
  const ciFailures = state.alerts.filter((alert) => alert.kind === 'ci').length
  const pendingReviews = state.alerts.length - ciFailures
  return {
    ...state,
    fingerprint: createHash('sha256').update(JSON.stringify(state.alerts.map((alert) => alert.id).sort())).digest('hex'),
    ciFailures,
    pendingReviews,
    summary: '关注 ' + state.watchlist.length + ' 个仓库，' + state.prs.length
      + ' 个开放 PR，' + ciFailures + ' 个 CI 失败，' + pendingReviews + ' 个待审阅。',
  }
}

function scanAlerts(prs, previous) {
  const priorIds = new Map(previous.map((alert) => [alert.key, alert.id]))
  return prs.flatMap((pr) => {
    const kinds = []
    if (pr.ci === 'failing' && !pr.isDraft) kinds.push('ci')
    if (!pr.isDraft && (pr.reviewDecision === 'REVIEW_REQUIRED' || pr.reviewers.length > 0)) kinds.push('review')
    return kinds.map((kind) => {
      const key = pr.repo + '#' + pr.number + ':' + kind
      return { key, id: priorIds.get(key) ?? randomUUID(), kind, repo: pr.repo, number: pr.number, title: pr.title }
    })
  })
}

function updateWatchlist(current, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  const keys = Object.keys(body)
  if (keys.length !== 1) return null
  const [action] = keys
  if (!['repositories', 'add', 'remove'].includes(action)) return null
  const raw = body[action]
  const list = action !== 'repositories' && typeof raw === 'string' ? [raw] : raw
  if (!Array.isArray(list) || !list.every((repo) => typeof repo === 'string' && repoPattern.test(repo.trim()))) {
    return null
  }
  const repos = list.map((repo) => repo.trim().toLowerCase())
  if (action === 'remove') return current.filter((repo) => !repos.includes(repo))
  const next = [...new Set(action === 'add' ? [...current, ...repos] : repos)]
  return next.length <= 20 ? next : null
}

export default async function handle(req, ctx) {
  const file = join(ctx.dataDir, 'radar.json')
  if (req.method === 'GET' && req.path === '/summary') return summarize(await readState(file))
  if (req.method === 'PUT' && req.path === '/watchlist') {
    return serialWrite(async () => {
      const state = await readState(file)
      const watchlist = updateWatchlist(state.watchlist, req.body)
      if (!watchlist) return { status: 400, body: { error: '请输入 owner/repo，最多关注 20 个仓库。' } }
      const next = {
        ...state,
        watchlist,
        prs: state.prs.filter((pr) => watchlist.includes(pr.repo)),
        alerts: state.alerts.filter((alert) => watchlist.includes(alert.repo)),
      }
      await saveState(file, next)
      return summarize(next)
    })
  }
  if (req.method === 'POST' && req.path === '/scan') {
    return serialWrite(async () => {
      const state = await readState(file)
      let prs
      try {
        const results = await Promise.all(state.watchlist.map(async (repo) => {
          const rows = await ctx.callHost('github.read', { repo })
          return rows.map((pr) => ({ ...pr, repo }))
        }))
        prs = results.flat().sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      } catch (error) {
        return { status: 502, body: { error: error.message } }
      }
      const next = { ...state, prs, alerts: scanAlerts(prs, state.alerts), scannedAt: new Date().toISOString() }
      await saveState(file, next)
      return summarize(next)
    })
  }
  return { status: 404, body: { error: '接口不存在。' } }
}
`

const ui = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PR 盯盘</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; background: #fff; color: #18181b; font: 14px/1.5 system-ui, sans-serif; }
  main { margin: 0 auto; padding: 24px 20px; max-width: 920px; }
  header, form, li { display: flex; align-items: center; gap: 8px; }
  header, li { justify-content: space-between; }
  h1 { margin: 0; font-size: 22px; }
  h2 { margin: 20px 0 8px; font-size: 14px; }
  p { margin: 8px 0; color: #52525b; }
  label { display: block; margin-bottom: 6px; }
  button, input { border: 1px solid #d4d4d8; border-radius: 6px; padding: 7px 10px; font: inherit; }
  input { width: min(100%, 260px); min-width: 0; }
  button { background: #fafafa; color: inherit; cursor: pointer; white-space: nowrap; }
  button:disabled { opacity: .45; cursor: default; }
  #scan { background: #18181b; color: #fff; border-color: #18181b; }
  #watchlist { margin: 8px 0 0; padding: 0; list-style: none; }
  li { padding: 6px 0; border-bottom: 1px solid #e4e4e7; overflow-wrap: anywhere; }
  li button { padding: 2px 8px; }
  .table { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; text-align: left; }
  th, td { padding: 8px; border-bottom: 1px solid #e4e4e7; vertical-align: top; }
  th { color: #52525b; font-size: 12px; }
  td { overflow-wrap: anywhere; }
  td:first-child { min-width: 125px; }
  td:nth-child(2), td:last-child { white-space: nowrap; }
  small { display: block; color: #52525b; }
  .dot { display: inline-block; width: 8px; height: 8px; border: 1px solid #71717a; border-radius: 50%; margin-right: 6px; }
  .failing { background: #18181b; border-color: #18181b; }
  .pending { background: #a1a1aa; border-color: #a1a1aa; }
  #error { color: #27272a; font-weight: 600; }
</style>
</head>
<body>
<main>
  <header><h1>PR 盯盘</h1><button id="scan" type="button">刷新巡检</button></header>
  <p id="summary" aria-live="polite">正在读取巡检概况</p>
  <p id="error" role="alert"></p>
  <section aria-labelledby="repos-title">
    <h2 id="repos-title">关注仓库</h2>
    <label for="repo">仓库地址</label>
    <form id="add"><input id="repo" placeholder="owner/repo" required maxlength="140" autocomplete="off"><button>添加</button></form>
    <ul id="watchlist"></ul>
  </section>
  <section aria-labelledby="prs-title">
    <h2 id="prs-title">开放 PR</h2>
    <p id="scan-time"></p>
    <div class="table">
      <table><thead><tr><th scope="col">PR</th><th scope="col">CI</th><th scope="col">审阅</th><th scope="col">更新</th></tr></thead><tbody id="prs"></tbody></table>
    </div>
    <p id="empty" hidden>暂无开放 PR。添加仓库后可刷新巡检。</p>
  </section>
</main>
<script>
  const summary = document.getElementById('summary')
  const errorMessage = document.getElementById('error')
  const scanButton = document.getElementById('scan')
  const addForm = document.getElementById('add')
  const repoInput = document.getElementById('repo')
  const watchlist = document.getElementById('watchlist')
  const table = document.getElementById('prs')
  const preview = window.damiao.previewOnly
  const ciLabels = { passing: '通过', failing: '失败', pending: '待检查', none: '无检查' }
  const formatTime = (value) => new Date(value).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  const cleanText = (value) => value.replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u200D\uFE0F\u20E3]/gu, '')
  let actionsInFlight = false
  let revision = 0

  async function request(method, path, body) {
    const result = await window.damiao.request(method, path, body)
    if (!result.ok) throw new Error(result.body?.error ?? result.error ?? '请求失败，请重试。')
    return result.body
  }

  function render(data) {
    summary.textContent = data.summary
    document.getElementById('scan-time').textContent = data.scannedAt ? '上次巡检 ' + formatTime(data.scannedAt) : '尚未巡检'
    document.getElementById('empty').hidden = data.prs.length > 0
    watchlist.replaceChildren(...data.watchlist.map((repo) => {
      const item = document.createElement('li')
      item.textContent = repo
      const remove = document.createElement('button')
      remove.textContent = '移除'
      remove.setAttribute('aria-label', '移除 ' + repo)
      remove.disabled = preview
      remove.addEventListener('click', () => act('PUT', '/watchlist', { remove: repo }))
      item.append(remove)
      return item
    }))
    table.replaceChildren(...data.prs.map((pr) => {
      const row = document.createElement('tr')
      const title = row.insertCell()
      const reference = document.createElement('small')
      reference.textContent = pr.repo + ' #' + pr.number
      title.textContent = cleanText(pr.title)
      title.append(reference)
      const ci = row.insertCell()
      const dot = document.createElement('span')
      dot.className = 'dot ' + pr.ci
      dot.setAttribute('aria-hidden', 'true')
      ci.append(dot, ciLabels[pr.ci])
      const review = row.insertCell()
      review.textContent = pr.isDraft ? '草稿'
        : pr.reviewDecision === 'CHANGES_REQUESTED' ? '需修改'
        : pr.reviewers.length || pr.reviewDecision === 'REVIEW_REQUIRED' ? '待审阅'
        : pr.reviewDecision === 'APPROVED' ? '已通过' : '未要求'
      if (pr.reviewers.length) {
        const reviewers = document.createElement('small')
        reviewers.textContent = pr.reviewers.join('、')
        review.append(reviewers)
      }
      row.insertCell().textContent = formatTime(pr.updatedAt)
      return row
    }))
  }

  async function reload() {
    const current = ++revision
    try {
      const data = await request('GET', '/summary')
      if (current === revision) render(data)
    } catch (error) {
      if (current === revision) errorMessage.textContent = error.message
    }
  }

  async function act(method, path, body) {
    if (actionsInFlight) return false
    actionsInFlight = true
    scanButton.disabled = true
    errorMessage.textContent = ''
    try {
      await request(method, path, body)
      await reload()
      return true
    } catch (error) {
      errorMessage.textContent = error.message
      return false
    } finally {
      actionsInFlight = false
      scanButton.disabled = false
    }
  }

  scanButton.addEventListener('click', () => act('POST', '/scan'))
  addForm.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (await act('PUT', '/watchlist', { add: repoInput.value })) repoInput.value = ''
  })
  window.damiao.onUpdate(() => reload())
  if (preview) {
    scanButton.disabled = true
    repoInput.disabled = true
    addForm.querySelector('button').disabled = true
    render({
      summary: '预览数据。关注 1 个仓库，1 个开放 PR，1 个 CI 失败，1 个待审阅。',
      watchlist: ['acme/frontend'],
      scannedAt: null,
      prs: [{
        repo: 'acme/frontend', number: 42, title: '调整移动端导航',
        ci: 'failing', isDraft: false, reviewDecision: 'REVIEW_REQUIRED', reviewers: ['web-team'],
        updatedAt: '2026-11-21T01:00:00Z',
      }],
    })
  } else {
    void reload()
  }
</script>
</body>
</html>`

export function createPrRadarBundle(version = 'v1') {
  return buildMiniAppBundle({
    version,
    manifest: {
      id: PR_RADAR_ID,
      name: 'PR 盯盘',
      description: '巡检关注仓库的开放 PR、CI 和审阅状态。',
      permissions: ['github.read'],
      endpoints: [
        { method: 'PUT', path: '/watchlist', agentTool: 'pr_radar_update_watchlist',
          description: '更新关注名单。传 { add: "owner/repo" }、{ remove: "owner/repo" } 或 { repositories: ["owner/repo"] }。' },
        { method: 'POST', path: '/scan', agentTool: 'pr_radar_run_scan',
          description: '按关注名单拉取最新开放 PR、CI 和审阅状态。' },
        { method: 'GET', path: '/summary', agentTool: 'pr_radar_get_summary',
          description: '读取关注名单、最近巡检结果、CI 失败和待审阅摘要。' },
      ],
    },
    ui,
    server,
  })
}

export const prRadarBundleChecks: MiniAppBundleChecks = {
  hostReads: {
    'github.read': () => [{
      number: 42, title: '调整移动端导航', url: 'https://github.com/acme/frontend/pull/42',
      ci: 'failing', isDraft: false, reviewDecision: 'REVIEW_REQUIRED', reviewers: ['web-team'],
      updatedAt: '2026-11-21T01:00:00Z',
    }],
  },
  requests: [
    { method: 'PUT', path: '/watchlist', body: { add: 'acme/frontend' } },
    { method: 'POST', path: '/scan' },
    { method: 'GET', path: '/summary' },
  ],
}
