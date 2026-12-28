// Exercise two production bundles against a single isolated daemon. Only the model is simulated.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { join, resolve } = require('node:path')
const { tmpdir } = require('node:os')
const electron = require('electron')
const { _electron, chromium } = require('playwright')
const { PNG } = require('pngjs')
const localChat = require('../test/fixtures/local-chat.cjs')
const seed = require('../test/fixtures/seed-workbench.cjs')

const root = resolve(__dirname, '../../..')
const out = join(root, 'apps/desktop/out/parity')
const home = fs.mkdtempSync(join(tmpdir(), 'damiao-parity-'))
const profile = join(home, 'profile')
const app = join(home, 'app')
const env = {
  HOME: home, PATH: process.env.PATH, LANG: 'zh_CN.UTF-8',
  DAMIAO_DIR: join(home, '.damiao'), PI_CODING_AGENT_DIR: join(home, '.pi/agent'),
  XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
}
const args = ['--lang=zh-CN']
if (process.platform === 'linux') args.push('--ozone-platform=headless', '--disable-gpu', '--font-render-hinting=none', '--disable-lcd-text')
const results = { platform: process.platform, arch: process.arch, errors: [], checks: [], screens: [] }
const pass = (label) => { results.checks.push(label); console.log('PASS', label) }
let desktop, browser, preview, d, w, provider
const both = (fn) => Promise.all([d, w].map(fn))
const button = (page, name) => page.getByRole('button', { name, exact: typeof name === 'string' }).first()
const click = (name) => both(page => button(page, name).click())
const visible = (text) => both(page => page.getByText(text, { exact: true }).first().waitFor())
const ready = page => page.waitForFunction(() => document.querySelector('#root > *')
  && localStorage.getItem('damiao.host-token') && !location.hash)
const dimensions = page => page.evaluate(() => ({
  width: innerWidth, height: innerHeight,
  hover: matchMedia('(hover: hover)').matches, fine: matchMedia('(pointer: fine)').matches,
}))

function watch(page, side) {
  page.setDefaultTimeout(35_000)
  const error = (description) => {
    const message = side + ' ' + description
    console.error(message)
    results.errors.push(message)
  }
  page.on('pageerror', e => error(e.message))
  page.on('console', message => { if (message.type() === 'error') error(message.text().slice(0, 200)) })
  page.on('response', response => {
    if (response.status() >= 400) error(response.status() + ' ' + new URL(response.url()).pathname)
  })
  page.on('requestfailed', request => {
    const reason = request.failure()?.errorText
    if (!reason?.includes('ERR_ABORTED')) error(reason + ' ' + new URL(request.url()).pathname)
  })
}

async function launchDesktop() {
  desktop = await _electron.launch({
    executablePath: electron, env, cwd: home, chromiumSandbox: true, timeout: 60_000,
    args: [...args, '--user-data-dir=' + profile, app],
  })
  d = await desktop.firstWindow({ timeout: 60_000 })
  watch(d, 'Electron')
  await ready(d)
  results.electron = await desktop.evaluate(() => process.versions.electron)
}

async function launchWeb() {
  Object.assign(process.env, { DAMIAO_DIR: env.DAMIAO_DIR, DAMIAO_WEB_DAEMON_PORT: new URL(d.url()).port, VITE_DAEMON_URL: '' })
  const vite = await import('vite')
  preview = await vite.preview({
    root: join(root, 'apps/web'), preview: { host: '127.0.0.1', port: 0, open: false }, logLevel: 'error',
  })
  // Use the same native window backend on both sides. Chromium's headless defaults change pointer and scrollbar styles.
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, headless: false, chromiumSandbox: true, args, env })
  results.chromium = browser.version()
  w = await browser.newPage({ locale: 'zh-CN' })
  watch(w, 'Web')
  const url = 'http://127.0.0.1:' + preview.httpServer.address().port
  await w.goto(url)
  await ready(w)
  assert.equal(await w.locator('html').getAttribute('data-desktop-titlebar'), null)
  if (process.platform === 'darwin') {
    // Compare the renderer at the same titlebar inset, not the OS-owned window controls.
    assert.equal(await d.locator('html').getAttribute('data-desktop-titlebar'), 'mac')
    await w.addInitScript(() => {
      document.addEventListener('DOMContentLoaded', () => {
        document.documentElement.dataset.desktopTitlebar = 'mac'
        document.documentElement.dataset.desktopFullscreen = 'false'
      }, { once: true })
    })
    await w.reload()
    await ready(w)
  }
}

async function resize(width, height) {
  await desktop.evaluate(({ BrowserWindow }, [x, y]) => BrowserWindow.getAllWindows()[0].setContentSize(x, y), [width, height])
  // A window manager may cap either dimension to the physical screen.
  const size = await dimensions(d)
  await w?.setViewportSize({ width: size.width, height: size.height })
  if (w) console.log('Viewports', await both(dimensions))
}

