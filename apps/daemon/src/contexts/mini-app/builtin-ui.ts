import { readFileSync } from 'node:fs'

export function loadBuiltinUi(directory: URL): string {
  const read = (name: string) => readFileSync(new URL(name, directory), 'utf8')
  return read('index.html').replace(/\n$/, '')
    .replace('<!-- INLINE_STYLE -->\n', () => read('style.css'))
    .replace('<!-- INLINE_SCRIPT -->\n', () => read('app.js'))
}
