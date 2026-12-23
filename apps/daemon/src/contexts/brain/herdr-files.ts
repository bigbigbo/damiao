import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { HerdrCommandFailure } from '../../platform/herdr-gateway.js'
import { redactHerdrText } from '../../platform/herdr-redaction.js'

const within = (root: string, path: string) => {
  const distance = relative(root, path)
  return distance !== '..' && !distance.startsWith(`..${sep}`) && !isAbsolute(distance)
}

async function canonicalRoots(roots: readonly string[]) {
  return (await Promise.all(roots.map((root) => realpath(root).catch(() => null)))).filter((root) => root !== null)
}

export async function authorizedHerdrDirectory(directory: string, roots: readonly string[], cwd: string | null) {
  if (!cwd || !isAbsolute(cwd)) return false
  const [home, path, allowed] = await Promise.all([realpath(directory), realpath(cwd), canonicalRoots(roots)]).catch(() => [])
  return Boolean(home && path && !within(home, path) && allowed?.some((root) => within(root, path)))
}

export async function readHerdrFile(directory: string, roots: readonly string[], input: string) {
  const forbidden = () => new HerdrCommandFailure('forbidden_path', '文件须位于会话授权目录内。')
  if (!isAbsolute(input)) throw forbidden()
  const [path, home, allowed] = await Promise.all([realpath(input), realpath(directory), canonicalRoots(roots)])
  const artifactRoot = join(home, 'artifacts')
  const artifact = within(artifactRoot, path)
  const envFile = (file: string) => file.split(sep).some((part) => part.startsWith('.env'))
  if (envFile(path) || envFile(input) || (!artifact && (within(home, path) || !allowed.some((root) => within(root, path))))) throw forbidden()
  const limit = 64 * 1024
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!(await file.stat()).isFile() || await realpath(path) !== path) throw forbidden()
    const bytes = Buffer.alloc(limit)
    const { bytesRead } = await file.read(bytes, 0, limit, 0)
    return redactHerdrText(bytes.toString('utf8', 0, bytesRead))
  } finally { await file.close() }
}
