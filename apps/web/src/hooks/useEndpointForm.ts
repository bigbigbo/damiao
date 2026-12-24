import type { AuthorizedIcebreakerTarget, BrainModelConnectivityInput } from '@damiao/contracts'
import { useQueryClient } from '@tanstack/react-query'
import { Effect } from 'effect'
import { useReducer, useState } from 'react'
import { useUpdateBrainModel } from '../queries/hooks.js'
import { commitProviderChange, type ProviderAuthRuntime } from '../queries/providerAuth.js'
import { endpointDefaults, providerCanSelect, updateEndpoint, validateCustom, validateRelay, type EndpointDraft } from '../tea/providerAuth.js'
import { useModelAction } from './useModelAction.js'

export function useEndpointForm(runtime: ProviderAuthRuntime, kind: 'relay' | 'custom',
  initial: Partial<EndpointDraft>, defaultActivate: boolean, editingId?: string) {
  const { api } = runtime
  const client = useQueryClient()
  const updateModel = useUpdateBrainModel(api)
  const [form, change] = useReducer(updateEndpoint, { ...endpointDefaults, ...initial })
  const [activate, setActivate] = useState<boolean | undefined>(initial.activate)
  const draft = { ...form, activate: activate ?? defaultActivate }
  const [validation, setValidation] = useState<string | null>(null)
  const [saved, setSaved] = useState<BrainModelConnectivityInput | null>(null)
  const [sharedChangeConfirmed, setSharedChangeConfirmed] = useState(false)
  const { state, run, busy } = useModelAction(api, 'endpoint')

  function submit(test: boolean, onActivate?: (target: AuthorizedIcebreakerTarget | null) => void) {
    setValidation(null)
    if (saved) {
      if (test) void run({ test, target: saved })
      return
    }
    if (kind === 'relay') {
      const result = validateRelay(draft)
      if (!result.ok) { setValidation(result.error); return }
      void run({ test, save: async () => {
        const reply = await Effect.runPromise(api.createRelayProvider(result.input, Boolean(onActivate)))
        commitProviderChange(client, reply)
        const target = { provider: reply.providerId, modelId: reply.modelId }
        setSaved(target)
        change({ credential: '' })
        if (draft.activate) onActivate?.(reply.icebreakerPreview?.authorizedTarget ?? null)
        return target
      } })
      return
    }

    const result = validateCustom(draft)
    if (!result.ok) { setValidation(result.error); return }
    const existing = runtime.providers.find(({ id }) => id === draft.id)
    if ((!editingId && existing) || (editingId && !existing?.editableCustom)) {
      setValidation(editingId ? '此提供方现在不可编辑，请先刷新列表。' : '这个提供方标识已存在，请使用新的标识。')
      return
    }
    if (editingId && !sharedChangeConfirmed) {
      setValidation('请确认替换共享配置，再保存修改。')
      return
    }
    if (editingId && draft.mode === 'env_var' && existing?.authStatus.sharedWithPiCli) {
      setValidation('请先在提供方列表登出共享凭据，再切换为环境变量。')
      return
    }
    void run({ test, save: async () => {
      const entry = await Effect.runPromise(api.upsertCustomProvider(draft.id, result.input, Boolean(onActivate)))
      commitProviderChange(client)
      const target = { provider: entry.id, modelId: result.input.models[0]!.id }
      setSaved(target)
      change({ credential: '' })
      if ((draft.activate || test) && !providerCanSelect(entry)) return null
      if (draft.activate) {
        try {
          await updateModel.mutateAsync(target)
        } catch {
          throw new Error('端点已保存，但未能设为当前大脑。请在模型列表重新选择。')
        }
        onActivate?.(entry.icebreakerPreview?.authorizedTarget ?? null)
      }
      return target
    } })
  }

  return { draft, change, setActivate, saved, validation, feedback: state, busy, submit, sharedChangeConfirmed, setSharedChangeConfirmed }
}
