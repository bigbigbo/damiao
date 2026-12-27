import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('desktop child serves its bundled UI, pairs only over IPC and exits with its parent', { timeout: 60_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'damiao-desktop-'))
  const web = join(home, 'web')
  const directory = join(home, '.damiao')
  const index = '<!doctype html><script>init()</script>'
  await mkdir(join(web, 'assets'), { recursive: true })
  await mkdir(join(web, 'damiao-scenes'))
  await writeFile(join(web, 'damiao-scenes', 'idle.mp4'), 'fixture')
  await writeFile(join(web, 'index.html'), index)
  await writeFile(join(web, 'assets', 'main.js'), 'export default 1')
  await symlink(join(directory, 'token'), join(web, 'assets', 'secret.js'))
  const child = fork(new URL('../src/edge/main.ts', import.meta.url), {
    execArgv: ['--import', 'tsx'], silent: true, signal: t.signal,
    env: { PATH: process.env.PATH, HOME: home, DAMIAO_DIR: directory, DAMIAO_WEB_ROOT: web },
  })
  const exit = once(child, 'exit')
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exit
    await rm(home, { recursive: true, force: true })
  })
  let logs = ''
  child.stdout!.on('data', (data) => { logs += data })
  child.stderr!.on('data', (data) => { logs += data })
  const [ready] = await Promise.race([once(child, 'message'), exit.then(() => assert.fail('Desktop daemon exited before ready'))])
  const { origin, pairCode } = ready
  assert.equal(ready.type, 'ready')
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.match(pairCode, /^[\w-]{43}$/)
  const token = (await readFile(join(directory, 'token'), 'utf8')).trim()
  assert.ok(!logs.includes(token) && !logs.includes(pairCode))

  const html = { accept: 'text/html' }
  const nonces = new Set<string>()
  for (const path of ['/', '/threads/thread-id?aroundSeq=1']) {
    const page = await fetch(origin + path, { headers: html })
    assert.equal(page.headers.get('cache-control'), 'no-store')
    const policy = page.headers.get('content-security-policy')!
    const nonce = /'nonce-([^']+)'/.exec(policy)?.[1]
    assert.ok(nonce)
    assert.ok(!policy.includes('unsafe-inline'))
    nonces.add(nonce)
    assert.equal(await page.text(), index.replace('<script>', `<script data-damiao-desktop nonce="${nonce}">`))
  }
  assert.equal(nonces.size, 2)
  const video = await fetch(origin + '/damiao-scenes/idle.mp4')
  assert.match(video.headers.get('content-type')!, /video\/mp4/)
  assert.equal(await video.text(), 'fixture')
  const js = await fetch(origin + '/assets/main.js')
  assert.match(js.headers.get('content-type')!, /javascript/)
  assert.equal(await js.text(), 'export default 1')
  for (const path of ['/assets/missing.js', '/assets/secret.js', '/assets/..%2Fsecret.js']) {
    assert.equal((await fetch(origin + path, { headers: html })).status, 404)
  }
  assert.equal((await fetch(origin, { headers: { 'x-forwarded-host': 'example.org' } })).status, 403)
  assert.equal((await fetch(origin + '/v1/bootstrap', { headers: html })).status, 401)
  const exchange = () => fetch(origin + '/v1/auth/pair/exchange', {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ code: pairCode }),
  })
  const paired = await exchange()
  assert.equal(paired.status, 200)
  assert.ok((await paired.json() as { token: string }).token === token)
  assert.equal((await exchange()).status, 401)
  assert.equal((await fetch(origin + '/v1/bootstrap', { headers: { authorization: `Bearer ${token}` } })).status, 200)
  child.disconnect()
  assert.deepEqual(await exit, [0, null])
})
