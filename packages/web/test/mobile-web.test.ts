import assert from 'node:assert/strict'
import { createServer as createHttpServer, get } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer, preview } from 'vite'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Composer } from '../src/components/Composer.js'
import { ModalDialog } from '../src/components/ui/dialog.js'

beforeEach((context) => {
  for (const key of ['DAMIAO_WEB_HOST', 'DAMIAO_WEB_ALLOWED_HOSTS', 'VITE_DAEMON_URL', '__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS']) {
    const previous = process.env[key]
    delete process.env[key]
    context.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
})

test('composer and dialog retain mobile sizing and desktop variants', () => {
  const composer = renderToStaticMarkup(createElement(Composer, {
    onSubmit: async () => {},
  }))
  assert.match(composer, /text-\[16px\]/)
  assert.match(composer, /md:text-\[13\.5px\]/)
  assert.match(composer, /size-10.*md:size-8/)

  const dialog = renderToStaticMarkup(createElement(ModalDialog, {
    open: true, onOpenChange() {}, title: '设置', children: '内容',
  }))
  assert.match(dialog, /damiao-modal/)
  assert.match(dialog, /overflow-y-auto/)
})

function requestHtml(origin: string, token: string, headers: Record<string, string>) {
  return new Promise<{ status: number | undefined; injected: boolean }>((resolve, reject) => {
    get(origin, { headers: { Accept: 'text/html', ...headers } }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => { body += chunk })
      response.on('end', () => resolve({ status: response.statusCode, injected: body.includes(token) }))
      response.on('error', reject)
    }).on('error', reject)
  })
}

test('Vite serves the token only to direct loopback and proxies authenticated event streams', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'damiao-web-proxy-test-'))
  const token = 'a'.repeat(64)
  await writeFile(join(directory, 'token'), token)
  const oldDirectory = process.env.DAMIAO_DIR
  const oldPort = process.env.DAMIAO_WEB_DAEMON_PORT
  context.after(async () => {
    if (oldDirectory === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = oldDirectory
    if (oldPort === undefined) delete process.env.DAMIAO_WEB_DAEMON_PORT
    else process.env.DAMIAO_WEB_DAEMON_PORT = oldPort
    await rm(directory, { recursive: true, force: true })
  })

  const upstream = createHttpServer((request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401).end()
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.write(`: ${request.url}\n\n`)
  })
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  context.after(() => {
    upstream.close()
    upstream.closeAllConnections()
  })
  const address = upstream.address()
  assert.ok(address && typeof address !== 'string')
  process.env.DAMIAO_DIR = directory
  process.env.DAMIAO_WEB_DAEMON_PORT = String(address.port)

  const root = fileURLToPath(new URL('../', import.meta.url))
  const vite = await createServer({ root, server: { port: 0, ws: false }, logLevel: 'silent' })
  context.after(() => vite.close())
  await vite.listen()
  const webAddress = vite.httpServer?.address()
  assert.ok(webAddress && typeof webAddress !== 'string')
  assert.equal(webAddress.address, '127.0.0.1')
  const origin = `http://127.0.0.1:${webAddress.port}`
  const html = (headers: Record<string, string>) => requestHtml(origin, token, headers)
  assert.deepEqual(await html({ Host: 'localhost' }), { status: 200, injected: true })
  assert.deepEqual(await html({ Host: '192.0.2.10' }), { status: 200, injected: false })
  assert.deepEqual(await html({ Host: 'remote.example.test' }), { status: 403, injected: false })
  assert.deepEqual(await html({ Host: 'localhost', 'X-Forwarded-Host': 'remote.example.test' }), { status: 200, injected: false })
  assert.deepEqual(await html({ Host: 'localhost', Via: '1.1 local-proxy' }), { status: 200, injected: false })
  assert.deepEqual(await html({ Host: 'localhost', 'X-Real-IP': '192.0.2.10' }), { status: 200, injected: false })
  assert.deepEqual(await html({ Forwarded: 'for=192.0.2.1' }), { status: 200, injected: false })
  assert.deepEqual(await html({ 'Tailscale-User-Login': 'user@example.test' }), { status: 200, injected: false })
  assert.deepEqual(await html({ 'Sec-Fetch-Site': 'cross-site' }), { status: 200, injected: false })
  assert.deepEqual(await html({ Origin: 'https://remote.example.test' }), { status: 200, injected: false })
  assert.deepEqual(await html({ Host: 'unlisted.example.com' }), { status: 403, injected: false })

  for (const route of ['/threads/thr_xxx', '/focus', '/apps/radar?split=1']) {
    const page = await fetch(`${origin}${route}`, { headers: { Accept: 'text/html' } })
    assert.equal(page.status, 200, route)
    assert.match(page.headers.get('Content-Type') ?? '', /text\/html/)
    const pageHtml = await page.text()
    assert.match(pageHtml, /id="root"/)
    assert.match(pageHtml, /src="\/src\/main\.tsx"/)
    assert.equal(page.headers.get('cache-control'), 'no-store')
    assert.ok(pageHtml.includes(token))
  }
  const entry = await fetch(`${origin}/src/main.tsx`)
  assert.equal(entry.status, 200)
  assert.match(entry.headers.get('Content-Type') ?? '', /javascript/)
  await entry.arrayBuffer()

  const path = '/v1/events/stream?after=0'
  assert.equal((await fetch(`${origin}${path}`)).status, 401)
  const connection = new AbortController()
  try {
    const response = await fetch(`${origin}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.any([connection.signal, AbortSignal.timeout(3000)]),
    })
    assert.equal(response.headers.get('Content-Type'), 'text/event-stream')
    const { value } = await response.body!.getReader().read()
    assert.equal(new TextDecoder().decode(value), `: ${path}\n\n`)
  } finally {
    connection.abort()
  }
})

test('remote Vite settings require manual login even for a request from loopback', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'damiao-web-host-'))
  const token = 'd'.repeat(64)
  const previous = process.env.DAMIAO_DIR
  context.after(async () => {
    if (previous === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = previous
    await rm(directory, { recursive: true, force: true })
  })
  await writeFile(join(directory, 'token'), token)
  process.env.DAMIAO_DIR = directory
  const root = fileURLToPath(new URL('../', import.meta.url))
  for (const [key, value] of [
    ['DAMIAO_WEB_HOST', '0.0.0.0'],
    ['DAMIAO_WEB_ALLOWED_HOSTS', 'one.example.test, two.example.test, '],
    ['VITE_DAEMON_URL', 'https://remote.example.test'],
  ] as const) {
    process.env[key] = value
    const vite = await createServer({ root, server: { ws: false }, logLevel: 'silent' })
    delete process.env[key]
    try {
      const { server, preview } = vite.config
      if (key === 'DAMIAO_WEB_HOST') {
        assert.equal(server.host, value)
        assert.equal(preview.host, value)
      }
      if (key === 'DAMIAO_WEB_ALLOWED_HOSTS') {
        for (const hosts of [server.allowedHosts, preview.allowedHosts]) {
          assert.ok(Array.isArray(hosts) && hosts.includes('one.example.test') && hosts.includes('two.example.test'))
        }
      }
      // Exercise the resolved policy on a private socket, including the wildcard bind case.
      const listener = createHttpServer(vite.middlewares)
      await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve))
      try {
        const address = listener.address()
        assert.ok(address && typeof address !== 'string')
        const origin = `http://127.0.0.1:${address.port}`
        assert.deepEqual(await requestHtml(origin, token, {}), { status: 200, injected: false }, key)
        if (key === 'DAMIAO_WEB_ALLOWED_HOSTS') {
          assert.deepEqual(await requestHtml(origin, token, { Host: 'two.example.test' }), { status: 200, injected: false })
          assert.deepEqual(await requestHtml(origin, token, { Host: 'other.example.test' }), { status: 403, injected: false })
        }
      } finally {
        listener.close()
        listener.closeAllConnections()
      }
    } finally {
      await vite.close()
    }
  }
})

