import { ipcRenderer } from 'electron'

// This isolated script runs before the theme initializer and the Web app.
// No Electron API or IPC bridge is exposed to page scripts.
if (process.isMainFrame) {
  if (process.platform === 'darwin') {
    const initialFullscreen: unknown = ipcRenderer.sendSync('damiao:titlebar')
    if (typeof initialFullscreen === 'boolean') {
      let fullscreen = initialFullscreen
      const updateTitlebar = () => {
        const root = document.documentElement
        if (!root) return
        root.dataset.desktopTitlebar = 'mac'
        root.dataset.desktopFullscreen = String(fullscreen)
      }
      if (document.documentElement) updateTitlebar()
      else {
        const observer = new MutationObserver(() => {
          if (!document.documentElement) return
          observer.disconnect()
          updateTitlebar()
        })
        observer.observe(document, { childList: true })
      }
      ipcRenderer.on('damiao:titlebar', (_, state: unknown) => {
        if (typeof state !== 'boolean') return
        fullscreen = state
        updateTitlebar()
      })
    }
  }

  const snapshot: { keys: string; values: Record<string, string> } | null =
    ipcRenderer.sendSync('damiao:preferences', 'restore')
  if (snapshot) {
    const allowed = new RegExp(snapshot.keys)
    for (const [key, value] of Object.entries(snapshot.values)) localStorage.setItem(key, value)
    const save = () => {
      const values: Record<string, string> = {}
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i)
        if (key && allowed.test(key)) values[key] = localStorage.getItem(key)!
      }
      // A normal window.close() waits for this final write before tearing down IPC.
      ipcRenderer.sendSync('damiao:preferences', 'save', values)
    }
    window.addEventListener('beforeunload', save)
    document.addEventListener('visibilitychange', () => { if (document.hidden) save() })
  }
}
