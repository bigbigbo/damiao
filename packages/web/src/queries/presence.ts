/** How often the page says it is still open when nothing happens. */
export const PRESENCE_HEARTBEAT_MS = 60_000
/** At most one interaction report per this window; the first one in a window always goes out at once. */
export const PRESENCE_INTERACTION_MS = 2_000

export interface PresenceReport {
  readonly visible: boolean
  readonly lastInteractionAt: string | null
}

export interface PresenceTracker {
  /** The user typed or clicked: reported on the leading edge, whatever the heartbeat just sent. */
  readonly interaction: () => void
  /** The page became visible or hidden. */
  readonly visibility: () => void
  /** The periodic "still here"; it never holds back the next interaction. */
  readonly heartbeat: () => void
}

/**
 * Presence reports for the daemon. Interactions and the heartbeat are throttled apart: the quiet spell after a turn is
 * cancelled by the user typing, so a keydown right after a heartbeat must still reach the daemon within seconds.
 */
export function createPresenceTracker(options: {
  readonly send: (report: PresenceReport) => void
  readonly isVisible: () => boolean
  readonly now?: () => number
}): PresenceTracker {
  const now = options.now ?? Date.now
  let lastInteractionAt = new Date(now()).toISOString()
  let lastInteractionReportMs = Number.NEGATIVE_INFINITY
  const send = () => {
    const visible = options.isVisible()
    options.send({ visible, lastInteractionAt: visible ? lastInteractionAt : null })
  }
  return {
    interaction() {
      const at = now()
      lastInteractionAt = new Date(at).toISOString()
      if (at - lastInteractionReportMs < PRESENCE_INTERACTION_MS) return
      lastInteractionReportMs = at
      send()
    },
    visibility() {
      if (options.isVisible()) lastInteractionAt = new Date(now()).toISOString()
      send()
    },
    heartbeat: send,
  }
}
