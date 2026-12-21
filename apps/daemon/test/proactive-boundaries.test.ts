import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const source = fileURLToPath(new URL('../src', import.meta.url))
const contracts = fileURLToPath(new URL('../../../packages/contracts/src', import.meta.url))
const read = (file: string) => readFile(file, 'utf8')
const tsFiles = async (directory: string) => (await readdir(directory, { recursive: true }))
  .filter((name) => name.endsWith('.ts')).map((name) => join(directory, name))

test('Proactive, Brain and platform stay independent from provider presets and retired Attention', async () => {
  const proactive = await tsFiles(join(source, 'contexts', 'proactive'))
  const platform = await tsFiles(join(source, 'platform'))
  for (const file of [...proactive, ...platform, ...await tsFiles(join(source, 'contexts', 'brain'))]) {
    assert.doesNotMatch(await read(file), /(?:from\s+|(?:import|require)\s*(?:\(\s*)?)['"][^'"]*\/(?:connectors\/(?:builtin|presets)|attention)(?:\/|\.|['"])/, file)
  }
  for (const file of [...proactive, join(contracts, 'proactive.ts')]) {
    assert.doesNotMatch(await read(file), /github|jira|slack|composio|gh[_:-]pr/i, file)
  }
})

test('only the Proactive delivery outlet can post or notify, and retired modules are gone', async () => {
  const touching = []
  for (const file of await tsFiles(join(source, 'contexts', 'proactive'))) {
    if (/\b(?:postAssistantMessage|notifyDesktop)\b/.test(await read(file))) touching.push(file)
  }
  assert.deepEqual(touching, [join(source, 'contexts', 'proactive', 'delivery.ts')])
  assert.ok(!(await readdir(join(source, 'contexts', 'proactive'))).some((name) => /^(?:speech|decision-(?:native|validation|credentials))\.ts$/.test(name)))
  assert.deepEqual(await tsFiles(join(source, 'contexts', 'attention')).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return []
  }), [])
  assert.ok(!(await readdir(contracts)).some((name) => /^attention.*\.ts$/.test(name)))
})
