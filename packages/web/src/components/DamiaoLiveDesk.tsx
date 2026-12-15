import { defaultAssistantName, type LiveActivitySnapshot } from '@damiao/contracts'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  DAMIAO_SCENES,
  deriveDamiaoScene,
  type DamiaoSceneId,
} from '../services/damiaoScene.js'
import type { DamiaoMood } from '../services/assistantMood.js'
import { cn } from './ui/cn.js'

type MediaLoadState = 'loading' | 'ready' | 'failed'

interface VisualLayer {
  readonly sceneId: DamiaoSceneId
  readonly kind: 'video' | 'poster'
}

const CROSSFADE_DURATION_MS = 320

function readMediaMatch(query: string, fallback: boolean): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return fallback
  return window.matchMedia(query).matches
}

export interface DamiaoLiveDeskProps {
  readonly assistantName?: string
  readonly mood: DamiaoMood
  readonly streamingStepLabel?: string | null
  readonly liveActivity?: LiveActivitySnapshot | null
  readonly unreadTotal?: number
  readonly collapsed?: boolean
  readonly mobile?: boolean
  readonly onOpenLedger?: () => void
}

export function DamiaoLiveDesk({
  assistantName = defaultAssistantName,
  mood,
  streamingStepLabel = null,
  liveActivity = null,
  unreadTotal = 0,
  collapsed = false,
  mobile = false,
  onOpenLedger,
}: DamiaoLiveDeskProps) {
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [reducedMotion, setReducedMotion] = useState(() =>
    readMediaMatch('(prefers-reduced-motion: reduce)', false),
  )
  const [isDesktopViewport, setIsDesktopViewport] = useState(() =>
    readMediaMatch('(min-width: 768px)', true),
  )
  const [posterState, setPosterState] = useState<Partial<Record<DamiaoSceneId, MediaLoadState>>>({})
  const [videoState, setVideoState] = useState<Partial<Record<DamiaoSceneId, MediaLoadState>>>({})
  const [departingVisual, setDepartingVisual] = useState<VisualLayer | null>(null)
  const crossfadeTimerRef = useRef<number | null>(null)

  useEffect(() => {
    if (typeof window === 'undefined') return
    const timer = window.setInterval(() => setNowMs(Date.now()), 15_000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const reducedQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
    const desktopQuery = window.matchMedia('(min-width: 768px)')
    const syncReduced = () => setReducedMotion(reducedQuery.matches)
    const syncDesktop = () => setIsDesktopViewport(desktopQuery.matches)
    syncReduced()
    syncDesktop()
    reducedQuery.addEventListener('change', syncReduced)
    desktopQuery.addEventListener('change', syncDesktop)
    return () => {
      reducedQuery.removeEventListener('change', syncReduced)
      desktopQuery.removeEventListener('change', syncDesktop)
    }
  }, [])

  useEffect(() => {
    return () => {
      if (typeof window !== 'undefined') {
        if (crossfadeTimerRef.current !== null) window.clearTimeout(crossfadeTimerRef.current)
      }
    }
  }, [])

  const scene = useMemo(
    () => deriveDamiaoScene({
      mood,
      streamingStepLabel,
      liveActivity,
      nowMs,
      unreadTotal,
    }),
    [mood, streamingStepLabel, liveActivity, nowMs, unreadTotal],
  )

  const activeSceneId = scene.id
  const canMountVideo = !reducedMotion && (mobile || isDesktopViewport)
  const currentPosterState = posterState[activeSceneId] ?? 'loading'
  const currentVideoState = videoState[activeSceneId] ?? 'loading'
  const showVideo = canMountVideo && currentVideoState === 'ready'
  const showCurrentPoster = currentPosterState === 'ready'

  const [prevSceneId, setPrevSceneId] = useState<DamiaoSceneId>(activeSceneId)
  if (prevSceneId !== activeSceneId) {
    setPrevSceneId(activeSceneId)
    const prevKind: 'video' | 'poster' | null =
      canMountVideo && videoState[prevSceneId] === 'ready'
        ? 'video'
        : posterState[prevSceneId] === 'ready'
          ? 'poster'
          : null
    if (prevKind) {
      setDepartingVisual({ sceneId: prevSceneId, kind: prevKind })
    } else if (departingVisual && departingVisual.sceneId === activeSceneId) {
      setDepartingVisual(null)
    }
  }

  const activeVisualKind: 'video' | 'poster' | null = showVideo
    ? 'video'
    : showCurrentPoster
      ? 'poster'
      : null

  // Keep departing layer underneath until the new layer finishes its 300ms opacity transition
  useEffect(() => {
    if (crossfadeTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(crossfadeTimerRef.current)
      crossfadeTimerRef.current = null
    }
    if (!departingVisual || departingVisual.sceneId === activeSceneId) return

    const currentMediaFailed =
      currentPosterState === 'failed'
      && (!canMountVideo || currentVideoState === 'failed')

    if (currentMediaFailed || (activeVisualKind !== null && reducedMotion)) {
      setDepartingVisual(null)
      return
    }

    if (activeVisualKind !== null && typeof window !== 'undefined') {
      crossfadeTimerRef.current = window.setTimeout(() => {
        setDepartingVisual(null)
        crossfadeTimerRef.current = null
      }, CROSSFADE_DURATION_MS)
    }

    return () => {
      if (crossfadeTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(crossfadeTimerRef.current)
        crossfadeTimerRef.current = null
      }
    }
  }, [activeSceneId, activeVisualKind, canMountVideo, currentPosterState, currentVideoState, departingVisual, reducedMotion])

  const showDepartingLayer = departingVisual !== null && departingVisual.sceneId !== activeSceneId
  const showFallbackIcon =
    !showVideo
    && !showCurrentPoster
    && !showDepartingLayer
    && currentPosterState === 'failed'

  function handleActiveTransitionEnd(propertyName: string) {
    if (propertyName === 'opacity' && activeVisualKind !== null && showDepartingLayer) {
      if (crossfadeTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(crossfadeTimerRef.current)
        crossfadeTimerRef.current = null
      }
      setDepartingVisual(null)
    }
  }

  if (collapsed) {
    return (
      <div
        data-testid="damiao-live-desk"
        data-scene={activeSceneId}
        className="flex shrink-0 items-center justify-center py-2"
      >
        <button
          type="button"
          data-testid="damiao-collapsed-badge"
          title="打开值班底账"
          aria-label="打开值班底账"
          onClick={onOpenLedger}
          aria-haspopup="dialog"
          className="relative flex size-9 cursor-pointer items-center justify-center rounded-full border border-[var(--damiao-border-default)] bg-transparent transition-transform hover:scale-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--damiao-focus-color)]"
        >
          {currentPosterState !== 'failed' ? (
            <img
              key={scene.posterSrc}
              src={scene.posterSrc}
              alt=""
              draggable={false}
              onLoad={() => {
                setPosterState((prev) => ({ ...prev, [activeSceneId]: 'ready' }))
              }}
              onError={() => {
                setPosterState((prev) => ({ ...prev, [activeSceneId]: 'failed' }))
              }}
              className={cn(
                'h-full w-full rounded-full object-contain transition-opacity duration-300',
                showCurrentPoster ? 'opacity-100' : 'opacity-0',
              )}
            />
          ) : null}
          {!showCurrentPoster ? (
            <span
              aria-hidden="true"
              className="pointer-events-none text-[11px] font-semibold text-[var(--damiao-text-primary)]"
            >
              {assistantName.slice(0, 1)}
            </span>
          ) : null}
        </button>
      </div>
    )
  }

  const bubbleText = scene.subtitle

  return (
    <div
      data-testid="damiao-live-desk"
      data-scene={activeSceneId}
      className="shrink-0 px-2.5 pb-1 pt-1.5"
    >
      <div className="relative flex w-full flex-col items-center">
        {/* Comic Speech Bubble above Damiao */}
        <div
          aria-live="polite"
          aria-atomic="true"
          className="pointer-events-none relative z-20 mb-1 flex max-w-full justify-center px-1"
        >
          <div
            data-testid="damiao-speech-bubble"
            title={bubbleText}
            className="damiao-comic-bubble relative max-w-[260px] rounded-2xl border border-[var(--damiao-border-strong)] bg-[var(--damiao-surface-card)] px-2.5 py-1 text-center text-[11px] leading-snug font-medium text-[var(--damiao-text-primary)] shadow-[var(--damiao-shadow-card)]"
          >
            <span
              data-testid="damiao-scene-subtitle"
              className="line-clamp-2 wrap-anywhere"
            >
              {bubbleText}
            </span>
            <span
              aria-hidden="true"
              className="damiao-comic-bubble-tail"
            />
          </div>
        </div>

        {/* Transparent Cat Stage (no background color or card frame) */}
        <div className="relative h-[132px] w-full">
          {showFallbackIcon ? (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
              <img
                data-testid="damiao-fallback-icon"
                src="/favicon-192x192.png"
                alt=""
                draggable={false}
                className="size-14 rounded-2xl object-cover shadow-sm"
              />
            </div>
          ) : null}

          {/* Departing Scene Layer (stays opaque underneath until incoming layer finishes fading in) */}
          {showDepartingLayer && departingVisual ? (
            departingVisual.kind === 'video' && canMountVideo ? (
              <video
                key={`departing-video-${departingVisual.sceneId}`}
                data-testid="damiao-departing-video"
                src={DAMIAO_SCENES[departingVisual.sceneId].videoSrc}
                autoPlay
                loop
                muted
                playsInline
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 z-[1] h-full w-full object-contain opacity-100"
              />
            ) : (
              <img
                key={`departing-poster-${departingVisual.sceneId}`}
                data-testid="damiao-departing-poster"
                src={DAMIAO_SCENES[departingVisual.sceneId].posterSrc}
                alt=""
                draggable={false}
                className="pointer-events-none absolute inset-0 z-[1] h-full w-full object-contain opacity-100"
              />
            )
          ) : null}

          {/* Active Scene Animated GIF / Poster */}
          {currentPosterState !== 'failed' ? (
            <img
              key={scene.posterSrc}
              src={scene.posterSrc}
              alt=""
              draggable={false}
              onLoad={() => {
                setPosterState((prev) => ({ ...prev, [activeSceneId]: 'ready' }))
              }}
              onError={() => {
                setPosterState((prev) => ({ ...prev, [activeSceneId]: 'failed' }))
              }}
              onTransitionEnd={(event) => handleActiveTransitionEnd(event.propertyName)}
              className={cn(
                'pointer-events-none absolute inset-0 z-[2] h-full w-full object-contain transition-opacity duration-300 ease-out',
                showCurrentPoster ? 'opacity-100' : 'opacity-0',
              )}
            />
          ) : null}

          {/* Video-First Seamless Layer */}
          {canMountVideo && currentVideoState !== 'failed' ? (
            <video
              key={scene.videoSrc}
              src={scene.videoSrc}
              autoPlay
              loop
              muted
              playsInline
              preload="auto"
              aria-hidden="true"
              onLoadedData={() => setVideoState((prev) => ({ ...prev, [activeSceneId]: 'ready' }))}
              onCanPlay={() => setVideoState((prev) => ({ ...prev, [activeSceneId]: 'ready' }))}
              onError={() => setVideoState((prev) => ({ ...prev, [activeSceneId]: 'failed' }))}
              onTransitionEnd={(event) => handleActiveTransitionEnd(event.propertyName)}
              className={cn(
                'pointer-events-none absolute inset-0 z-[3] h-full w-full object-contain transition-opacity duration-300 ease-out',
                showVideo ? 'opacity-100' : 'opacity-0',
              )}
            />
          ) : null}

          {/* Interactive Canvas Click Target */}
          <button
            type="button"
            data-testid="damiao-canvas-trigger"
            title="打开值班底账"
            aria-label="打开值班底账"
            aria-haspopup="dialog"
            onClick={onOpenLedger}
            className="absolute inset-0 z-10 cursor-pointer rounded-2xl focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--damiao-focus-color)]"
          />
        </div>
      </div>
    </div>
  )
}
