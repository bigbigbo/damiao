import type { CapabilitySuggestionRef, SourceId } from '@damiao/contracts'
import type { SettingsTab } from '../machines/workspaceMachine.js'

export type SettingsNavigation =
  | { readonly type: 'tabSelected'; readonly tab: SettingsTab }
  | { readonly type: 'connectorJump'; readonly tab: 'sensors' | 'connectors'; readonly connectorId?: SourceId }
  | { readonly type: 'capabilitySuggestion'; readonly tab: CapabilitySuggestionRef['targetTab']; readonly focusConnectorId?: SourceId }

export function selectSettingsNavigation(msg: SettingsNavigation) {
  const focusConnectorId = msg.type === 'connectorJump' ? msg.connectorId
    : msg.type === 'capabilitySuggestion' && msg.tab === 'connectors' ? msg.focusConnectorId : undefined
  return { tab: msg.tab, focusConnectorId: focusConnectorId ?? null }
}

export function selectSettingsContent(open: boolean, hasToken: boolean, tab: SettingsTab) {
  const queriesEnabled = open && hasToken
  const activePanel = open && (hasToken || tab === 'model' || tab === 'proactive') ? tab : null
  return { queriesEnabled, activePanel }
}
