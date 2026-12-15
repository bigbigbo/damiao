import type { ConnectorDescriptor } from '@damiao/contracts'
import { Cable, Plug, Puzzle, Terminal } from 'lucide-react'
import type { ReactNode } from 'react'
import { cn } from './ui/cn.js'

const brandMarks = {
  gmail: <>
    <path fill="#4285f4" d="M2 6.1 5.7 9v10.5H3a1 1 0 0 1-1-1z" />
    <path fill="#34a853" d="m18.3 9 3.7-2.9v12.4a1 1 0 0 1-1 1h-2.7z" />
    <path fill="#ea4335" d="M5.7 4.9 12 9.6l6.3-4.7v4.8L12 14.4 5.7 9.7z" />
    <path fill="#c5221f" d="M2 6.1a2 2 0 0 1 3.2-1.6l.5.4v4.8L2 6.9z" />
    <path fill="#fbbc04" d="M22 6.1a2 2 0 0 0-3.2-1.6l-.5.4v4.8L22 6.9z" />
  </>,
  googlecalendar: <>
    <path fill="#4285f4" d="M4 2.5h16A1.5 1.5 0 0 1 21.5 4v2.5h-15v15H4A1.5 1.5 0 0 1 2.5 20V4A1.5 1.5 0 0 1 4 2.5" />
    <path fill="white" d="M6.5 6.5h11v11h-11z" />
    <path fill="#188038" d="M6.5 17.5h11v4h-11z" />
    <path fill="#fbbc04" d="M17.5 6.5h4v11h-4z" />
    <path fill="#ea4335" d="M17.5 17.5h4l-4 4z" />
    <path fill="none" stroke="#1967d2" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.15" d="M8.4 10.1h2.9l-1.5 1.7c2 0 2 2.5.2 2.5-.6 0-1.1-.2-1.5-.6m5.1-2.6 1.4-1v4.2" />
  </>,
  notion: <>
    <path fill="white" stroke="currentColor" strokeLinejoin="round" strokeWidth="1.6" d="M3.5 4.6 17.7 3l3 2.8V19L6.1 21 3.5 17.7z" />
    <path fill="none" stroke="#18181b" strokeLinejoin="round" strokeWidth="1.6" d="m4 5 2.3 2.3 14-1.4M6.3 7.3v13" />
    <path fill="none" stroke="#18181b" strokeLinejoin="round" strokeWidth="1.7" d="M9.2 17.5v-7.3l6.9 6.2V9.2M8.2 17.6l2.4-.3m4.4-8 2.4-.3" />
  </>,
  linear: <path fill="currentColor" d="M3.3 14.5a9 9 0 0 1-.3-2.1l8.6 8.6a9 9 0 0 1-2.1-.3zm.4-6.2c.2-.5.5-1 .8-1.4l12.6 12.6c-.4.3-.9.6-1.4.8zm2-2.8a9 9 0 0 1 12.8 12.8z" />,
  github: <path fill="currentColor" d="M12 2a10 10 0 0 0-3.2 19.5c.5.1.7-.2.7-.5v-1.9c-2.8.6-3.4-1.2-3.4-1.2-.5-1.2-1.1-1.5-1.1-1.5-.9-.6.1-.6.1-.6 1 .1 1.5 1 1.5 1 .9 1.5 2.3 1.1 2.9.8.1-.6.3-1.1.6-1.3-2.2-.3-4.6-1.1-4.6-4.9 0-1.1.4-2 1-2.7-.1-.3-.4-1.3.1-2.7 0 0 .8-.3 2.8 1a9.7 9.7 0 0 1 5.1 0c1.9-1.3 2.7-1 2.7-1 .5 1.4.2 2.4.1 2.7.6.7 1 1.6 1 2.7 0 3.8-2.3 4.6-4.6 4.9.4.3.7.9.7 1.8V21c0 .3.2.6.7.5A10 10 0 0 0 12 2z" />,
  jira: <>
    <path fill="#2684ff" d="M21.5 2.5H12a4.8 4.8 0 0 0 4.8 4.8v2.2a4.7 4.7 0 0 0 4.7 4.7z" />
    <path fill="#1d7afc" d="M16.7 7.3H7.2a4.8 4.8 0 0 0 4.8 4.8v2.3a4.7 4.7 0 0 0 4.7 4.7z" />
    <path fill="#0052cc" d="M11.9 12.1H2.5a4.7 4.7 0 0 0 4.7 4.7v.5a4.7 4.7 0 0 0 4.7 4.7z" />
  </>,
  slack: <>
    <path fill="#36c5f0" d="M7.2 2.2a2.1 2.1 0 0 0 0 4.2h2.1V4.3a2.1 2.1 0 0 0-2.1-2.1M4.3 7.1a2.1 2.1 0 1 0 0 4.2h4.9a2.1 2.1 0 1 0 0-4.2z" />
    <path fill="#2eb67d" d="M21.8 7.2a2.1 2.1 0 0 0-4.2 0v2.1h2.1a2.1 2.1 0 0 0 2.1-2.1m-4.9-2.9a2.1 2.1 0 0 0-4.2 0v4.9a2.1 2.1 0 0 0 4.2 0z" />
    <path fill="#ecb22e" d="M16.8 21.8a2.1 2.1 0 0 0 0-4.2h-2.1v2.1a2.1 2.1 0 0 0 2.1 2.1m2.9-4.9a2.1 2.1 0 0 0 0-4.2h-4.9a2.1 2.1 0 0 0 0 4.2z" />
    <path fill="#e01e5a" d="M2.2 16.8a2.1 2.1 0 0 0 4.2 0v-2.1H4.3a2.1 2.1 0 0 0-2.1 2.1m4.9 2.9a2.1 2.1 0 0 0 4.2 0v-4.9a2.1 2.1 0 0 0-4.2 0z" />
  </>,
  composio: <path fill="currentColor" d="M11.2 2.5h1.6l.7 6.2 4.9-3.9 1.1 1.1-3.9 4.9 6.2.7v1.6l-6.2.7 3.9 4.9-1.1 1.1-4.9-3.9-.7 6.2h-1.6l-.7-6.2-4.9 3.9-1.1-1.1 3.9-4.9-6.2-.7v-1.6l6.2-.7-3.9-4.9 1.1-1.1 4.9 3.9z" />,
} satisfies Record<string, ReactNode>

