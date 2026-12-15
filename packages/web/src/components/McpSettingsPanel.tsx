import { defaultAssistantName, type McpSummary, type UpdateCapabilities } from '@damiao/contracts'
import { Plus, RefreshCw, Trash2 } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { useCapabilities, useUpdateCapabilities } from '../queries/hooks.js'
import type { ApiClient } from '../services/api.js'
import { formatApiError } from '../services/errors.js'
import { Button } from './ui/button.js'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card.js'

const field = 'damiao-field w-full rounded-md border px-2.5 py-1.5 text-xs'
type SaveCapability = (input: UpdateCapabilities) => Promise<void>

function McpDetails({ server }: { server: McpSummary }) {
  return <dl className="space-y-1 break-all text-xs text-[var(--damiao-text-secondary)]">
    <div><dt className="inline font-medium">配置来源：</dt><dd className="inline font-mono">{server.source}</dd></div>
    <div><dt className="inline font-medium">传输：</dt><dd className="inline">{server.transport}</dd></div>
    {server.url ? <div><dt className="inline font-medium">URL：</dt><dd className="inline font-mono">{server.url}</dd></div> : null}
    {server.command ? <div><dt className="inline font-medium">命令与参数：</dt><dd className="inline font-mono">{server.command} {server.args.join(' ')}</dd></div> : null}
    {server.envKeys.length ? <div><dt className="inline font-medium">环境变量：</dt><dd className="inline">{server.envKeys.join('、')}</dd></div> : null}
    {server.headerKeys.length ? <div><dt className="inline font-medium">请求头：</dt><dd className="inline">{server.headerKeys.join('、')}</dd></div> : null}
  </dl>
}

interface SecretEntry {
  readonly id: number
  readonly key: string
  readonly value: string
}

