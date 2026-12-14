import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

function violations(root: string, dir = root): string[] {
  const channel = /(['"`])(?:github|calendar|slack|jira|gmail|archived|wechat)\1|(['"`])(?:\.\.\/)+connectors\/builtin\/[^'"`\r\n]+\2/gi
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return dir === root && entry.name === 'probes' ? [] : violations(root, path)
    if (!entry.isFile() || !/\.(?:ts|tsx|mts|cts)$/.test(entry.name)) return []
    return readFileSync(path, 'utf8').split('\n').flatMap((line, index) =>
      [...line.matchAll(channel)].map(([value]) => `${relative(root, path)}:${index + 1}: ${value}`))
  })
}

test('attention kernel contains no channel source literals or builtin connector imports outside explicit probes', () => {
  const root = fileURLToPath(new URL('../src/contexts/attention/', import.meta.url))
  assert.deepEqual(violations(root), [])
})

test('channel gate descends into kernel subdirectories and excludes only root probes', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'attention-channel-gate-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'probes', 'nested'), { recursive: true })
  mkdirSync(join(root, 'nested', 'probes'), { recursive: true })
  writeFileSync(join(root, 'probes', 'nested', 'legal.ts'), "const source = 'jira'\n")
  writeFileSync(join(root, 'nested', 'probes', 'leak.ts'), "const source = 'github'\nimport '../../../connectors/builtin/github.js'\n")
  const file = join('nested', 'probes', 'leak.ts')
  assert.deepEqual(violations(root), [`${file}:1: 'github'`, `${file}:2: '../../../connectors/builtin/github.js'`])
})
