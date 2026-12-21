import { assign, setup } from 'xstate'

export type SettingsTab =
  | 'soul'
  | 'model'
  | 'connectors'
  | 'sensors'
  | 'skills'
  | 'herdr'
  | 'proactive'
  | 'privacy'

export interface WorkspaceContext {
  readonly settingsTab: SettingsTab
  readonly sidebarCollapsed: boolean
  readonly mobileSidebarOpen: boolean
}

export type WorkspaceEvent =
  | { readonly type: 'TOGGLE_SIDEBAR' }
  | { readonly type: 'OPEN_MOBILE_SIDEBAR' | 'CLOSE_MOBILE_SIDEBAR' }
  | { readonly type: 'OPEN_SETTINGS'; readonly tab?: SettingsTab }
  | { readonly type: 'SELECT_SETTINGS_TAB'; readonly tab: SettingsTab }
  | { readonly type: 'CLOSE_OVERLAY' }

export const workspaceMachine = setup({
  types: {
    context: {} as WorkspaceContext,
    events: {} as WorkspaceEvent,
    input: {} as { readonly sidebarCollapsed: boolean } | undefined,
  },
}).createMachine({
  id: 'workspace',
  initial: 'overlay',
  context: ({ input }) => ({
    settingsTab: 'model',
    sidebarCollapsed: input?.sidebarCollapsed ?? false,
    mobileSidebarOpen: false,
  }),
  on: {
    TOGGLE_SIDEBAR: { actions: assign({ sidebarCollapsed: ({ context }) => !context.sidebarCollapsed }) },
    OPEN_MOBILE_SIDEBAR: { actions: assign({ mobileSidebarOpen: true }) },
    CLOSE_MOBILE_SIDEBAR: { actions: assign({ mobileSidebarOpen: false }) },
  },
  states: {
    overlay: {
      initial: 'none',
      states: {
        none: {
          on: {
            OPEN_SETTINGS: {
              target: 'settingsModal',
              actions: assign({
                settingsTab: ({ context, event }) => event.tab ?? context.settingsTab,
              }),
            },
          },
        },
        settingsModal: {
          on: {
            CLOSE_OVERLAY: 'none',
            SELECT_SETTINGS_TAB: {
              actions: assign({
                settingsTab: ({ event }) => event.tab,
              }),
            },
            OPEN_SETTINGS: {
              actions: assign({
                settingsTab: ({ context, event }) => event.tab ?? context.settingsTab,
              }),
            },
          },
        },
      },
    },
  },
})