function compare(a, b) {
  assert.deepEqual([a.width, a.height], [b.width, b.height])
  const pixels = a.width * a.height
  let changed = 0, total = 0
  for (let i = 0; i < a.data.length; i += 4) {
    let max = 0
    for (let j = i; j < i + 3; j++) {
      const diff = Math.abs(a.data[j] - b.data[j])
      max = Math.max(max, diff)
      total += diff
    }
    if (max > 32) changed++
  }
  return { width: a.width, height: a.height, percent: 100 * changed / pixels, mae: total / (3 * pixels) }
}

async function capture(id, title) {
  await both(async page => {
    await page.mouse.move(1, 1)
    await page.evaluate(() => document.fonts.ready.then(() => true))
    await page.waitForTimeout(450) // allow CSS transitions and deferred data to settle
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), id + ' horizontal overflow')
  })
  const pngs = await both(async (page, i) => PNG.sync.read(await page.screenshot({
    path: join(out, id + (i ? '-web.png' : '-desktop.png')), scale: 'css', animations: 'disabled', caret: 'hide',
  })))
  const metrics = compare(...pngs)
  results.screens.push({ id, title, ...metrics })
  console.log(id, metrics.percent.toFixed(3) + '%', 'MAE', metrics.mae.toFixed(3))
}

