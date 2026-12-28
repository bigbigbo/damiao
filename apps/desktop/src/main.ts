import { fork } from 'node:child_process'
import { join, resolve } from 'node:path'
import { app, BrowserWindow, dialog, Menu, nativeTheme, shell } from 'electron'
import { attachPreferences } from './preferences.js'
import { canAccess, externalURL, workbenchURL } from './policy.js'

function workbench(url: URL) {
  const { origin } = url
  const window = new BrowserWindow({
    title: 'Damiao',
    width: 1260, height: 860, minWidth: 720, minHeight: 500,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#161514' : '#f6f9ff',
    show: false,
    ...(process.platform === 'darwin' && {
      titleBarStyle: 'hidden',
      trafficLightPosition: { x: 16, y: 12 },
    }),
    webPreferences: {
      sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false,
      // Each launch has a fresh origin. Do not leave bearer tokens in the disk cache.
      partition: 'damiao',
      preload: join(import.meta.dirname, 'preload.cjs'),
    },
  })
  const contents = window.webContents
  if (process.platform === 'darwin') {
    contents.ipc.on('damiao:titlebar', (event) => {
      const frame = event.senderFrame
      const trusted = event.sender === contents && frame === contents.mainFrame && URL.parse(frame.url)?.origin === origin
      event.returnValue = trusted ? window.isFullScreen() : null
    })
    window.on('enter-full-screen', () => contents.send('damiao:titlebar', true))
    window.on('leave-full-screen', () => contents.send('damiao:titlebar', false))
  }
  const agentHome = resolve(app.getPath('home'), process.env.DAMIAO_DIR || '.damiao')
  attachPreferences(contents, origin, app.getPath('userData'), agentHome)
  const session = contents.session
  session.setPermissionCheckHandler((sender, permission, source) =>
    sender === contents && canAccess(permission, source, origin))
  session.setPermissionRequestHandler((sender, permission, respond, details) =>
    respond(sender === contents && details.isMainFrame && canAccess(permission, details.requestingUrl, origin)))

  // OAuth and links leave the app. No remote document gets a desktop window.
  contents.setWindowOpenHandler(({ url }) => {
    const target = externalURL(url, origin)
    if (target) void shell.openExternal(target).catch(() => dialog.showErrorBox('Damiao', '无法打开系统浏览器。'))
    return { action: 'deny' }
  })
  contents.on('will-navigate', (event) => {
    if (URL.parse(event.url)?.origin !== origin) event.preventDefault()
  })
  contents.on('will-redirect', (event) => {
    if (event.isMainFrame && URL.parse(event.url)?.origin !== origin) event.preventDefault()
  })
  window.on('page-title-updated', (event) => event.preventDefault())
  window.once('ready-to-show', () => window.show())
  return window
}

function start() {
  let window: BrowserWindow | undefined
  let quitting = false
  const show = () => {
    if (!window || window.isDestroyed() || quitting) return
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
  }
  app.on('activate', show)
  app.on('second-instance', show)
  const mac = process.platform === 'darwin'
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(mac ? [{ role: 'appMenu' as const }] : []),
    { role: 'fileMenu' }, { role: 'editMenu' },
    { label: '视图', submenu: [
      { label: '显示大喵', click: show, accelerator: 'CmdOrCtrl+Shift+D' },
      { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
      { type: 'separator' }, { role: 'togglefullscreen' },
    ] },
    { role: 'windowMenu' },
  ]))

  const root = import.meta.dirname
  const child = fork(join(root, 'daemon/daemon.mjs'), [], {
    execPath: process.execPath, execArgv: [],
    cwd: app.getPath('home'),
    env: {
      ...process.env, NODE_ENV: 'production', ELECTRON_RUN_AS_NODE: '1',
      DAMIAO_WEB_ROOT: join(root, 'web'),
    },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  })
  function fail(message: string) {
    if (quitting) return
    window?.destroy()
    dialog.showErrorBox('Damiao', message)
    app.quit()
  }
  // Only stop our child. A running CLI owns its own lock and must never be killed.
  app.on('before-quit', (event) => {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return
    event.preventDefault()
    if (quitting) return
    quitting = true
    // Let beforeunload persist drafts and close the SSE streams before the daemon exits.
    const stop = () => { if (child.connected) child.disconnect() }
    if (window && !window.isDestroyed()) {
      window.once('closed', stop)
      window.close()
    } else stop()
    AbortSignal.timeout(10_000).addEventListener('abort', () => child.kill('SIGKILL'))
  })
  child.once('exit', () => {
    if (quitting) app.quit()
    else fail(window ? '大喵后台服务意外退出，请重新启动。'
      : '大喵后台服务启动失败。如果已通过 CLI 启动，请先停止使用同一数据目录的 daemon。')
  })
  child.on('error', () => fail('无法启动大喵后台服务。'))
  AbortSignal.timeout(45_000).addEventListener('abort', () => {
    if (!window) fail('启动超时，请检查本地数据目录和权限。')
  })
  child.once('message', (message) => {
    if (quitting) return
    const url = workbenchURL(message)
    if (!url) return fail('大喵后台服务返回了无效的启动信息。')
    window = workbench(url)
    const current = window
    current.on('close', (event) => {
      if (mac && !quitting) {
        event.preventDefault()
        current.hide()
      }
    })
    current.webContents.on('render-process-gone', () => fail('工作台意外退出，请重启大喵。'))
    void current.loadURL(url.href).catch(() => fail('无法打开本地工作台，请重启大喵。'))
  })
}

if (!app.requestSingleInstanceLock()) app.quit()
else void app.whenReady().then(start)
