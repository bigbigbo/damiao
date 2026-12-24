import { randomUUID } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { mkdir, writeFile } from './fenced-files.js'
import { join, resolve } from 'node:path'
import { ValidationError, type ImageAttachment } from '@damiao/contracts'

const formats = {
  'image/png': ['png', (bytes: Buffer) => bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))],
  'image/jpeg': ['jpg', (bytes: Buffer) => bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))],
  'image/webp': ['webp', (bytes: Buffer) => bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP'],
  'image/gif': ['gif', (bytes: Buffer) => /^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6))],
  'image/bmp': ['bmp', (bytes: Buffer) => bytes.toString('latin1', 0, 2) === 'BM'],
} as const

export async function saveImageAttachment(directory: string, file: File): Promise<ImageAttachment> {
  const mimeType = file.type as keyof typeof formats
  if (!Object.hasOwn(formats, mimeType)) {
    throw new ValidationError({ message: '请选择 PNG、JPEG、WebP、GIF 或 BMP 图片。' })
  }
  const [extension, matches] = formats[mimeType]
  const bytes = Buffer.from(await file.arrayBuffer())
  if (!matches(bytes)) throw new ValidationError({ message: '文件内容与图片类型不符。' })

  const uploads = resolve(directory, 'uploads')
  await mkdir(uploads, { recursive: true, mode: 0o700 })
  const info = await lstat(uploads)
  if (!info.isDirectory() || (info.mode & 0o077) !== 0) {
    throw new Error('Image upload directory must be a private directory')
  }
  const timestamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')
  const filename = `${timestamp}-${randomUUID().replaceAll('-', '').slice(0, 12)}.${extension}`
  const path = join(uploads, filename)
  await writeFile(path, bytes, { mode: 0o600, flag: 'wx' })
  return { path, filename, mimeType, size: bytes.length }
}
