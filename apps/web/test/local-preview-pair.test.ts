import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, get } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import test from 'node:test'
import { preview } from 'vite'
import { localPreviewPairPlugin } from '../vite.config.js'

test('real preview injects a fresh no-store pair code into navigations, never into forwarded or nonlocal documents', async (context) => {
  let issues = 0
  let stalled = false
  const token = 'b'.repeat(64)
  const daemon = createServer((request, response) => {
    assert.equal(request.url, '/v1/auth/pair')
    assert.equal(request.method, 'POST')
    assert.equal(request.headers.authorization, `Bearer ${token}`)
    assert.equal(request.headers['sec-fetch-mode'], undefined)
    issues++
    if (stalled) return
    response.writeHead(201, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ pairCode: issues.toString(16).padStart(43, '0') }))
  })
  daemon.listen(0, '127.0.0.1')
  await once(daemon, 'listening')
  const target = daemon.address()
  assert.ok(target && typeof target !== 'string')
  const previous = process.env.DAMIAO_WEB_DAEMON_PORT
  const previousDirectory = process.env.DAMIAO_DIR
  process.env.DAMIAO_WEB_DAEMON_PORT = String(target.port)
  const root = await mkdtemp(join(tmpdir(), 'damiao-preview-test-'))
  process.env.DAMIAO_DIR = root
  await writeFile(join(root, 'token'), token, { mode: 0o600 })
  await mkdir(join(root, 'dist', 'assets'), { recursive: true })
  await writeFile(join(root, 'dist', 'index.html'), '<html><head></head><body>Fixture</body></html>')
  await writeFile(join(root, 'dist', 'assets', 'app.js'), 'export {}')
  const web = await preview({
    configFile: false, root, envDir: false, plugins: [localPreviewPairPlugin()],
    preview: { host: '127.0.0.1', port: 0 },
  })
  context.after(async () => {
    await web.close()
    daemon.closeAllConnections()
    await new Promise<void>((resolve) => daemon.close(() => resolve()))
    if (previous === undefined) delete process.env.DAMIAO_WEB_DAEMON_PORT
    else process.env.DAMIAO_WEB_DAEMON_PORT = previous
    if (previousDirectory === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = previousDirectory
    await rm(root, { recursive: true, force: true })
  })
  const address = web.httpServer.address()
  assert.ok(address && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}`
  const open = (path: string, extra?: Record<string, string>) => new Promise<{
    headers: import('node:http').IncomingHttpHeaders; text: string
  }>((resolve, reject) => {
    get(url + path, {
      headers: { Accept: 'text/html', 'Accept-Encoding': 'gzip', 'Sec-Fetch-Mode': 'navigate', ...extra },
    }, async (response) => {
      try {
        const chunks: Buffer[] = []
        for await (const chunk of response) chunks.push(chunk)
        const body = Buffer.concat(chunks)
        resolve({ headers: response.headers, text: (response.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body).toString() })
      } catch (error) { reject(error) }
    }).on('error', reject)
  })
  for (const path of ['/', '/focus']) {
    const result = await open(path, { Host: `localhost:${address.port}`, Origin: `http://LOCALHOST:${address.port}` })
    assert.equal(result.headers['cache-control'], 'no-store')
    assert.equal(result.headers['content-encoding'], 'gzip')
    assert.equal(result.headers['referrer-policy'], 'no-referrer')
    assert.match(result.text, new RegExp(`__DAMIAO_PAIR_CODE__="${issues.toString(16).padStart(43, '0')}"`))
    assert.ok(!result.text.includes(token))
  }
  assert.equal(issues, 2)
  for (const [path, headers] of [
    ['/', { 'X-Forwarded-For': '127.0.0.1' }],
    ['/', { 'Sec-Fetch-Site': 'cross-site' }],
    ['/', { 'Sec-Fetch-Dest': 'iframe' }],
    ['/assets/app.js', undefined],
  ] as const) {
    assert.doesNotMatch((await open(path, headers)).text, /__DAMIAO_PAIR_CODE__/)
  }
  assert.equal(issues, 2)
  stalled = true
  const offline = await open('/')
  assert.equal(offline.headers['cache-control'], 'no-store')
  assert.doesNotMatch(offline.text, /__DAMIAO_PAIR_CODE__/)
  assert.equal(issues, 3)
})