function McpEditor({ server, pending, save, close }: { server?: McpSummary; pending: boolean; save: SaveCapability; close: () => void }) {
  const [transport, setTransport] = useState(server?.transport ?? 'stdio')
  const [error, setError] = useState<string | null>(null)
  const [secretRows, setSecretRows] = useState<readonly SecretEntry[]>([{ id: 1, key: '', value: '' }])
  const [nextRowId, setNextRowId] = useState(2)
  const [showSecrets, setShowSecrets] = useState(false)

  function updateSecretRow(id: number, fieldName: 'key' | 'value', nextVal: string) {
    setSecretRows((prev) => {
      const updated = prev.map((row) => (row.id === id ? { ...row, [fieldName]: nextVal } : row))
      if (!updated.some((row) => row.value.length > 0)) setShowSecrets(false)
      return updated
    })
  }

  function addSecretRow() {
    setSecretRows((prev) => [...prev, { id: nextRowId, key: '', value: '' }])
    setNextRowId((id) => id + 1)
  }

  function removeSecretRow(id: number) {
    setSecretRows((prev) => {
      const remaining = prev.filter((row) => row.id !== id)
      return remaining.length > 0 ? remaining : [{ id: nextRowId, key: '', value: '' }]
    })
    setNextRowId((id) => id + 1)
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError(null)
    const data = new FormData(event.currentTarget)
    const value = (key: string) => String(data.get(key) ?? '').trim()
    const args = value('args') ? value('args').split('\n').map((arg) => arg.trim()).filter(Boolean) : []
    try {
      const nonEmptyRows = secretRows.filter((row) => row.key.trim() || row.value.length > 0)
      let secrets: Record<string, string> | undefined
      if (nonEmptyRows.length > 0) {
        secrets = {}
        for (const row of nonEmptyRows) {
          const k = row.key.trim()
          if (!k) throw new Error('每行请填写完整的键名与值。')
          if (k.includes('********') || row.value.includes('********')) {
            throw new Error('请填写原始配置，不能提交脱敏占位符。')
          }
          secrets[k] = row.value
        }
      }
      if (['command', 'args', 'url'].some((key) => value(key).includes('********'))) {
        throw new Error('请填写原始配置，不能提交脱敏占位符。')
      }
      const command = value('command')
      const url = value('url')
      const name = server?.name ?? value('name')
      if (server) {
        await save(transport === 'stdio' ? {
          action: 'edit', name, ...(command ? { command } : {}), ...(value('args') || data.has('clearArgs') ? { args } : {}),
          ...(secrets ? { env: secrets } : data.has('clearSecrets') ? { env: {} } : {}),
        } : {
          action: 'edit', name, ...(url ? { url } : {}), ...(secrets ? { headers: secrets } : data.has('clearSecrets') ? { headers: {} } : {}),
        })
      } else {
        await save({ action: 'add', name, definition: transport === 'stdio'
          ? { type: 'stdio', command, args, ...(secrets ? { env: secrets } : {}) }
          : { type: 'http', url, ...(secrets ? { headers: secrets } : {}) } })
      }
      close()
    } catch (cause) { setError(formatApiError(cause)) }
  }
  const hasSecretValue = secretRows.some((row) => row.value.length > 0)
  return <form className="space-y-2 rounded-md border border-[var(--damiao-border-default)] p-3" onSubmit={(event) => void submit(event)}>
    {!server ? <>
      <label className="block">服务名称<input className={field} name="name" required /></label>
      <label className="block">传输类型<select className={field} value={transport} onChange={(event) => setTransport(event.target.value === 'stdio' ? 'stdio' : 'streamable-http')}>
        <option value="stdio">stdio</option><option value="streamable-http">Remote HTTP / SSE（自动协商）</option>
      </select></label>
    </> : <p className="text-[var(--damiao-text-secondary)]">编辑 {server.name}。留空保留原值，新增内容会替换该字段。</p>}
    {transport === 'stdio' ? <>
      <label className="block">启动命令<input className={field} name="command" required={!server} /></label>
      <label className="block">启动参数（每行一个）<textarea className={field} name="args" rows={3} /></label>
      {server ? <label className="flex items-center gap-2"><input type="checkbox" name="clearArgs" /> 清空原参数</label> : null}
    </> : <label className="block">服务 URL<input className={field} name="url" type="url" required={!server} /></label>}
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>{transport === 'stdio' ? '环境变量' : '请求头'}（保存后不回显值）</span>
        <div className="flex items-center gap-1.5">
          {hasSecretValue ? <Button type="button" size="xs" variant="ghost" aria-pressed={showSecrets} onClick={() => setShowSecrets(!showSecrets)}>{showSecrets ? '隐藏新键值' : '显示新键值'}</Button> : null}
          <Button type="button" size="xs" variant="outline" onClick={addSecretRow}>添加键值</Button>
        </div>
      </div>
      {secretRows.map((row, index) => <div key={row.id} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] gap-1.5">
        <input className={field} name={`secretKey-${index}`} aria-label={`键名 ${index + 1}`} placeholder={transport === 'stdio' ? '键（如 API_KEY）' : '头名称（如 Authorization）'} autoComplete="off" spellCheck={false} value={row.key} onChange={(event) => updateSecretRow(row.id, 'key', event.target.value)} />
        <input className={field} name={`secretValue-${index}`} aria-label={`键值 ${index + 1}`} type={showSecrets ? 'text' : 'password'} placeholder="值" autoComplete="new-password" spellCheck={false} value={row.value} onChange={(event) => updateSecretRow(row.id, 'value', event.target.value)} />
        {secretRows.length > 1 ? <Button type="button" size="xs" variant="ghost" aria-label={`移除键值 ${index + 1}`} onClick={() => removeSecretRow(row.id)}>移除</Button> : null}
      </div>)}
    </div>
    {server ? <label className="flex items-center gap-2"><input type="checkbox" name="clearSecrets" /> 清空原有键值</label> : null}
    {error ? <p role="alert">{error}</p> : null}
    <div className="flex gap-2"><Button type="submit" size="xs" disabled={pending}>保存服务</Button>
      <Button type="button" variant="outline" size="xs" onClick={close}>取消</Button></div>
  </form>
}

