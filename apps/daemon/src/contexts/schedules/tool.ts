import { createHash } from 'node:crypto'
import { ClientRequestId, ScheduleToolInput, ScheduleToolParameters, type JsonValue, type Message } from '@damiao/contracts'
import { Effect, Schema } from 'effect'
import type { Schedules } from './infra.js'
import type { BrainTool } from '../brain/domain.js'
import { turnActionContext } from '../conversation/action-receipts.js'

const decode = Schema.decodeUnknownSync(ScheduleToolInput, { onExcessProperty: 'error' })

export function scheduleTool(service: Schedules['Service'], origin: Message, accepting: () => boolean, canMutate = true): BrainTool {
  const receipts = new Map<string, JsonValue>()
  return {
    name: 'schedule', parameters: ScheduleToolParameters,
    description: 'Manage time agreements only at the user’s request. Use reminder with messageText for zero-inference reminders, or readonly_query with queryPrompt for tasks run by an agent with local tools and connectors. Carry over the task and relevant details from the conversation. Confirm the date or recurrence, time, timezone and any needed anchor. Rules: once with offset ISO at, daily or weekdays with HH:MM time, weekly with HH:MM and ISO weekday 1 through 7. For every N weeks set intervalWeeks (1 through 12, 2 for biweekly) and, when greater than 1, anchorDate (YYYY-MM-DD of a triggering week in that timezone). Use list before picking an ID. Confirm success with the exact next fire time, timezone and task.',
    async execute(input, signal) {
      signal?.throwIfAborted()
      if (!accepting()) throw new Error('当前对话已结束')
      const action = decode(input)
      if (action.action === 'list') return await Effect.runPromise(service.list(), { signal }) as unknown as JsonValue
      if (!canMutate) throw new Error('创建或修改时间约定需要用户指示。')
      const payload = JSON.stringify(action)
      if (receipts.has(payload)) return receipts.get(payload)!
      const key = createHash('sha256').update(payload).digest('hex')
      const clientRequestId = ClientRequestId.make(`schedule:${origin.id}:${action.action === 'create' ? 'create' : key}`)
      if (action.action === 'create') {
        const { action: _action, ...definition } = action
        const result = await Effect.runPromise(service.create({ ...definition, originMessageId: origin.id, clientRequestId, expectedVersion: 0 },
          turnActionContext(origin.id, 'schedule_created', definition)), { signal })
        return result as unknown as JsonValue
      }
      const current = await Effect.runPromise(service.get(action.id), { signal })
      if (!accepting()) throw new Error('当前对话已结束')
      const command = { clientRequestId, expectedVersion: current.version }
      const updated = await Effect.runPromise(action.action === 'update'
        ? service.update(action.id, { ...action.patch, ...command }) : service.change(action.id, action.action, command), { signal }) as unknown as JsonValue
      receipts.set(payload, updated)
      return updated
    },
  }
}
