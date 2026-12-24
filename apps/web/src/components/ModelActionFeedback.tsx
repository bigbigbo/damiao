import type { ModelActionState } from '../tea/modelSettings.js'

export function ModelActionFeedback({ state }: { readonly state: ModelActionState }) {
  const { saved, result, error } = state
  return <>
    {saved ? <p role="status">配置已保存。</p> : null}
    {result ? <p role={result.ok ? 'status' : 'alert'} className={result.ok
      ? 'text-[var(--damiao-success-text)]'
      : 'text-[var(--damiao-danger-text)]'}>
      {result.ok ? '连通性测试通过' : `连通性测试失败 · ${result.errorCode}：${result.errorMessage}`} · {result.latencyMs} ms
    </p> : null}
    {error ? <p role="alert" className="text-[var(--damiao-danger-text)]">{error}</p> : null}
  </>
}
