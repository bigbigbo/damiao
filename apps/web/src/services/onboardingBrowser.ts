import { Clock, Context, Effect, Layer, Schedule } from 'effect'

class OnboardingBrowser extends Context.Service<OnboardingBrowser, {
  readonly copy: (text: string) => Effect.Effect<boolean>
  readonly open: (url: string) => Effect.Effect<boolean>
}>()('@damiao/web/OnboardingBrowser') {
  static readonly layer = Layer.succeed(this, {
    copy: (text) => Effect.tryPromise(() => navigator.clipboard.writeText(text)).pipe(Effect.match({
      onSuccess: () => true, onFailure: () => false,
    })),
    open: (url) => Effect.sync(() => {
      let tab: Window | null = null
      try {
        const target = new URL(url)
        if (target.protocol !== 'https:' && target.protocol !== 'http:') return false
        tab = window.open('about:blank', '_blank')
        if (!tab) return false
        tab.opener = null
        tab.location.replace(target.href)
        return true
      } catch {
        tab?.close()
        return false
      }
    }),
  })
}

export const copyOnboardingText = (text: string) => Effect.runPromise(
  OnboardingBrowser.use((browser) => browser.copy(text)).pipe(Effect.provide(OnboardingBrowser.layer)),
)
export const openAuthorizationPage = (url: string) => Effect.runSync(
  OnboardingBrowser.use((browser) => browser.open(url)).pipe(Effect.provide(OnboardingBrowser.layer)),
)
export const readOnboardingTime = () => Effect.runSync(Clock.currentTimeMillis)
export function bindOnboardingClock(update: (now: number) => void) {
  const controller = new AbortController()
  void Effect.runPromise(Clock.currentTimeMillis.pipe(
    Effect.tap((now) => Effect.sync(() => update(now))),
    Effect.repeat(Schedule.spaced('1 second')),
  ), { signal: controller.signal }).catch(() => {})
  return () => controller.abort()
}
