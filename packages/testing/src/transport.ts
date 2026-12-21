export const inProcessOrigin = 'http://in-process.invalid'

export function makeInProcessFetch(appFetch: (request: Request) => Response | Promise<Response>): typeof fetch {
  return async (input, init) => {
    const request = new Request(input instanceof Request ? input : new URL(input, inProcessOrigin), init)
    const { signal } = request
    signal.throwIfAborted()

    return new Promise<Response>((resolve, reject) => {
      let abortBody: ((reason: unknown) => void) | undefined
      const cleanup = () => signal.removeEventListener('abort', onAbort)
      const onAbort = () => {
        cleanup()
        if (abortBody) abortBody(signal.reason)
        else reject(signal.reason)
      }
      signal.addEventListener('abort', onAbort, { once: true })

      void Promise.resolve().then(() => {
        signal.throwIfAborted()
        return appFetch(request)
      }).then((response) => {
        if (signal.aborted) {
          void response.body?.cancel(signal.reason).catch(() => undefined)
          return
        }
        if (!response.body) {
          cleanup()
          resolve(response)
          return
        }

        const reader = response.body.getReader()
        const release = () => {
          cleanup()
          abortBody = undefined
          reader.releaseLock()
        }
        const cancel = (reason: unknown) => {
          const cancelled = reader.cancel(reason)
          release()
          return cancelled
        }
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            abortBody = (reason) => {
              controller.error(reason)
              void cancel(reason).catch(() => undefined)
            }
          },
          async pull(controller) {
            try {
              const { done, value } = await reader.read()
              if (!abortBody) return
              if (done) {
                release()
                controller.close()
              } else controller.enqueue(value)
            } catch (error) {
              if (!abortBody) return
              release()
              controller.error(error)
            }
          },
          cancel,
        }, { highWaterMark: 0 })
        resolve(new Response(body, response))
      }).catch((error: unknown) => {
        cleanup()
        reject(error)
      })
    })
  }
}
