import type { ConnectorStatusSnapshot } from '@damiao/contracts'

export function isConnectorNotProbed(item: ConnectorStatusSnapshot): boolean {
  return item.config.enabled && item.health.status === 'unconfigured' && item.health.checkedAt === null
}
