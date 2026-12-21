import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'

const EMOJI_PATTERN = /[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0F\u20E3]/u

async function collectFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const results: string[] = []
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...(await collectFiles(full)))
    } else if (/\.(ts|tsx|css|html)$/.test(entry.name)) {
      results.push(full)
    }
  }
  return results
}

test('web UI source files contain zero Emoji characters', async () => {
  const root = new URL('..', import.meta.url).pathname
  const files = [join(root, 'index.html'), ...(await collectFiles(join(root, 'src')))]
  const violations: string[] = []

  for (const file of files) {
    const content = await readFile(file, 'utf8')
    const match = content.match(EMOJI_PATTERN)
    if (match) {
      violations.push(`${file}: found disallowed pictographic character "${match[0]}"`)
    }
  }

  assert.deepEqual(violations, [])
})
