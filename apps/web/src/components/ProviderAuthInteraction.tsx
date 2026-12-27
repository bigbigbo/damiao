import type { ProviderAuthNotice, ProviderAuthPrompt, ProviderAuthSessionSnapshot } from '@damiao/contracts'
import { Copy, ExternalLink } from 'lucide-react'
import { useEffect, useId, useReducer, useState } from 'react'
import {
  bindOnboardingClock, copyOnboardingText, isHttpUrl, openAuthorizationPage, readOnboardingTime,
} from '../services/onboardingBrowser.js'
import { deviceSecondsLeft, initialDeviceFeedback, isActiveSession, promptValueError, updateDeviceFeedback, validPromptValue } from '../tea/providerAuth.js'
import { Button } from './ui/button.js'
import { Select } from './ui/select.js'

function AuthorizationLink({ url, copyCode }: { readonly url: string; readonly copyCode?: string }) {
  const [state, dispatch] = useReducer(updateDeviceFeedback, initialDeviceFeedback)
  const safeUrl = isHttpUrl(url)
  return <>
    <div className="flex flex-wrap gap-2">
      {copyCode ? <Button onClick={() => void copyOnboardingText(copyCode).then((ok) =>
        dispatch({ type: 'copy', result: ok ? 'ok' : 'blocked' }))}>
        <Copy size={14} strokeWidth={1.5} />复制设备码
      </Button> : null}
      {safeUrl ? <Button onClick={() => dispatch({ type: 'open', result: openAuthorizationPage(url) ? 'ok' : 'blocked' })}>
        <ExternalLink size={14} strokeWidth={1.5} />打开授权页
      </Button> : null}
    </div>
    {state.copy !== 'idle' ? <p role="status">{state.copy === 'ok'
      ? '设备码已复制' : '剪贴板不可用，请选中上方设备码手动复制。'}</p> : null}
    {state.open === 'ok' ? <p role="status">{import.meta.env?.MODE === 'desktop' && safeUrl
      ? <>已请求在系统浏览器中打开授权页。如果没有自动打开，请复制链接 <a className="wrap-anywhere underline"
          href={url} target="_blank" rel="noreferrer">{url}</a></>
      : '已打开授权页'}</p> : null}
    {safeUrl && state.open === 'blocked' ? <p role="status">弹窗未打开，请使用普通链接：
      <a className="wrap-anywhere underline" href={url} target="_blank" rel="noreferrer">{url}</a>
    </p> : null}
  </>
}

function Countdown({ notice, expiresAt }: {
  readonly notice: Extract<ProviderAuthNotice, { type: 'device_code' }>
  readonly expiresAt: string
}) {
  const [now, setNow] = useState(readOnboardingTime)
  useEffect(() => bindOnboardingClock(setNow), [])
  const seconds = deviceSecondsLeft(notice, expiresAt, now)
  const total = Math.max(1, deviceSecondsLeft(notice, expiresAt, Date.parse(notice.at)))
  const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
  return <div className="space-y-1">
    <p className="tabular-nums" data-testid="device-code-countdown">{seconds ? `设备码有效剩余 ${time}` : '设备码已过有效时间'}</p>
    <progress className="block h-1 w-full accent-[var(--damiao-text-secondary)]"
      aria-label="设备码剩余有效期" max={total} value={Math.min(seconds, total)} />
  </div>
}

