// Only the test runner imports this file. No test hooks ship with Damiao.
const { app, dialog } = require('electron')
const { pathToFileURL } = require('node:url')
const assert = require('node:assert/strict')
const { join } = require('node:path')

function fail(message) {
  console.error(message)
  app.exit(1)
}

async function checkTitlebar(window, fullscreen) {
  const changed = window.webContents.executeJavaScript(`new Promise(resolve => {
    const root = document.documentElement
    const check = () => {
      if (root.dataset.desktopFullscreen !== '${fullscreen}') return
      observer.disconnect()
      const drag = document.querySelector('.damiao-titlebar-drag')
      const title = document.querySelector('.damiao-topbar-title')
      const workspace = document.querySelector('.damiao-workspace')
      const timeline = document.querySelector('.damiao-timeline-scroll')
      const overlay = !!document.querySelector('[role="dialog"], [role="alertdialog"]')
      const fade = () => ({
        backdrop: getComputedStyle(workspace, '::before').display,
        content: getComputedStyle(timeline).maskImage !== 'none',
      })
      const desktopFade = fade()
      const platform = root.dataset.desktopTitlebar
      delete root.dataset.desktopTitlebar
      const webFade = fade()
      root.dataset.desktopTitlebar = platform
      resolve({
        overlay,
        platform,
        fullscreen: root.dataset.desktopFullscreen,
        inset: getComputedStyle(root).getPropertyValue('--damiao-titlebar-inset').trim(),
        drag: getComputedStyle(drag).getPropertyValue('app-region'),
        topbar: getComputedStyle(title.parentElement).getPropertyValue('app-region'),
        display: getComputedStyle(drag).display,
        title: getComputedStyle(title).getPropertyValue('app-region'),
        desktopFade,
        webFade,
      })
    }
    const observer = new MutationObserver(check)
    observer.observe(root, { attributes: true, attributeFilter: ['data-desktop-fullscreen'] })
    check()
  })`)
  if (window.isFullScreen() !== fullscreen) window.setFullScreen(fullscreen)
  const { overlay, ...state } = await changed
  const draggable = !fullscreen && !overlay
  assert.deepEqual(state, {
    platform: 'mac',
    fullscreen: String(fullscreen),
    inset: fullscreen ? '' : '1.5rem',
    drag: draggable ? 'drag' : 'none',
    topbar: draggable ? 'drag' : 'none',
    display: draggable ? 'block' : 'none',
    title: 'no-drag',
    desktopFade: { backdrop: fullscreen ? 'block' : 'none', content: !fullscreen },
    webFade: { backdrop: 'block', content: false },
  })
}

dialog.showErrorBox = (_, message) => fail(message)
app.once('browser-window-created', (_, window) => {
  const contents = window.webContents
  let checked = false
  contents.on('console-message', (event) => {
    if (event.level === 'error') console.error(event.message)
  })
  contents.session.webRequest.onCompleted({ urls: ['http://127.0.0.1/*'] }, async (response) => {
    if (checked || new URL(response.url).pathname !== '/v1/bootstrap' || response.statusCode !== 200) return
    checked = true
    try {
      const result = await contents.executeJavaScript(`({
        paired: !!localStorage.getItem('damiao.host-token') && !location.hash.includes('pair='),
        isolated: typeof process === 'undefined' && typeof require === 'undefined' && typeof ipcRenderer === 'undefined',
        mounted: !!document.querySelector('#root > *'),
        titlebar: document.documentElement.dataset.desktopTitlebar ?? null,
      })`)
      const mac = process.platform === 'darwin'
      assert.deepEqual(result, { paired: true, isolated: true, mounted: true, titlebar: mac ? 'mac' : null })
      if (mac) {
        await checkTitlebar(window, false)
        await checkTitlebar(window, true)
        await checkTitlebar(window, false)
        window.close()
        assert.equal(window.isVisible(), false)
        app.emit('activate')
        assert.ok(window.isVisible())
      }
      console.log('Electron workbench mounted, paired and bootstrapped in an isolated renderer.')
      app.quit()
    } catch (error) { fail(error) }
  })
})
import(pathToFileURL(join(process.cwd(), 'main.js')).href).catch(fail)
