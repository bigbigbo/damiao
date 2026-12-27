import { ipcRenderer } from 'electron'

// This isolated script runs before the theme initializer and the Web app.
// No Electron API or preference bridge is exposed to page scripts.
if (process.isMainFrame) {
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
