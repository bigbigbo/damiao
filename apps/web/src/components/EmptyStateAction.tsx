import type { ReactNode } from 'react'
import { ArrowRight } from 'lucide-react'
import { Button } from './ui/button.js'

export function EmptyStateAction({ onClick, children }: {
  readonly onClick: (() => void) | undefined
  readonly children: ReactNode
}) {
  return onClick ? <Button variant="ghost" size="xs" className="mt-1 underline underline-offset-4" onClick={onClick}>
    {children}<ArrowRight className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
  </Button> : null
}
