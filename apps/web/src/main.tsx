import { QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App.js'
import { GlassSurfaceProvider } from './components/liquid-glass/glass-surface.js'
import { createWorkspaceQueryClient } from './queries/client.js'
import { createWorkspaceRouter } from './router.js'
import { initChatFontSize } from './services/chatFontSize.js'
import { initTheme } from './services/theme.js'
import { initializeHostCredentials } from './services/host-credentials.js'
import './styles/index.css'

initTheme()
initChatFontSize()
initializeHostCredentials()

const queryClient = createWorkspaceQueryClient()

const rootElement = document.getElementById('root')
if (rootElement) {
  const router = createWorkspaceRouter(App)
  createRoot(rootElement).render(
    <StrictMode>
      <GlassSurfaceProvider surface="hybrid">
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </GlassSurfaceProvider>
    </StrictMode>,
  )
}
