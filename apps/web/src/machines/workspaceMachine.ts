import type { MessageId, SourceId } from '@damiao/contracts'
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
  readonly settingsConnectorFocus: SourceId | null
  readonly hiddenCapabilitySuggestions: ReadonlySet<MessageId>
  readonly sidebarCollapsed: boolean
  readonly mobileSidebarOpen: boolean
}

export type WorkspaceEvent =
  | { readonly type: 'TOGGLE_SIDEBAR' }
  | { readonly type: 'OPEN_MOBILE_SIDEBAR' | 'CLOSE_MOBILE_SIDEBAR' }
  | { readonly type: 'OPEN_SETTINGS'; readonly tab?: SettingsTab; readonly focusConnectorId?: SourceId | null }
  | { readonly type: 'SELECT_SETTINGS_TAB'; readonly tab: SettingsTab; readonly focusConnectorId?: SourceId | null }
  | { readonly type: 'HIDE_CAPABILITY_SUGGESTION'; readonly messageId: MessageId }
  | { readonly type: 'CLEAR_CAPABILITY_SUGGESTIONS' }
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
    settingsConnectorFocus: null,
    hiddenCapabilitySuggestions: new Set<MessageId>(),
    sidebarCollapsed: input?.sidebarCollapsed ?? false,
    mobileSidebarOpen: false,
  }),
  on: {
    TOGGLE_SIDEBAR: { actions: assign({ sidebarCollapsed: ({ context }) => !context.sidebarCollapsed }) },
    OPEN_MOBILE_SIDEBAR: { actions: assign({ mobileSidebarOpen: true }) },
    CLOSE_MOBILE_SIDEBAR: { actions: assign({ mobileSidebarOpen: false }) },
    HIDE_CAPABILITY_SUGGESTION: {
      actions: assign({ hiddenCapabilitySuggestions: ({ context, event }) =>
        new Set([...context.hiddenCapabilitySuggestions, event.messageId]) }),
    },
    CLEAR_CAPABILITY_SUGGESTIONS: { actions: assign({ hiddenCapabilitySuggestions: () => new Set<MessageId>() }) },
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
                settingsConnectorFocus: ({ event }) => event.focusConnectorId ?? null,
              }),
            },
          },
        },
        settingsModal: {
          on: {
            CLOSE_OVERLAY: { target: 'none', actions: assign({ settingsConnectorFocus: null }) },
            SELECT_SETTINGS_TAB: {
              actions: assign({
                settingsTab: ({ event }) => event.tab,
                settingsConnectorFocus: ({ event }) => event.focusConnectorId ?? null,
              }),
            },
            OPEN_SETTINGS: {
              actions: assign({
                settingsTab: ({ context, event }) => event.tab ?? context.settingsTab,
                settingsConnectorFocus: ({ event }) => event.focusConnectorId ?? null,
              }),
            },
          },
        },
      },
    },
  },
})
