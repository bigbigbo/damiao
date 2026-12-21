import { HttpUrl } from '@damiao/contracts'
import { Schema } from 'effect'
import { ExternalLink } from 'lucide-react'
import { classifyLinkTarget } from '../services/linkify.js'

const isHttpUrl = Schema.is(HttpUrl)

export function SafeExternalLink({ href }: { readonly href?: string | null }) {
  if (!isHttpUrl(href) || !URL.canParse(href)) return null
  const target = classifyLinkTarget(href)
  if (target.kind !== 'external' || !target.openInNewTab) return null
  return (
    <a href={target.href} target="_blank" rel="noopener noreferrer" aria-label="打开原文" title="打开原文"
      className="ms-2 inline-flex align-text-bottom rounded-sm text-[var(--damiao-text-secondary)] hover:text-[var(--damiao-text-primary)]">
      <ExternalLink size={14} aria-hidden="true" />
    </a>
  )
}
