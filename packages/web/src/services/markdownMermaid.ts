let renderer: Promise<typeof import('mermaid')['default']> | undefined
let renderId = 0

function sizeDiagram(svg: string): string {
  return svg.replace(/^<svg\b(?:[^>"']|"[^"]*"|'[^']*')*>/, (root) => {
    const viewBox = /\sviewBox=(["'])(.*?)\1/.exec(root)?.[2]
    const [, , width, height] = viewBox?.trim().split(/[\s,]+/).map(Number) ?? []
    if (width === undefined || height === undefined || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return root

    return root
      .replace(/\s(?:width|height)=(?:"[^"]*"|'[^']*')/g, '')
      .replace(/(\sstyle=)(["'])(.*?)\2/, (_match, attr: string, quote: string, style: string) =>
        `${attr}${quote}${style.split(';').filter((rule) => !/^\s*max-width\s*:/i.test(rule)).join(';')}${quote}`,
      )
      .replace(/^<svg/, `<svg width="${width}" height="${height}"`)
  })
}

export async function renderMarkdownDiagram(source: string, dark: boolean, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  // Theme and security are app-owned, never configurable by message source.
  if (!source.trim() || /^(?:\s*%%[^\n]*\n)*\s*---/.test(source) || /%%\s*\{/.test(source)) throw new Error('Unsupported diagram options')
  const mermaid = await (renderer ??= import('mermaid').then(({ default: instance }) => {
    instance.initialize({ startOnLoad: false, securityLevel: 'strict', deterministic: true })
    return instance
  }).catch((error: unknown) => {
    renderer = undefined
    throw error
  }))
  signal.throwIfAborted()
  // Mermaid 13's render API returns SVG without mounting temporary or error DOM.
  const { svg } = await mermaid.render(`damiao-mermaid-${++renderId}`, source, {
    config: { theme: dark ? 'dark' : 'default' },
  })
  signal.throwIfAborted()
  return sizeDiagram(svg)
}
