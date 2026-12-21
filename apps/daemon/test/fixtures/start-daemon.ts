import { startDaemon } from '../../src/edge/server.js'
import { offlineHerdr } from './offline-herdr.js'

export function startTestDaemon(options?: Parameters<typeof startDaemon>[0]) {
  return startDaemon({ herdrGateway: offlineHerdr, ...options })
}