export function McpSettingsPanel({ api, assistantName = defaultAssistantName }: { api: ApiClient; assistantName?: string }) {
  const query = useCapabilities(api)
  const mutation = useUpdateCapabilities(api)
  const [editor, setEditor] = useState<'add' | McpSummary | null>(null)
  const [removeName, setRemoveName] = useState<string | null>(null)
  const pending = mutation.isPending
  const save: SaveCapability = async (input) => { await mutation.mutateAsync(input) }
  const closeEditor = () => { mutation.reset(); setEditor(null) }
  const snapshot = query.data
  return <div className="space-y-4 text-xs" data-testid="mcp-settings-panel">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="text-[var(--damiao-text-secondary)]">修改后更新连接状态；工具配置从下一次 Pi 会话生效。重扫读取本机配置。</p>
      <Button variant="outline" size="xs" disabled={query.isFetching || pending} onClick={() => void query.refetch()}>
        <RefreshCw className="size-3.5" />{query.isFetching ? '扫描中...' : '重扫本机配置'}
      </Button>
    </div>
    {query.error || mutation.error ? <p role="alert">{formatApiError(query.error ?? mutation.error)}</p> : null}
    {snapshot?.warnings.map((warning) => <p key={warning} className="break-all text-[var(--damiao-text-secondary)]">{warning}</p>)}
    {query.isPending ? <p role="status">正在读取 MCP…</p> : null}
    {snapshot ? <>
      <Card>
        <CardHeader><CardTitle>{assistantName} 已配置的 MCP</CardTitle><CardDescription>启用后，服务可用本机权限运行。请只启用你信任的服务。</CardDescription></CardHeader>
        <CardContent className="space-y-3">
          <Button variant="outline" size="xs" disabled={pending} onClick={() => { mutation.reset(); setEditor('add') }}><Plus className="size-3.5" />新增 MCP</Button>
          {editor === 'add' ? <McpEditor key="new" pending={pending} save={save} close={closeEditor} /> : null}
          {!snapshot.configuredMcp.length ? <p className="text-[var(--damiao-text-muted)]">还没有配置服务。</p> : null}
          {snapshot.configuredMcp.map((server) => <div className="space-y-2 rounded-md border border-[var(--damiao-border-default)] p-3" key={server.name}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong>{server.name}</strong>
              <div className="flex flex-wrap items-center gap-2">
                <label className="flex items-center gap-1.5"><input type="checkbox" checked={server.enabled} disabled={pending}
                  aria-label={`启用 ${server.name}`} onChange={(event) => mutation.mutate({ action: 'edit', name: server.name, enabled: event.target.checked })} />启用</label>
                <select className="damiao-field rounded border p-1" aria-label={`${server.name} 的工具可见性`} value={server.exposure} disabled={pending}
                  onChange={(event) => mutation.mutate({ action: 'edit', name: server.name, exposure: event.target.value as McpSummary['exposure'] })}>
                  <option value="deferred">deferred</option><option value="direct">direct</option><option value="hidden">hidden</option>
                </select>
                <Button size="xs" variant="outline" disabled={pending} onClick={() => { mutation.reset(); setEditor(server) }}>编辑</Button>
                <Button size="xs" variant="ghost" disabled={pending} aria-label={`删除 ${server.name}`} onClick={() => setRemoveName(server.name)}><Trash2 className="size-3.5" /></Button>
              </div>
            </div>
            <McpDetails server={server} />
            {typeof editor === 'object' && editor?.name === server.name ? <McpEditor key={server.name} server={server} pending={pending} save={save} close={closeEditor} /> : null}
            {removeName === server.name ? <div className="flex items-center gap-2">从 {assistantName} 移除此服务？
              <Button size="xs" disabled={pending} onClick={() => mutation.mutate({ action: 'remove', name: server.name }, {
                onSuccess: () => { setRemoveName(null); if (typeof editor === 'object' && editor?.name === server.name) closeEditor() },
              })}>确认删除</Button><Button size="xs" variant="ghost" onClick={() => setRemoveName(null)}>取消</Button>
            </div> : null}
          </div>)}
        </CardContent>
      </Card>
      <Card>
        <CardHeader><CardTitle>本机发现的 MCP（待导入）</CardTitle><CardDescription>查看脱敏预览后再导入。导入的服务默认关闭，原始配置保持不变。</CardDescription></CardHeader>
        <CardContent className="space-y-2">
          {!snapshot.discoveredMcp.length ? <p className="text-[var(--damiao-text-muted)]">未发现本机 MCP 服务。</p> : null}
          {snapshot.discoveredMcp.map((server) => <details key={`${server.source}:${server.name}`} className="space-y-2 rounded-md border border-[var(--damiao-border-default)] p-3">
            <summary className="cursor-pointer font-medium">{server.name} · {server.imported ? `${assistantName} 存在同名配置` : '未导入'}</summary>
            <McpDetails server={server} />
            <Button size="xs" variant="outline" disabled={server.imported || pending}
              onClick={() => mutation.mutate({ action: 'import', name: server.name, source: server.source })}>导入到 {assistantName}</Button>
          </details>)}
        </CardContent>
      </Card>
    </> : null}
  </div>
}
