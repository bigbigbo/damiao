import { Tabs as BaseTabs } from '@base-ui/react/tabs'
import type { ReactNode } from 'react'
import { cn } from './cn.js'

export interface TabsRootProps {
  readonly value: string
  readonly onValueChange: (value: string) => void
  readonly children: ReactNode
  readonly className?: string
}

export function Tabs({ value, onValueChange, children, className }: TabsRootProps) {
  return (
    <BaseTabs.Root
      value={value}
      onValueChange={(next) => {
        if (typeof next === 'string') onValueChange(next)
      }}
      className={cn('flex flex-col', className)}
    >
      {children}
    </BaseTabs.Root>
  )
}

export function TabsList({ children, className, 'aria-label': label }: {
  readonly children: ReactNode
  readonly className?: string
  readonly 'aria-label'?: string
}) {
  return (
    <BaseTabs.List
      aria-label={label}
      className={cn(
        'flex items-center gap-1 border-b border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-subtle)]/70 px-5 py-2',
        className,
      )}
    >
      {children}
    </BaseTabs.List>
  )
}

export function TabsTrigger({
  value,
  children,
  className,
  'data-testid': dataTestId,
}: {
  readonly value: string
  readonly children: ReactNode
  readonly className?: string
  readonly 'data-testid'?: string
}) {
  return (
    <BaseTabs.Tab
      value={value}
      data-testid={dataTestId}
      className={cn(
        'inline-flex h-8 items-center gap-1.5 rounded-full border border-transparent px-3 text-xs font-medium text-[var(--damiao-text-secondary)] transition-colors cursor-pointer',
        'hover:bg-[var(--damiao-surface-hover)] hover:text-[var(--damiao-text-primary)]',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--damiao-focus-color)]',
        'data-[active]:border-[var(--damiao-border-hairline)] data-[active]:bg-[var(--damiao-surface-active-pill)] data-[active]:text-[var(--damiao-text-primary)] data-[active]:shadow-[var(--damiao-shadow-pill)]',
        className,
      )}
    >
      {children}
    </BaseTabs.Tab>
  )
}

export function TabsContent({
  value,
  children,
  className,
  keepMounted,
  'data-testid': dataTestId,
}: {
  readonly value: string
  readonly children: ReactNode
  readonly className?: string
  readonly keepMounted?: boolean
  readonly 'data-testid'?: string
}) {
  return (
    <BaseTabs.Panel value={value} keepMounted={keepMounted} data-testid={dataTestId} className={cn('p-5 outline-none', className)}>
      {children}
    </BaseTabs.Panel>
  )
}
