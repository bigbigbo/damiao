import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { highlightMarkdownCode } from '../src/services/markdownHighlight.js'
import { renderMarkdownDiagram } from '../src/services/markdownMermaid.js'

function failFirstImport(specifiers: string[]) {
  const pending = new Set(specifiers)
  return registerHooks({
    resolve(specifier, context, next) {
      if (pending.delete(specifier)) throw new Error(`transient load failure: ${specifier}`)
      return next(specifier, context)
    },
  })
}

test('Shiki retries both highlighter and grammar loads after rejection and covers common backend and infra fences', async (context) => {
  const hook = failFirstImport(['shiki/core', 'shiki/langs/go.mjs'])
  context.after(() => hook.deregister())

  const go = 'package main\nfunc main() {}'
  await assert.rejects(highlightMarkdownCode(go, 'go'), /transient load failure: shiki\/core/)
  await assert.rejects(highlightMarkdownCode(go, 'go'), /transient load failure: shiki\/langs\/go\.mjs/)
  for (const [lang, code] of [
    ['go', go],
    ['rs', 'fn main() { let n = 1; }'],
    ['toml', '[package]\nname = "fixture"'],
    ['docker', 'FROM alpine\nRUN echo fixture'],
    ['swift', 'let value = 42'],
    ['kotlin', 'fun main() { println("hi") }'],
    ['ruby', 'def hello; puts "hi"; end'],
  ] as const) {
    const lines = await highlightMarkdownCode(code, lang)
    assert.equal(lines?.map((line) => line.map((token) => token.content).join('')).join('\n'), code)
    assert.ok(new Set(lines?.flat().map((token) => token.color)).size > 1, `${lang} has syntax colors`)
  }
})

test('Mermaid retries its lazy load and emits intrinsic SVG dimensions without a max-width cap', async (context) => {
  const hook = failFirstImport(['mermaid'])
  context.after(() => hook.deregister())
  const source = 'flowchart LR\nA[First diagram step with a long label] --> B[Second diagram step with a long label]'
  const signal = new AbortController().signal

  await assert.rejects(renderMarkdownDiagram(`%% comment\n\n  %% next comment\n---\nconfig:\n  theme: forest\n---\n${source}`, false, signal), /Unsupported diagram options/)
  await assert.rejects(renderMarkdownDiagram(source, false, signal), /transient load failure: mermaid/)
  const svg = await renderMarkdownDiagram(source, false, signal)
  const root = svg.slice(0, svg.indexOf('>'))
  const width = Number(/\swidth="([^"]+)"/.exec(root)?.[1])
  const height = Number(/\sheight="([^"]+)"/.exec(root)?.[1])
  assert.ok(width > 300)
  assert.ok(height > 0)
  assert.deepEqual(/\sviewBox="([^"]+)"/.exec(root)?.[1]?.split(/\s+/).slice(2).map(Number), [width, height])
  assert.doesNotMatch(root, /max-width\s*:/i)
})
