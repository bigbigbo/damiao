const colors = {
  success: 'bg-[var(--milo-success-text)]',
  warning: 'bg-[var(--milo-warning-text)]',
  danger: 'bg-[var(--milo-danger-text)]',
  neutral: 'bg-[var(--milo-text-muted)]',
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
