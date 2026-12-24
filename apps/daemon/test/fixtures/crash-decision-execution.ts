import { ClientRequestId, DecisionId } from '@damiao/contracts'
import { Layer } from 'effect'
import { CapabilitySettings } from '../../src/contexts/brain/capabilities.js'
import { makeDecisionExecution } from '../../src/contexts/brain/decision-execution.js'
import { makeOnboardingProposalFiles } from '../../src/contexts/brain/onboarding-proposal-files.js'
import { createDaemon } from '../../src/edge/server.js'
import { AgentHomeConfigLock } from '../../src/platform/agent-home-config-lock.js'
import { DaemonConfig } from '../../src/platform/config.js'
import { SqliteStore } from '../../src/platform/sqlite-store.js'
import { TestClock } from 'effect/testing'
import { offlineHerdr } from './offline-herdr.js'

const [directory, id, requestId, crashStep] = process.argv.slice(2)
if (!directory || !id || !requestId || !crashStep) throw new Error('Expected crash fixture arguments')
const daemon = await createDaemon({
  config: Layer.succeed(DaemonConfig, { directory, token: 'a'.repeat(64) }),
  herdrGateway: offlineHerdr, connectors: { autoPoll: false }, clock: TestClock.layer(),
})
try {
  const store = await daemon.runtime.runPromise(SqliteStore)
  const lock = await daemon.runtime.runPromise(AgentHomeConfigLock)
  const files = makeOnboardingProposalFiles(directory, new CapabilitySettings(directory), lock)
  const execution = makeDecisionExecution(store, lock, {
    ...files,
    apply(decisionId, target, nonce) {
      const result = files.apply(decisionId, target, nonce)
      if (result && target.stepKey === crashStep) process.kill(process.pid, 'SIGKILL')
      return result
    },
  })
  await daemon.runtime.runPromise(execution.answer(DecisionId.make(id), {
    clientRequestId: ClientRequestId.make(requestId), expectedVersion: 1, status: 'approved',
    ...(crashStep === 'orchestration_md' || crashStep === 'herdr_skill' ? { answer: { enableHerdr: true } } : {}),
  }))
  throw new Error('Expected process to stop after the selected rename')
} finally { await daemon.stop() }