const fallbackMarks = { mcp: Cable, cli: Terminal, plugin: Puzzle, custom: Plug }
const aliases = new Map([
  ['gmail', 'gmail'], ['googlecalendar', 'googlecalendar'], ['gcal', 'googlecalendar'],
  ['notion', 'notion'], ['linear', 'linear'], ['github', 'github'], ['jira', 'jira'],
  ['slack', 'slack'], ['composio', 'composio'], ['mcp', 'mcp'], ['cli', 'cli'],
  ['terminal', 'cli'], ['plugin', 'plugin'],
] as const)

type Brand = keyof typeof brandMarks | keyof typeof fallbackMarks

function matchBrand(value?: string | null): Brand | undefined {
  if (!value) return undefined
  const name = value.toLowerCase().replace(/^(?:mcp:composio-|mcp:|builtin:)/, '')
  const alias = name.replace(/[\s_-]/g, '')
  for (const [key, brand] of aliases) {
    if (alias === key || name.startsWith(`${key}-`)) return brand
  }
  return undefined
}

export function ConnectorIcon({ icon, id, toolkit, managedBy, kind, className }: {
  readonly icon?: string | null
  readonly id?: string
  readonly toolkit?: string
  readonly managedBy?: ConnectorDescriptor['managedBy']
  readonly kind?: ConnectorDescriptor['kind'] | 'cli'
  readonly className?: string
}) {
  const fallback = managedBy === 'user-plugin' ? 'plugin'
    : kind === 'cli' ? 'cli'
    : managedBy === 'composio' ? 'composio'
    : managedBy === 'mcp' || kind === 'mcp' ? 'mcp' : 'custom'
  const brand = matchBrand(icon) ?? matchBrand(toolkit) ?? matchBrand(id) ?? fallback
  const Fallback = fallbackMarks[brand as keyof typeof fallbackMarks]

  return (
    <span
      data-connector-icon={brand}
      aria-hidden="true"
      className={cn(
        'inline-grid size-9 shrink-0 place-items-center rounded-[10px] border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-recessed)] text-[var(--damiao-text-primary)]',
        brand === 'linear' && 'text-[#5453c7] dark:text-[#aaa9ff]',
        brand === 'composio' && 'text-[#994219] dark:text-[#f3a575]',
        className,
      )}
    >
      {Fallback ? <Fallback className="size-4" strokeWidth={1.65} /> : (
        <svg viewBox="0 0 24 24" className="size-5" focusable="false">
          {brandMarks[brand as keyof typeof brandMarks]}
        </svg>
      )}
    </span>
  )
}
