const colors = {
  success: 'bg-[var(--damiao-success-text)]',
  warning: 'bg-[var(--damiao-warning-text)]',
  danger: 'bg-[var(--damiao-danger-text)]',
  neutral: 'bg-[var(--damiao-text-muted)]',
} as const

export function ConnectionStatus({ label, tone }: { label: string; tone: keyof typeof colors }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5">
      <span aria-hidden="true" data-tone={tone} className={`size-1.5 rounded-full ${colors[tone]}`} />
      {label}
    </span>
  )
}

export function externalHttpUrl(value?: string | null) {
  if (!value || !/^https?:\/\//i.test(value)) return null
  try {
    return new URL(value).href
  } catch {
    return null
  }
}
