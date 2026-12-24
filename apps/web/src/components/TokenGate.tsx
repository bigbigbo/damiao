import { defaultAssistantName } from '@damiao/contracts'
import { ShieldCheck } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { Button } from './ui/button.js'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from './ui/card.js'

export interface TokenGateProps {
  readonly error: string | null
  readonly isConnecting: boolean
  readonly onSubmitToken: (token: string) => void
}

export function TokenGate({ error, isConnecting, onSubmitToken }: TokenGateProps) {
  const [value, setValue] = useState('')

  function handleSubmit(event: FormEvent) {
    event.preventDefault()
    const trimmed = value.trim()
    if (!trimmed) return
    onSubmitToken(trimmed)
  }

  return (
    <div className="damiao-safe-inline damiao-safe-top damiao-safe-bottom flex h-screen w-full overflow-y-auto bg-[var(--damiao-bg-canvas)] supports-[height:100dvh]:h-dvh">
      <div className="m-auto w-full max-w-[30rem] p-4 sm:p-6">
      <Card className="w-full max-w-md">
        <CardHeader>
          <div className="mb-1 flex items-center gap-3 text-[var(--damiao-text-primary)]">
            <img src="/favicon-192x192.png" alt="Damiao" draggable={false} className="size-14 rounded-2xl shadow-sm" />
            <CardTitle>连接本机 {defaultAssistantName}</CardTitle>
          </div>
          <CardDescription>
            请输入本机 Daemon 生成的 64 位十六进制访问凭证（默认位于 ~/.damiao/token）。
          </CardDescription>
        </CardHeader>

        <form onSubmit={handleSubmit}>
          <CardContent className="space-y-3">
            <div className="space-y-1.5">
              <label htmlFor="daemon-token-input" className="block text-xs font-medium text-[var(--damiao-text-secondary)]">
                Bearer Token
              </label>
              <input
                id="daemon-token-input"
                type="password"
                autoFocus
                autoComplete="off"
                spellCheck={false}
                value={value}
                onChange={(event) => setValue(event.target.value)}
                placeholder="粘贴 ~/.damiao/token 内容"
                className="damiao-field h-9 w-full rounded-md border px-3 font-mono text-xs"
              />
            </div>

            {error ? (
              <div className="rounded-md border border-[var(--damiao-danger-border)] bg-[var(--damiao-danger-surface)]/70 px-3 py-2 text-xs text-[var(--damiao-danger-text)]">
                {error}
              </div>
            ) : null}

            <p className="text-xs leading-relaxed text-[var(--damiao-text-secondary)]">
              在本机仓库目录的终端运行 <code className="break-words font-mono">pnpm --filter @damiao/daemon pair</code>，即可按提示完成本机配对。
            </p>

            <div className="flex items-start gap-2 rounded-md border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-subtle)] px-3 py-2 text-[11px] leading-4 text-[var(--damiao-text-secondary)]">
              <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--damiao-text-muted)]" strokeWidth={1.5} />
              <span>
                凭证仅通过 Authorization 请求头发送至本机 /v1 网关（绝不写入 URL），并保存在主壳独立源以支持刷新自动重连；沙盒小应用处于隔离空源无法读取。
              </span>
            </div>
          </CardContent>

          <CardFooter className="justify-end">
            <Button
              type="submit"
              variant="default"
              size="md"
              disabled={isConnecting || value.trim().length === 0}
            >
              {isConnecting ? '正在连接...' : '连接工作台'}
            </Button>
          </CardFooter>
        </form>
      </Card>
      </div>
    </div>
  )
}
