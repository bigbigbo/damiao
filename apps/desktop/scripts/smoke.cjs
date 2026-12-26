// Only the test runner imports this file. No test hooks ship with Damiao.
const { app, dialog } = require('electron')
const { pathToFileURL } = require('node:url')
const assert = require('node:assert/strict')
const { join } = require('node:path')

function fail(message) {
  console.error(message)
  app.exit(1)
}
dialog.showErrorBox = (_, message) => fail(message)
app.once('browser-window-created', (_, window) => {
  const contents = window.webContents
  contents.on('console-message', (event) => {
    if (event.level === 'error') console.error(event.message)
  })
  contents.session.webRequest.onCompleted({ urls: ['http://127.0.0.1/*'] }, async (response) => {
    if (new URL(response.url).pathname !== '/v1/bootstrap' || response.statusCode !== 200) return
    try {
      const result = await contents.executeJavaScript(`({
        paired: !!localStorage.getItem('damiao.host-token') && !location.hash.includes('pair='),
        isolated: typeof process === 'undefined' && typeof require === 'undefined',
        mounted: !!document.querySelector('#root > *'),
      })`)
      assert.deepEqual(result, { paired: true, isolated: true, mounted: true })
      if (process.platform === 'darwin') {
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
