import { Fragment, useEffect, useState } from 'react'
import type { ThemedToken } from 'shiki/core'
import { copyTextToClipboard } from '../services/clipboard.js'
import { MarkdownCopyButton } from './MarkdownCopyButton.js'

const plainLanguages = new Set(['', 'text', 'plain', 'plaintext', 'txt', 'diff'])

export function MarkdownCodeBlock({ language, code, streaming }: {
  readonly language: string
  readonly code: string
  readonly streaming: boolean
}) {
  const lang = language.toLowerCase()
  const [highlighted, setHighlighted] = useState<{ code: string; lang: string; lines: ThemedToken[][] }>()

  useEffect(() => {
    if (streaming || plainLanguages.has(lang) || !code) return
    let active = true
    void import('../services/markdownHighlight.js').then(({ highlightMarkdownCode }) =>
      active ? highlightMarkdownCode(code, lang) : null,
    ).then((lines) => {
      if (active && lines) setHighlighted({ code, lang, lines })
    }).catch(() => {
      // Unsupported grammars or unavailable lazy chunks leave the plain code readable.
    })
    return () => { active = false }
  }, [code, lang, streaming])

  const tokens = !streaming && highlighted?.code === code && highlighted.lang === lang ? highlighted.lines : null
  const diff = lang === 'diff'
  return (
    <div data-testid="markdown-code-block" className="markdown-code-card">
      <div className="markdown-code-toolbar">
        <span className="markdown-code-badge">{language || 'TEXT'}</span>
        <MarkdownCopyButton
          labeled target="代码块" testId="markdown-code-copy" className="markdown-code-action"
          copy={() => copyTextToClipboard(code)}
        />
      </div>
      <pre className="markdown-code-scroll">
        <code data-highlighted={tokens ? 'true' : undefined}>
          {diff ? code.split('\n').map((line, i) => {
            const tone = /^(?:\+\+\+|---|diff|index)[ \t]/.test(line) ? 'hunk'
              : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'remove' : line.startsWith('@@') ? 'hunk' : undefined
            return <Fragment key={i}>{i > 0 ? '\n' : null}<span className="markdown-diff-line" data-diff-line={tone}>{line}</span></Fragment>
          }) : tokens ? tokens.map((line, i) => (
            <Fragment key={i}>
              {i > 0 ? '\n' : null}
              {line.map((token, j) => <span key={j} style={{ color: token.color }}>{token.content}</span>)}
            </Fragment>
          )) : code}
        </code>
      </pre>
    </div>
  )
}