function AuthPrompt({ prompt, busy, onRespond }: {
  readonly prompt: ProviderAuthPrompt; readonly busy: boolean; readonly onRespond: (value: string) => void
}) {
  const [value, setValue] = useState('')
  const errorId = useId()
  const error = promptValueError(prompt, value)
  return <form className="space-y-2" onSubmit={(event) => {
    event.preventDefault()
    if (busy || !validPromptValue(prompt, value)) return
    onRespond(value)
    if (prompt.type === 'secret') setValue('')
  }}>
    <label className="block space-y-1">
      <span className="block">{prompt.message}</span>
      {prompt.type === 'select' ? <Select value={value} onValueChange={setValue}
        aria-invalid={Boolean(error)} aria-describedby={error ? errorId : undefined}
        options={[{ value: '', label: '请选择' }, ...prompt.options.map(({ id, label, description }) => ({
          value: id, label: description ? `${label} · ${description}` : label,
        }))]} /> : <input
        className="damiao-onboarding-field" type={prompt.type === 'secret' ? 'password' : 'text'}
        aria-invalid={Boolean(error)} aria-describedby={error ? errorId : undefined}
        autoComplete="off" spellCheck={false} value={value} maxLength={4096} placeholder={prompt.placeholder}
        onChange={(event) => setValue(event.target.value)}
      />}
    </label>
    {error ? <p id={errorId} role="alert" className="text-[var(--damiao-danger-text)]">{error}</p> : null}
    <Button variant="default" type="submit" disabled={busy || !validPromptValue(prompt, value)}>
      {prompt.type === 'text' && prompt.allowEmpty && !value.trim() ? '留空继续' : '继续'}
    </Button>
  </form>
}

const authStatuses: Record<ProviderAuthSessionSnapshot['status'], string> = {
  starting: '正在启动授权…', awaiting_input: '等待输入', awaiting_external: '等待在授权页完成操作',
  verifying: '正在确认授权状态…', succeeded: '凭据已保存', failed: '授权未成功',
  cancelled: '授权已取消', expired: '授权会话已过期', synced_with_warning: '凭据已保存，模型设置未完全同步',
}

export function ProviderAuthInteraction({ session, busy, onRespond, onCancel }: {
  readonly session: ProviderAuthSessionSnapshot
  readonly busy: boolean
  readonly onRespond: (value: string) => void
  readonly onCancel: () => void
}) {
  const active = isActiveSession(session)
  const device = session.notices.findLast((notice) => notice.type === 'device_code')
  const url = session.notices.findLast((notice) => notice.type === 'auth_url')
  return <div className="space-y-3" data-testid="provider-auth-interaction">
    <p role="status">{session.method === 'oauth' ? 'OAuth' : 'API Key'} · {authStatuses[session.status]}</p>
    {session.warning ? <div role="alert" className="damiao-onboarding-note">{session.warning}</div> : null}
    {session.error ? <p role="alert" className="text-[var(--damiao-danger-text)]">{session.error}</p> : null}
    {active && device ? <div key={device.at} className="damiao-onboarding-note space-y-2">
      <div className="text-[var(--damiao-text-secondary)]">设备验证码</div>
      <strong className="block select-all break-all font-mono text-2xl tracking-[0.15em]">{device.userCode}</strong>
      <AuthorizationLink url={device.verificationUri} copyCode={device.userCode} />
      <Countdown notice={device} expiresAt={session.expiresAt} />
    </div> : null}
    {active && url && (!device || url.url !== device.verificationUri) ? <div key={url.url} className="space-y-2">
      {url.instructions ? <p>{url.instructions}</p> : null}
      <AuthorizationLink url={url.url} />
    </div> : null}
    {active ? session.notices.map((notice, index) => notice.type === 'progress' || notice.type === 'info'
      ? <div key={`${notice.at}-${index}`} className="text-[var(--damiao-text-secondary)]">
        {notice.message}
        {notice.type === 'info' ? notice.links.filter(({ url }) => isHttpUrl(url)).map(({ url, label }, linkIndex) => <a key={linkIndex}
          className="ml-2 wrap-anywhere underline" href={url} target="_blank" rel="noreferrer">{label ?? url}</a>) : null}
      </div> : null) : null}
    {active && session.activePrompt ? <AuthPrompt key={session.activePrompt.promptId} prompt={session.activePrompt} busy={busy} onRespond={onRespond} /> : null}
    {active ? <Button size="xs" variant="ghost" disabled={busy} onClick={onCancel}>取消会话</Button> : null}
    {session.autoSelectedModel ? <p>已选定模型：{session.autoSelectedModel.modelId}。尚未发送连通性测试。</p> : null}
  </div>
}
