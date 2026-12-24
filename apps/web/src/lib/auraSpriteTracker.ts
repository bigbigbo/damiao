export interface AuraSpritePoint {
  readonly x: number
  readonly y: number
}

const MIRROR_STYLE_PROPS = [
  'boxSizing',
  'fontFamily',
  'fontSize',
  'fontStyle',
  'fontVariant',
  'fontWeight',
  'letterSpacing',
  'lineHeight',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'borderTopWidth',
  'borderRightWidth',
  'borderBottomWidth',
  'borderLeftWidth',
  'textIndent',
  'textTransform',
  'wordSpacing',
  'tabSize',
] as const

const TYPING_IDLE_MS = 1600
const COMPOSER_EDGE_INSET = 44
const SPRITE_Y_OFFSET = 10
const CENTER_X_RATIO = 0.5
const CENTER_Y_RATIO = 0.45

// Slightly underdamped spring: smooth chase with subtle playful lag and no stutter on rapid input.
const SPRING_STIFFNESS = 68
const SPRING_DAMPING = 13.5
const MAX_DT = 0.05

function clamp(value: number, min: number, max: number) {
  if (min > max) return (min + max) / 2
  return Math.min(max, Math.max(min, value))
}

let sharedMirror: HTMLDivElement | null = null
let cachedStyleSource: WeakMap<HTMLTextAreaElement, string> = new WeakMap()

function getMirrorElement() {
  if (typeof document === 'undefined') return null
  if (sharedMirror && document.body.contains(sharedMirror)) return sharedMirror
  const mirror = document.createElement('div')
  mirror.setAttribute('aria-hidden', 'true')
  Object.assign(mirror.style, {
    position: 'fixed',
    top: '-9999px',
    left: '-9999px',
    visibility: 'hidden',
    pointerEvents: 'none',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'break-word',
    wordBreak: 'break-word',
  })
  document.body.appendChild(mirror)
  sharedMirror = mirror
  return mirror
}

function syncMirrorStyles(mirror: HTMLDivElement, textarea: HTMLTextAreaElement, force: boolean) {
  const widthKey = `${textarea.clientWidth}`
  if (!force && cachedStyleSource.get(textarea) === widthKey) return
  const computed = window.getComputedStyle(textarea)
  for (const prop of MIRROR_STYLE_PROPS) {
    mirror.style[prop] = computed[prop]
  }
  mirror.style.width = `${textarea.clientWidth}px`
  mirror.style.overflow = 'hidden'
  cachedStyleSource.set(textarea, widthKey)
}

function measureTextareaCaretOffsetX(textarea: HTMLTextAreaElement, forceStyleSync = false): number {
  const mirror = getMirrorElement()
  if (!mirror) return 28
  syncMirrorStyles(mirror, textarea, forceStyleSync)
  const caretIndex = Math.max(0, Math.min(textarea.value.length, textarea.selectionEnd ?? textarea.value.length))
  mirror.textContent = textarea.value.slice(0, caretIndex)
  const marker = document.createElement('span')
  marker.textContent = '\u200b'
  mirror.appendChild(marker)
  const left = marker.offsetLeft - textarea.scrollLeft
  mirror.textContent = ''
  return Number.isFinite(left) ? left : 28
}

export function measureFieldCenterPoint(field: HTMLElement): AuraSpritePoint | null {
  const rect = field.getBoundingClientRect()
  if (!rect.width || !rect.height) return null
  return {
    x: rect.width * CENTER_X_RATIO,
    y: rect.height * CENTER_Y_RATIO,
  }
}

export function measureComposerCaretPoint(field: HTMLElement, target: EventTarget | null): AuraSpritePoint | null {
  if (!(target instanceof Element)) return null
  const composer = target.closest('.damiao-composer-shell')
  if (!composer) return null
  const fieldRect = field.getBoundingClientRect()
  const composerRect = composer.getBoundingClientRect()
  if (!fieldRect.width || !composerRect.width) return null

  const textarea = target instanceof HTMLTextAreaElement ? target : composer.querySelector('textarea')
  let targetX = composerRect.left - fieldRect.left + COMPOSER_EDGE_INSET
  if (textarea) {
    const textareaRect = textarea.getBoundingClientRect()
    const caretOffsetX = measureTextareaCaretOffsetX(textarea)
    targetX = textareaRect.left - fieldRect.left + caretOffsetX
  }

  return {
    x: clamp(
      targetX,
      composerRect.left - fieldRect.left + COMPOSER_EDGE_INSET,
      composerRect.right - fieldRect.left - COMPOSER_EDGE_INSET,
    ),
    y: composerRect.top - fieldRect.top - SPRITE_Y_OFFSET,
  }
}

export interface AuraSpriteTracker {
  attach(field: HTMLElement | null): void
  focusCenter(target: EventTarget | null): void
  track(target: EventTarget | null, options: { readonly typing: boolean }): void
  clearTyping(): void
  dispose(): void
}

