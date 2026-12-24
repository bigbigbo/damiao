import type { BrainModelConnectivityInput } from '@damiao/contracts'
import { useLayoutEffect, useReducer, useRef } from 'react'
import { Effect } from 'effect'
import type { ApiClient } from '../services/api.js'
import { formatApiError } from '../services/errors.js'
import { initModelAction, targetKey, updateModelAction } from '../tea/modelSettings.js'

interface ModelRequest {
  readonly id: number
  readonly expectedKey: string
  readonly controller: AbortController
  saving: boolean
}

export function useModelAction(api: ApiClient, key: string) {
  const [state, dispatch] = useReducer(updateModelAction, key, initModelAction)
  const running = useRef<ModelRequest | null>(null)
  const nextId = useRef(0)
  if (state.key !== key) dispatch({ type: 'target', key, preservePending: running.current?.expectedKey === key })

  useLayoutEffect(() => {
    const request = running.current
    if (request && request.expectedKey !== key) {
      running.current = null
      request.controller.abort()
    }
  }, [key])
  useLayoutEffect(() => () => {
    const request = running.current
    running.current = null
    request?.controller.abort()
  }, [])

  async function run(options: {
    readonly test: boolean
    readonly target?: BrainModelConnectivityInput | null
    readonly save?: () => Promise<BrainModelConnectivityInput | null>
  }) {
    if (running.current?.saving) return
    running.current?.controller.abort()
    const id = ++nextId.current
    const controller = new AbortController()
    const request: ModelRequest = {
      id, expectedKey: options.save && options.target ? targetKey(options.target) : key, controller, saving: Boolean(options.save),
    }
    running.current = request
    dispatch({ type: 'start', id })
    let saved = false
    try {
      const target = options.save ? await options.save() : options.target
      saved = Boolean(options.save)
      request.saving = false
      if (controller.signal.aborted) return
      if (options.test && !target) throw new Error('配置已保存，但尚未取得可测试的模型。')
      const result = options.test && target
        ? await Effect.runPromise(api.testBrainModel(target, controller.signal), { signal: controller.signal })
        : null
      if (result && targetKey(result) !== targetKey(target ?? null)) throw new Error('测试响应对应的模型与请求不一致。')
      if (!controller.signal.aborted) dispatch({ type: 'finish', id, result, saved, error: null })
    } catch (error) {
      if (!controller.signal.aborted) dispatch({ type: 'finish', id, result: null, saved, error: formatApiError(error) })
    } finally {
      if (running.current?.id === id) running.current = null
    }
  }
  return { state, run, busy: state.pending !== null }
}
