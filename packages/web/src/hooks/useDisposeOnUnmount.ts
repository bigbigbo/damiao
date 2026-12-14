import { useLayoutEffect, useRef } from 'react'

export function useDisposeOnUnmount(resource: { dispose(): void } | undefined) {
  const current = useRef<typeof resource>(undefined)

  useLayoutEffect(() => {
    if (!resource) return
    current.current = resource
    return () => {
      current.current = undefined
      // StrictMode reattaches effects synchronously. Keep a resource that was immediately reattached.
      queueMicrotask(() => {
        if (current.current !== resource) resource.dispose()
      })
    }
  }, [resource])
}
