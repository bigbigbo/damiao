import {
  createBrowserHistory,
  createRootRoute,
  createRoute,
  createRouter,
  redirect,
  type RouteComponent,
  type RouterHistory,
  type RouterState,
} from '@tanstack/react-router'

const threadPath = '/threads/$threadId'
const focusPath = '/focus'
const schedulesPath = '/schedules'
const libraryPath = '/library'
const appPath = '/apps/$appId'

export type WorkspaceCanvas =
  | { readonly layout: 'mainOnly'; readonly aroundSeq?: number }
  | { readonly layout: 'focusView' }
  | { readonly layout: 'schedulesView' }
  | { readonly layout: 'focusedThread'; readonly threadId: string; readonly aroundSeq?: number }
  | { readonly layout: 'libraryView'; readonly assetId: string | null }
  | { readonly layout: 'miniAppFull' | 'mainWithMiniApp'; readonly appId: string }

export type WorkspaceLayoutState = WorkspaceCanvas['layout']

function conversationAnchor({ aroundSeq }: Record<string, unknown>): { aroundSeq?: number } {
  return typeof aroundSeq === 'number' && Number.isSafeInteger(aroundSeq) && aroundSeq > 0
    ? { aroundSeq }
    : {}
}

export function getWorkspaceCanvas(state: RouterState): WorkspaceCanvas {
  const match = state.matches.at(-1)
  switch (match?.routeId) {
    case threadPath:
      return { layout: 'focusedThread', threadId: match.params.threadId, ...conversationAnchor(match.search) }
    case focusPath:
      return { layout: 'focusView' }
    case schedulesPath:
      return { layout: 'schedulesView' }
    case libraryPath:
      return { layout: 'libraryView', assetId: match.search.assetId ?? null }
    case appPath:
      return { layout: match.search.split === 1 ? 'mainWithMiniApp' : 'miniAppFull', appId: match.params.appId }
    default:
      return { layout: 'mainOnly', ...conversationAnchor(match?.search ?? {}) }
  }
}

export function createWorkspaceRouter(component: RouteComponent, history: RouterHistory = createBrowserHistory()) {
  const root = createRootRoute({ component })
  const main = createRoute({ getParentRoute: () => root, path: '/', validateSearch: conversationAnchor })
  const thread = createRoute({ getParentRoute: () => root, path: threadPath, validateSearch: conversationAnchor })
  const focus = createRoute({ getParentRoute: () => root, path: focusPath })
  const schedules = createRoute({ getParentRoute: () => root, path: schedulesPath })
  const library = createRoute({
    getParentRoute: () => root,
    path: libraryPath,
    validateSearch: (search: Record<string, unknown>): { assetId?: string } =>
      typeof search.assetId === 'string' && search.assetId.trim() ? { assetId: search.assetId.trim() } : {},
  })
  const app = createRoute({
    getParentRoute: () => root,
    path: appPath,
    validateSearch: (search: Record<string, unknown>): { split?: 1 } => search.split === 1 ? { split: 1 } : {},
  })
  const fallback = createRoute({
    getParentRoute: () => root,
    path: '$',
    beforeLoad: () => { throw redirect({ to: '/', replace: true }) },
  })

  return createRouter({ history, routeTree: root.addChildren([main, thread, focus, schedules, library, app, fallback]) })
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createWorkspaceRouter>
  }
}
