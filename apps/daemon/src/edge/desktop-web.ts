import { randomBytes } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { isLoopbackRequest } from './pairing.js'

/** Serve only the packaged Vite output. No URL is ever resolved against the filesystem. */
export function desktopWeb(root: string, gateway: Hono['fetch']) {
  let index = ''
  const files = new Map<string, ReturnType<typeof serveStatic>>()
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const path = join(entry.parentPath, entry.name)
    const url = '/' + relative(root, path)
    if (url === '/index.html') index = readFileSync(path, 'utf8')
    else if (/^\/(?:assets\/|damiao-scenes\/)?[^/.][^/]*\.(?:js|css|woff2?|png|gif|mp4|svg|webp|wasm)$/.test(url)) {
      files.set(url, serveStatic({ path }))
    }
  }
  if (!index) throw new Error('Desktop web build is missing index.html')

  const app = new Hono()
  app.all('/v1/*', (context) => gateway(context.req.raw, context.env))
  app.get('*', async (context, next) => {
    if (!isLoopbackRequest(context)) return context.text('Local requests only', 403)
    const path = context.req.path
    context.header('Cache-Control', path.startsWith('/assets/') ? 'private, max-age=31536000, immutable' : 'no-store')
    context.header('X-Content-Type-Options', 'nosniff')
    context.header('X-Frame-Options', 'DENY')
    context.header('Referrer-Policy', 'no-referrer')
    const file = files.get(path)
    if (file) return (await file(context, next)) ?? context.notFound()
    const navigation = !path.startsWith('/assets/') && !path.includes('.') && context.req.header('accept')?.includes('text/html')
    if (path !== '/' && path !== '/index.html' && !navigation) return context.notFound()
    const nonce = randomBytes(18).toString('base64')
    context.header('Content-Security-Policy', [
      "base-uri 'none'", "object-src 'none'", "frame-ancestors 'none'", "connect-src 'self'",
      "form-action 'none'", `script-src 'self' 'nonce-${nonce}' 'wasm-unsafe-eval'`,
    ].join('; '))
    return context.html(index.replaceAll('<script>', `<script data-damiao-desktop nonce="${nonce}">`))
  })
  return app.fetch
}