const draft = '等我确认后再发这条消息。'
const sideDraft = '补充一张布局图。'
const tab = (page, name) => page.getByRole('tab', { name, exact: true })
const notify = page => page.getByRole('switch', { name: '站内通知', exact: true })
async function workbench() {
  await resize(1260, 860)
  await both(p => p.emulateMedia({ colorScheme: 'light' }))
  await both(p => p.getByRole('listitem').nth(1).waitFor())
  await both(p => p.getByRole('searchbox').focus())
  const counts = await both(p => p.getByRole('listitem').count())
  assert.equal(counts[0], counts[1])
  await capture('welcome', '首次启动与模型提供商')
  await both(p => p.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' }))
  await both(p => p.getByRole('searchbox').fill('Anthropic'))
  await both(p => p.getByRole('listitem').nth(1).waitFor({ state: 'hidden' }))
  await both(p => p.getByRole('listitem').filter({ hasText: 'Anthropic' }).waitFor())
  await capture('filter', '筛选 Anthropic')
  await click('关闭')
  pass('两端完成本地配对，列出 ' + counts[0] + ' 个提供商，筛选后仅剩 Anthropic')

  const token = fs.readFileSync(join(env.DAMIAO_DIR, 'token'), 'utf8').trim()
  assert.ok((await seed({ origin: new URL(d.url()).origin, token })).ready)
  await both(p => p.reload())
  await visible('试用准备')
  await capture('home', '主对话与 Markdown')
  await click('在跟的事')
  await visible('桌面版内测准备')
  await visible('检查工作台快捷键')
  await capture('focus', '在跟的事')
  pass('主对话、Markdown 标题、当前关注和待办显示正常')

  await click(/^定时任务/)
  await visible('整理试用反馈')
  await capture('schedules', '定时任务')
  await button(d, '暂停').click()
  await both(p => button(p, '恢复').waitFor())
  await visible('已暂停')
  await capture('paused', '桌面端暂停后同步到 Web')
  await button(w, '恢复').click()
  await both(p => button(p, '暂停').waitFor())
  pass('Electron 暂停定时任务，Web 恢复，两端无需刷新即可同步')

  await click('资料库')
  await visible('上传文件进资料库')
  await capture('library', '资料库')
  await click(/^工作台布局方案/)
  await visible('工作日早上九点半提醒我检查试用反馈。')
  await both(p => p.getByRole('textbox').last().fill(sideDraft))
  // The animated glow follows the caret. Compare both drafts at rest, after focus leaves the composer.
  await both(p => p.getByRole('textbox').last().blur())
  await capture('thread', '侧对话与独立草稿')
  await click('发布看板 v1')
  await both(async p => {
    const frame = p.frameLocator('iframe')
    await frame.getByRole('button', { name: '检查连接' }).click()
    await frame.getByRole('status').filter({ hasText: '连接正常' }).waitFor()
  })
  await capture('mini', '小应用请求本地服务')
  pass('切换资料库和侧对话，两端小应用通过沙箱调用本地服务并收到成功响应')

  await both(p => p.getByTestId('sidebar-main-button').click())
  await click('设置')
  for (const [id, name] of Object.entries({
    assistant: '助手', model: '模型', connectors: '连接', sensors: '感知',
    skills: '技能', herdr: 'Herdr', privacy: '数据和隐私', proactive: '主动与通知',
  })) {
    await both(async p => {
      await tab(p, name).click()
      await p.getByRole('tabpanel', { name, exact: true }).waitFor()
      assert.equal(await tab(p, name).getAttribute('aria-selected'), 'true')
    })
    if (id === 'proactive') {
      await both(async p => {
        const control = notify(p)
        assert.equal(await control.getAttribute('aria-checked'), 'true')
        await control.click()
        assert.equal(await control.getAttribute('aria-checked'), 'false')
      })
    }
    await capture(id, '设置 · ' + name)
  }
  pass('打开全部 8 个设置页，关闭站内通知，检查开关状态')
  await both(p => tab(p, '助手').click())
  await both(p => p.getByText('深色', { exact: true }).first().click())
  await click('关闭')
  await both(p => p.locator('html.dark').waitFor())
  await both(p => p.getByRole('textbox').fill(draft))
  await click('收起侧栏')
  await capture('dark', '深色模式与收起侧栏')
  await both(async p => {
    await p.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
    await p.getByRole('combobox', { name: '搜索关键词' }).fill('工作台布局方案')
    await p.getByRole('option').filter({ hasText: '工作台布局方案' }).first().waitFor()
  })
  await capture('search', '全局搜索')
  await both(p => p.getByRole('option').filter({ hasText: '工作台布局方案' }).first().click())
  await both(p => p.getByRole('combobox', { name: '搜索关键词' }).waitFor({ state: 'hidden' }))
  await visible('工作日早上九点半提醒我检查试用反馈。')
  await both(async p => assert.equal(await p.getByRole('textbox').last().inputValue(), sideDraft))
  await both(p => p.getByTestId('sidebar-main-button').click())
  await both(async p => assert.equal(await p.getByRole('textbox').inputValue(), draft))
  await resize(780, 650)
  await capture('narrow', '窄窗口与主对话草稿')
  pass('快捷键搜索、结果跳转、主对话和侧对话草稿隔离及窄窗口布局')
}

async function checkSaved(page) {
  await page.getByText('试用准备', { exact: true }).first().waitFor()
  await page.locator('html.dark [data-sidebar-collapsed=true]').waitFor()
  assert.equal(await page.getByRole('textbox').inputValue(), draft)
  await button(page, '设置').click()
  await tab(page, '主动与通知').click()
  assert.equal(await notify(page).getAttribute('aria-checked'), 'false')
  await button(page, '关闭').click()
  await button(page, /^工作台布局方案/).click()
  await page.getByText('工作日早上九点半提醒我检查试用反馈。', { exact: true }).first().waitFor()
  assert.equal(await page.getByRole('textbox').last().inputValue(), sideDraft)
}

async function closeWeb() {
  await browser?.close()
  browser = w = undefined
  preview?.httpServer.closeAllConnections()
  await preview?.close()
  preview = undefined
}

async function restart() {
  await resize(1260, 860)
  await w.reload()
  await checkSaved(w)
  await closeWeb()
  await desktop.close()
  desktop = undefined
  const dir = join(profile, 'workbench')
  const files = fs.readdirSync(dir)
  assert.equal(files.length, 1)
  const saved = fs.readFileSync(join(dir, files[0]), 'utf8')
  assert.ok(!saved.includes('damiao.host-token') && !saved.includes(fs.readFileSync(join(env.DAMIAO_DIR, 'token'), 'utf8').trim()))
  assert.ok(!fs.existsSync(join(env.DAMIAO_DIR, 'daemon.lock')))
  provider = await localChat(env)
  await launchDesktop()
  await resize(1260, 860)
  await checkSaved(d)
  pass('退出后锁已释放，偏好中未保存令牌，重启恢复深色模式、侧栏、站内通知和两份草稿')
}

async function sendMessages() {
  // A restart changes the private daemon port. Start a fresh Web preview on the new port.
  await launchWeb()
  await resize(1260, 860)
  await both(p => p.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' }))
  await d.getByTestId('sidebar-main-button').click()
  await visible('试用准备')
  await button(w, '设置').click()
  await w.getByText('深色', { exact: true }).first().click()
  await button(w, '关闭').click()
  await button(w, '收起侧栏').click()
  for (const [page, side] of [[d, 'Electron'], [w, 'Web']]) {
    const { prompt, reply } = await provider.exercise(page, side)
    await visible(prompt)
    await visible(reply)
  }
  await both(p => p.getByTestId('main-composer').getByRole('textbox').blur())
  await capture('chat', '两端分别发送「干吧」并收到回复')
  pass('两端各发送一条消息，分别触发一次本地模拟模型请求，输入框清空，双方收到相同的对话记录')
}

async function run() {
  fs.mkdirSync(out, { recursive: true })
  fs.rmSync(join(out, 'results.json'), { force: true })
  fs.cpSync(join(root, 'apps/desktop/dist/app'), app, { recursive: true })
  await launchDesktop()
  await launchWeb()
  await workbench()
  await restart()
  await sendMessages()
  await closeWeb()
  await desktop.close()
  desktop = undefined
  assert.deepEqual(results.errors, [])
  for (const shot of results.screens) assert.ok(shot.percent < 1 && shot.mae < 1, shot.id + ' visual mismatch')
  fs.writeFileSync(join(out, 'results.json'), JSON.stringify(results, null, 2) + '\n')
  console.log('PASS', results.screens.length, 'screenshot pairs')
}

run().catch(error => {
  console.error(error)
  process.exitCode = 1
}).finally(async () => {
  await closeWeb()
  await desktop?.close()
  provider?.close()
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 })
})
