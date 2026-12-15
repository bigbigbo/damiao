import type { Message } from '@damiao/contracts'
import { useCallback, useEffect, useRef, useState } from 'react'

export const DEFAULT_SCROLL_TO_LATEST_THRESHOLD_PX = 160

export interface UseTimelineScrollOptions {
  readonly laneKey: string
  readonly messages: ReadonlyArray<Pick<Message, 'seq' | 'role'>>
  readonly streamingCount: number
  readonly thresholdPx?: number
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export function getDistanceFromBottom(element: Pick<HTMLElement, 'scrollHeight' | 'scrollTop' | 'clientHeight'>): number {
  return Math.max(0, element.scrollHeight - element.scrollTop - element.clientHeight)
}

export function useTimelineScroll({
  laneKey,
  messages,
  streamingCount,
  thresholdPx = DEFAULT_SCROLL_TO_LATEST_THRESHOLD_PX,
}: UseTimelineScrollOptions) {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  const lastLaneKeyRef = useRef<string>(laneKey)
  const lastSeqRef = useRef<number>(0)
  const lastStreamingCountRef = useRef<number>(streamingCount)
  const isScrolledUpRef = useRef<boolean>(false)
  const jumpingToBottomRef = useRef<boolean>(false)
  const jumpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastScrollTopRef = useRef<number>(0)

  const [showJumpButton, setShowJumpButton] = useState(false)
  const [unreadCount, setUnreadCount] = useState(0)

  const clearJumpTimer = useCallback(() => {
    if (jumpTimerRef.current !== null) {
      clearTimeout(jumpTimerRef.current)
      jumpTimerRef.current = null
    }
  }, [])

  const syncScrollState = useCallback(() => {
    const element = scrollRef.current
    if (!element) return

    const currentTop = element.scrollTop
    const distance = getDistanceFromBottom(element)
    const scrolledUp = distance > thresholdPx

    if (jumpingToBottomRef.current) {
      const userScrolledUp = currentTop < lastScrollTopRef.current - 8
      lastScrollTopRef.current = currentTop
      if (!scrolledUp) {
        jumpingToBottomRef.current = false
        clearJumpTimer()
        isScrolledUpRef.current = false
        setShowJumpButton(false)
        setUnreadCount(0)
        return
      }
      if (!userScrolledUp) {
        return
      }
      jumpingToBottomRef.current = false
      clearJumpTimer()
    }

    lastScrollTopRef.current = currentTop
    isScrolledUpRef.current = scrolledUp
    setShowJumpButton(scrolledUp)
    if (!scrolledUp) {
      setUnreadCount(0)
    }
  }, [clearJumpTimer, thresholdPx])

  const performScrollToBottom = useCallback((behavior: ScrollBehavior, trackSmoothJump: boolean) => {
    const resolvedBehavior: ScrollBehavior = behavior === 'smooth' && prefersReducedMotion() ? 'auto' : behavior
    const element = scrollRef.current

    clearJumpTimer()
    isScrolledUpRef.current = false
    setShowJumpButton(false)
    setUnreadCount(0)

    if (trackSmoothJump && resolvedBehavior === 'smooth' && element) {
      jumpingToBottomRef.current = true
      lastScrollTopRef.current = element.scrollTop
      jumpTimerRef.current = setTimeout(() => {
        jumpingToBottomRef.current = false
        jumpTimerRef.current = null
        syncScrollState()
      }, 700)
    } else {
      jumpingToBottomRef.current = false
    }

    if (element && typeof element.scrollTo === 'function') {
      element.scrollTo({ top: element.scrollHeight, behavior: resolvedBehavior })
      return
    }
    if (element) {
      element.scrollTop = element.scrollHeight
    }
    bottomRef.current?.scrollIntoView?.({ behavior: resolvedBehavior, block: 'end' })
  }, [clearJumpTimer, syncScrollState])

  const scrollToLatest = useCallback((behavior: ScrollBehavior = 'smooth') => {
    performScrollToBottom(behavior, true)
  }, [performScrollToBottom])

  useEffect(() => clearJumpTimer, [clearJumpTimer])

  const latestSeq = messages.at(-1)?.seq ?? 0
  const latestRole = messages.at(-1)?.role

  useEffect(() => {
    if (lastLaneKeyRef.current !== laneKey) {
      lastLaneKeyRef.current = laneKey
      lastSeqRef.current = 0
      lastStreamingCountRef.current = streamingCount
      isScrolledUpRef.current = false
      jumpingToBottomRef.current = false
      clearJumpTimer()
      setShowJumpButton(false)
      setUnreadCount(0)
    }

    const previousSeq = lastSeqRef.current
    if (latestSeq > previousSeq) {
      const isInitial = previousSeq === 0
      const latestIsUser = latestRole === 'user'

      if (isInitial || latestIsUser || !isScrolledUpRef.current) {
        performScrollToBottom(isInitial ? 'auto' : 'smooth', !isInitial)
      } else {
        const addedCount = messages.filter((message) => message.seq > previousSeq && message.role !== 'user').length
        setUnreadCount((current) => current + Math.max(1, addedCount))
        setShowJumpButton(true)
      }
      lastSeqRef.current = latestSeq
    } else if (streamingCount > lastStreamingCountRef.current && !isScrolledUpRef.current) {
      performScrollToBottom('smooth', true)
    }

    lastStreamingCountRef.current = streamingCount
  }, [clearJumpTimer, laneKey, latestRole, latestSeq, messages, performScrollToBottom, streamingCount])

  useEffect(() => {
    const scrollElement = scrollRef.current
    const contentElement = contentRef.current
    if (!scrollElement || typeof ResizeObserver === 'undefined') return

    const observer = new ResizeObserver(() => {
      syncScrollState()
    })
    observer.observe(scrollElement)
    if (contentElement) observer.observe(contentElement)
    return () => observer.disconnect()
  }, [laneKey, syncScrollState])

  return {
    scrollRef,
    contentRef,
    bottomRef,
    showJumpButton,
    unreadCount,
    handleScroll: syncScrollState,
    scrollToLatest,
  }
}
