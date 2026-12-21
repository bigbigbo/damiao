import type { SourceId } from '@damiao/contracts'
import type { SettingsTab } from '../machines/workspaceMachine.js'

export type SettingsNavigation =
  | { readonly type: 'tabSelected'; readonly tab: SettingsTab }
  | { readonly type: 'connectorJump'; readonly tab: 'sensors' | 'connectors'; readonly connectorId?: SourceId }

export function selectSettingsNavigation(msg: SettingsNavigation) {
  return { tab: msg.tab, focusConnectorId: msg.type === 'connectorJump' ? msg.connectorId ?? null : null }
}

export function selectSettingsContent(open: boolean, hasToken: boolean, tab: SettingsTab) {
  const queriesEnabled = open && hasToken
  const activePanel = open && (hasToken || tab === 'model' || tab === 'proactive') ? tab : null
  return { queriesEnabled, activePanel }
}
