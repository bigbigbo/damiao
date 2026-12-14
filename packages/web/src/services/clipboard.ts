export interface RichClipboardContent {
  readonly plain: string
  readonly html: string
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Fall back to execCommand when Clipboard API is blocked (e.g. non-HTTPS Tailscale origins).
    }
  }
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.top = '-9999px'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  try {
    textarea.focus()
    textarea.select()
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    textarea.remove()
  }
}

export async function copyRichContentToClipboard({ plain, html }: RichClipboardContent): Promise<boolean> {
  if (
    typeof navigator !== 'undefined' &&
    typeof navigator.clipboard?.write === 'function' &&
    typeof ClipboardItem === 'function' &&
    typeof Blob === 'function'
  ) {
    try {
      const item = new ClipboardItem({
        'text/plain': new Blob([plain], { type: 'text/plain' }),
        'text/html': new Blob([html], { type: 'text/html' }),
      })
      await navigator.clipboard.write([item])
      return true
    } catch {
      // Fall back to copy-event execCommand when Async Clipboard API is unavailable or blocked.
    }
  }

  if (typeof document !== 'undefined' && typeof document.execCommand === 'function') {
    let handled = false
    const onCopy = (event: ClipboardEvent) => {
      if (!event.clipboardData) return
      event.preventDefault()
      event.clipboardData.setData('text/plain', plain)
      event.clipboardData.setData('text/html', html)
      handled = true
    }

    const textarea = document.createElement('textarea')
    textarea.value = plain
    textarea.setAttribute('readonly', '')
    textarea.style.position = 'fixed'
    textarea.style.top = '-9999px'
    textarea.style.opacity = '0'
    document.body.appendChild(textarea)
    document.addEventListener('copy', onCopy)
    try {
      textarea.focus()
      textarea.select()
      const copied = document.execCommand('copy')
      if (copied && handled) return true
    } catch {
      // Fall through to plain-text copy fallback.
    } finally {
      document.removeEventListener('copy', onCopy)
      textarea.remove()
    }
  }

  return copyTextToClipboard(plain)
}
