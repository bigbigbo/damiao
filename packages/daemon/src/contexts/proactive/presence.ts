import { proactiveComposingLeaseMs, type ProactivePresenceInput } from '@damiao/contracts'

export function createProactivePresence() {
  const windows = new Map<string, { seq: number; composingUntil: number }>()
  const maxWindows = 256
  let lastInteractionAt = 0
  let overflowUntil = 0
  let streamCount = 0

  return {
    report(input: ProactivePresenceInput, nowMs: number): void {
      const previous = windows.get(input.windowId)
      if (previous && input.seq <= previous.seq) return
      if (!previous && windows.size >= maxWindows) {
        const oldest = windows.keys().next().value
        if (oldest !== undefined) {
          overflowUntil = Math.max(overflowUntil, windows.get(oldest)!.composingUntil)
          windows.delete(oldest)
        }
      }

      windows.delete(input.windowId)
      windows.set(input.windowId, {
        seq: input.seq,
        composingUntil: input.composing === undefined
          ? previous?.composingUntil ?? 0
          : input.composing ? nowMs + proactiveComposingLeaseMs : 0,
      })
      if (input.interacted) lastInteractionAt = Math.max(lastInteractionAt, nowMs)
    },

    snapshot(nowMs: number): { composingUntil: number; lastInteractionAt: number } {
      let composingUntil = overflowUntil > nowMs ? overflowUntil : 0
      for (const window of windows.values()) {
        if (window.composingUntil > nowMs) composingUntil = Math.max(composingUntil, window.composingUntil)
      }
      return { composingUntil, lastInteractionAt }
    },

    openStream(): () => void {
      streamCount += 1
      let closed = false
      return () => {
        if (closed) return
        closed = true
        streamCount -= 1
        if (streamCount === 0) {
          // Retain sequence watermarks so a delayed report can't revive a lease.
          for (const window of windows.values()) window.composingUntil = 0
          overflowUntil = 0
        }
      }
    },

    hasStreams(): boolean {
      return streamCount > 0
    },
  }
}