export function createAuraSpriteTracker(): AuraSpriteTracker {
  let field: HTMLElement | null = null
  let anchorEl: HTMLElement | null = null
  let idleTimer: number | null = null
  let rafId: number | null = null
  let lastFrameAt = 0
  let engaged = false

  let currentX = 0
  let currentY = 0
  let velocityX = 0
  let velocityY = 0
  let targetX = 0
  let targetY = 0
  let initialized = false

  function prefersReducedMotion() {
    return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  }

  function applyTransform(x: number, y: number, vx: number, vy: number) {
    if (!anchorEl) return
    const tilt = prefersReducedMotion() ? 0 : clamp(vx * 0.012, -8, 8)
    const speed = Math.hypot(vx, vy)
    const stretchX = prefersReducedMotion() ? 1 : 1 + Math.min(speed * 0.00018, 0.12)
    const stretchY = prefersReducedMotion() ? 1 : 1 - Math.min(speed * 0.00009, 0.06)
    anchorEl.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) rotate(${tilt.toFixed(2)}deg) scale(${stretchX.toFixed(3)}, ${stretchY.toFixed(3)})`
  }

  function syncOriginVars(x: number, y: number) {
    if (!field) return
    field.style.setProperty('--damiao-sprite-x', `${Math.round(x)}px`)
    field.style.setProperty('--damiao-sprite-y', `${Math.round(y)}px`)
  }

  function stopLoop() {
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId)
      rafId = null
    }
    lastFrameAt = 0
  }

  function step(now: number) {
    rafId = null
    if (!field || !anchorEl) return
    const dt = lastFrameAt ? Math.min(MAX_DT, Math.max(0.001, (now - lastFrameAt) / 1000)) : 1 / 60
    lastFrameAt = now

    const dx = targetX - currentX
    const dy = targetY - currentY
    const ax = SPRING_STIFFNESS * dx - SPRING_DAMPING * velocityX
    const ay = SPRING_STIFFNESS * dy - SPRING_DAMPING * velocityY
    velocityX += ax * dt
    velocityY += ay * dt
    currentX += velocityX * dt
    currentY += velocityY * dt

    applyTransform(currentX, currentY, velocityX, velocityY)

    if (Math.abs(dx) < 0.35 && Math.abs(dy) < 0.35 && Math.abs(velocityX) < 0.8 && Math.abs(velocityY) < 0.8) {
      currentX = targetX
      currentY = targetY
      velocityX = 0
      velocityY = 0
      lastFrameAt = 0
      applyTransform(currentX, currentY, 0, 0)
      syncOriginVars(currentX, currentY)
      return
    }
    rafId = window.requestAnimationFrame(step)
  }

  function moveTo(point: AuraSpritePoint, options?: { readonly immediate?: boolean; readonly impulseY?: number }) {
    targetX = point.x
    targetY = point.y
    syncOriginVars(point.x, point.y)
    if (!initialized || options?.immediate || prefersReducedMotion()) {
      initialized = true
      currentX = point.x
      currentY = point.y
      velocityX = 0
      velocityY = 0
      stopLoop()
      applyTransform(currentX, currentY, 0, 0)
      return
    }
    if (options?.impulseY) {
      velocityY += options.impulseY
    }
    if (rafId === null) {
      lastFrameAt = 0
      rafId = window.requestAnimationFrame(step)
    }
  }

  function setIdleTimer() {
    if (idleTimer !== null) window.clearTimeout(idleTimer)
    idleTimer = window.setTimeout(() => {
      idleTimer = null
      field?.setAttribute('data-aura-typing', 'false')
    }, TYPING_IDLE_MS)
  }

  function clearIdleTimer() {
    if (idleTimer !== null) {
      window.clearTimeout(idleTimer)
      idleTimer = null
    }
  }

  return {
    attach(nextField) {
      field = nextField
      anchorEl = nextField?.querySelector<HTMLElement>('.damiao-aura-sprite-anchor') ?? null
      if (!nextField) {
        stopLoop()
        clearIdleTimer()
        initialized = false
        engaged = false
        return
      }
      const center = measureFieldCenterPoint(nextField)
      if (center && !initialized) {
        moveTo(center, { immediate: true })
      }
    },
    focusCenter(target) {
      if (!field) return
      if (target instanceof HTMLTextAreaElement) {
        cachedStyleSource.delete(target)
      }
      engaged = false
      clearIdleTimer()
      field.setAttribute('data-aura-typing', 'false')
      const center = measureFieldCenterPoint(field)
      if (center) {
        // Place at center cleanly when focusing before typing starts.
        moveTo(center, { immediate: true })
      }
    },
    track(target, { typing }) {
      if (!field) return
      if (!typing && !engaged) return

      if (typing && target instanceof HTMLTextAreaElement && target.value.length === 0) {
        engaged = false
        clearIdleTimer()
        field.setAttribute('data-aura-typing', 'false')
        const center = measureFieldCenterPoint(field)
        if (center) moveTo(center)
        return
      }

      const point = measureComposerCaretPoint(field, target)
      if (!point) return

      const wasEngaged = engaged
      if (typing) {
        engaged = true
        field.setAttribute('data-aura-typing', 'true')
        setIdleTimer()
      }

      if (!wasEngaged && typing) {
        // Start swooping straight from the current center position with a gentle upward hop.
        const center = measureFieldCenterPoint(field)
        if (center && !initialized) moveTo(center, { immediate: true })
        moveTo(point, { impulseY: -95 })
      } else {
        moveTo(point, typing ? { impulseY: -42 } : undefined)
      }
    },
    clearTyping() {
      engaged = false
      clearIdleTimer()
      field?.setAttribute('data-aura-typing', 'false')
      if (field) {
        const center = measureFieldCenterPoint(field)
        if (center) moveTo(center)
      }
    },
    dispose() {
      stopLoop()
      clearIdleTimer()
      cachedStyleSource = new WeakMap()
      field = null
      anchorEl = null
      initialized = false
      engaged = false
    },
  }
}
