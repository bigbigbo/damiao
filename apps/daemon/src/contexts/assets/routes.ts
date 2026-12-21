import { createReadStream } from 'node:fs'
import { Readable } from 'node:stream'
import {
  AddLibraryFileInput, AssetListQuery, AssetUpdateInput, MessageId, ValidationError,
  maxLibraryUploadBytes, maxRawStreamBytes,
  type Message,
} from '@damiao/contracts'
import { Schema } from 'effect'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { Assets } from './service.js'

const decodeQuery = Schema.decodeUnknownSync(AssetListQuery, { onExcessProperty: 'error' })
const decodeUpdate = Schema.decodeUnknownSync(AssetUpdateInput, { onExcessProperty: 'error' })
const decodeLibraryFile = Schema.decodeUnknownSync(AddLibraryFileInput, { onExcessProperty: 'error' })
const decodeMessageId = Schema.decodeUnknownSync(MessageId)

async function jsonObject(request: Request): Promise<unknown> {
  const text = await request.text().catch(() => '')
  try {
    return text.trim() ? JSON.parse(text) : {}
  } catch {
    throw new ValidationError({ message: 'Expected a JSON object' })
  }
}

export function createAssetRoutes(
  assets: Assets,
  loadMessage: (id: MessageId) => Promise<{ message: Message; threadTitle: string | null }>,
) {
  const app = new Hono()

  app.get('/', (context) => {
    const { limit, ...rest } = context.req.query()
    return context.json(assets.list(decodeQuery({ ...rest, ...(limit === undefined ? {} : { limit: Number(limit) }) })))
  })

  app.post('/reindex', (context) => context.json({ indexed: assets.reindex(), rootDir: assets.rootDir }))

  app.post('/library', bodyLimit({
    maxSize: Math.ceil(maxLibraryUploadBytes * 1.4) + 16 * 1024,
    onError: (context) => context.json({ error: '单个资料不能超过 20 MB。' }, 413),
  }), async (context) => context.json(assets.addLibraryFile(decodeLibraryFile(await jsonObject(context.req.raw))), 201))

  app.get('/message-bookmarks', (context) => context.json(assets.messageBookmarkIds()))

  app.put('/message-bookmarks/:messageId', async (context) => {
    const { message, threadTitle } = await loadMessage(decodeMessageId(context.req.param('messageId')))
    return context.json(assets.bookmarkMessage(message, threadTitle))
  })

  app.delete('/message-bookmarks/:messageId', (context) =>
    context.json(assets.removeMessageBookmark(decodeMessageId(context.req.param('messageId')))))

  app.get('/:id', (context) => context.json(assets.get(context.req.param('id'))))

  app.get('/:id/content', (context) => context.json(assets.content(context.req.param('id'))))

  app.get('/:id/raw', (context) => {
    const entry = context.req.query('entry')
    const { absolutePath, mimeType, size } = assets.raw(context.req.param('id'), entry)
    if (size > maxRawStreamBytes) {
      return context.json({ error: '这份文件超过 32 MB，请在 Finder 中显示后直接打开。' }, 413)
    }
    // HTML and SVG are served as inert text so a stored page can never script the workbench origin.
    const inert = /html|svg|xml/i.test(mimeType) || /\.(x?html?|svg|xml)$/i.test(absolutePath)
    const safeType = inert ? 'text/plain; charset=utf-8' : mimeType
    const stream = Readable.toWeb(createReadStream(absolutePath)) as ReadableStream
    return context.body(stream, 200, {
      'Content-Type': safeType,
      'Content-Length': String(size),
      'X-Content-Type-Options': 'nosniff',
    })
  })

  app.patch('/:id', async (context) => context.json(assets.update(context.req.param('id'), decodeUpdate(await jsonObject(context.req.raw)))))

  app.post('/:id/reveal', async (context) => context.json(await assets.revealInFinder(context.req.param('id'))))

  return app
}
