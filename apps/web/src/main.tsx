import { QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App.js'
import { createWorkspaceQueryClient } from './queries/client.js'
import { createWorkspaceRouter } from './router.js'
import { initTheme } from './services/theme.js'
import './styles/index.css'

initTheme()

const queryClient = createWorkspaceQueryClient()

const rootElement = document.getElementById('root')
if (rootElement) {
  const router = createWorkspaceRouter(App)
  createRoot(rootElement).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </StrictMode>,
  )
}