test('Vite preview serves deep routes as HTML, gzips built assets, and proxies /v1', async (context) => {
  const outDir = await mkdtemp(join(tmpdir(), 'damiao-web-preview-test-'))
  await mkdir(join(outDir, 'assets'), { recursive: true })
  await writeFile(join(outDir, 'index.html'), '<!doctype html><html><body><div id="root"></div><script type="module" src="/assets/app.js"></script></body></html>')
  await writeFile(join(outDir, 'assets', 'app.js'), 'console.log("damiao");\n')
  const oldPort = process.env.DAMIAO_WEB_DAEMON_PORT
  context.after(async () => {
    if (oldPort === undefined) delete process.env.DAMIAO_WEB_DAEMON_PORT
    else process.env.DAMIAO_WEB_DAEMON_PORT = oldPort
    await rm(outDir, { recursive: true, force: true })
  })

  const upstream = createHttpServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ ok: true, url: request.url }))
  })
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  context.after(() => {
    upstream.close()
    upstream.closeAllConnections()
  })
  const address = upstream.address()
  assert.ok(address && typeof address !== 'string')
  process.env.DAMIAO_WEB_DAEMON_PORT = String(address.port)

  const root = fileURLToPath(new URL('../', import.meta.url))
  const server = await preview({
    root,
    build: { outDir },
    preview: { port: 0, strictPort: false },
    logLevel: 'silent',
  })
  context.after(() => new Promise<void>((resolve, reject) => server.httpServer.close((err) => (err ? reject(err) : resolve()))))
  const webAddress = server.httpServer.address()
  assert.ok(webAddress && typeof webAddress !== 'string')
  assert.equal(webAddress.address, '127.0.0.1')
  const origin = `http://127.0.0.1:${webAddress.port}`

  for (const route of ['/threads/thr_xxx', '/focus', '/apps/radar?split=1']) {
    const page = await fetch(`${origin}${route}`, { headers: { Accept: 'text/html', 'Accept-Encoding': 'gzip' } })
    assert.equal(page.status, 200, route)
    assert.match(page.headers.get('Content-Type') ?? '', /text\/html/)
    const html = await page.text()
    assert.doesNotMatch(html, /__DAMIAO_TOKEN__/)
    assert.match(html, /id="root"/)
    assert.match(html, /src="\/assets\/app\.js"/)
  }

  const asset = await fetch(`${origin}/assets/app.js`, { headers: { 'Accept-Encoding': 'gzip' } })
  assert.equal(asset.status, 200)
  assert.equal(asset.headers.get('Content-Encoding'), 'gzip')
  assert.match(asset.headers.get('Content-Type') ?? '', /javascript/)
  assert.match(await asset.text(), /console\.log\("damiao"\)/)

  const api = await fetch(`${origin}/v1/health`)
  assert.equal(api.status, 200)
  assert.deepEqual(await api.json(), { ok: true, url: '/v1/health' })
})
