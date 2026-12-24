import type { useSchedules } from '../queries/hooks.js'
import type { ApiClient } from '../services/api.js'
import { ScheduleSection } from './ScheduleSection.js'

export function SchedulesView({ api, queriesEnabled, schedules, onStartReminder }: {
  readonly api: ApiClient
  readonly queriesEnabled: boolean
  readonly schedules: ReturnType<typeof useSchedules>
  readonly onStartReminder?: () => void
}) {
  return (
    <div data-testid="schedules-view" className="damiao-canvas-glow damiao-page-scroll min-h-0 min-w-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-3xl">
        {queriesEnabled ? <ScheduleSection api={api} schedules={schedules} onStartReminder={onStartReminder} /> : (
          <p role="status" className="text-sm text-[var(--damiao-text-secondary)]">正在读取定时任务…</p>
        )}
      </div>
    </div>
  )
}
