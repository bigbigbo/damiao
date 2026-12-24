import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context, Effect, Layer } from 'effect'
import { commitAgentHomeWrite } from './agent-home-lock.js'

function loadToken(path: string) {
  try {
    const token = readFileSync(path, 'utf8').trim()
    if (!/^[a-f0-9]{64}$/.test(token)) throw new Error(`Invalid token file: ${path}`)
    return token
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return commitAgentHomeWrite(path, () => {
      const token = randomBytes(32).toString('hex')
      writeFileSync(path, `${token}\n`, { mode: 0o600, flag: 'wx' })
      return token
    })
  }
}

export class DaemonConfig extends Context.Service<DaemonConfig, {
  directory: string
  token: string
  sqliteInMemory?: boolean
  home?: string
  piAgentDir?: string
  assetsDirectory?: string
}>()('@damiao/daemon/DaemonConfig') {
  static readonly layer = Layer.effect(this, Effect.sync(() => {
    const directory = defaultAgentHome()
    return { directory, token: loadToken(join(directory, 'token')) }
  }))
}

export const defaultAgentHome = () => resolve(process.env.DAMIAO_DIR || join(homedir(), '.damiao'))
