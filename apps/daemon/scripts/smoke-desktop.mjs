// Run the staged SDK and worker with the same Node runtime as the desktop daemon.
import assert from 'node:assert/strict'
import { execFileSync, fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [, , directory, electron] = process.argv
assert.ok(isAbsolute(directory))
if (electron) {
  assert.ok(isAbsolute(electron))
  const home = await mkdtemp(join(tmpdir(), 'damiao-smoke-'))
  try {
    execFileSync(electron, [import.meta.filename, directory], {
      env: { HOME: home, ELECTRON_RUN_AS_NODE: '1' }, cwd: home, stdio: 'inherit', timeout: 30_000,
    })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
} else {
  assert.ok(process.versions.electron)
  const pi = await import(pathToFileURL(join(directory, 'node_modules/@earendil-works/pi-coding-agent/dist/index.js')))
  await writeFile('sample.ts', "import { Type } from 'typebox'; export default () => { Type.String() }", { flag: 'wx' })
  const result = await pi.discoverAndLoadExtensions(['./sample.ts'], process.cwd(), pi.getAgentDir())
  assert.deepEqual(result.errors, [])
  assert.equal(result.extensions.length, 1)

  const runner = join(directory, 'worker-runner.mjs')
  await writeFile('app.mjs', "export default () => process.permission.has('child')", { flag: 'wx' })
  const worker = fork(runner, {
    execArgv: ['--permission', '--allow-fs-read=' + runner, '--allow-fs-read=' + join(process.cwd(), '*')],
    env: { ELECTRON_RUN_AS_NODE: '1', DAMIAO_APP_ENTRY: join(process.cwd(), 'app.mjs') },
  })
  try {
    const signal = AbortSignal.timeout(10_000)
    assert.equal((await once(worker, 'message', { signal }))[0].type, 'ready')
    worker.send({ type: 'request', id: 'test', req: {} })
    const [reply] = await once(worker, 'message', { signal })
    assert.equal(reply.ok, true)
    assert.equal(reply.body, false)
  } finally {
    worker.kill()
  }
}
