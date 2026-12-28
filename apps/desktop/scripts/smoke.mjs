import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import electron from 'electron'
import { hostStage } from './build.mjs'

// Resolve runtime modules outside the workspace. A missed dependency must fail the test.
const home = await mkdtemp(join(tmpdir(), 'damiao-electron-'))
try {
  const root = join(home, 'app')
  await cp(hostStage, root, { recursive: true })
  execFileSync(process.execPath, [
    join(import.meta.dirname, '../../daemon/scripts/smoke-desktop.mjs'), join(root, 'daemon'), electron,
  ], { stdio: 'inherit' })
  const env = {
    HOME: home, CFFIXED_USER_HOME: home, PATH: process.env.PATH, DAMIAO_DIR: join(home, '.damiao'),
    PI_CODING_AGENT_DIR: join(home, '.pi', 'agent'),
    XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, DISPLAY: process.env.DISPLAY,
  }
  const args = process.platform === 'linux' && !env.DISPLAY ? ['--ozone-platform=headless', '--disable-gpu'] : []
  execFileSync(electron, [...args, '--user-data-dir=' + join(home, 'profile'), join(import.meta.dirname, 'smoke.cjs')], {
    env, cwd: root, stdio: 'inherit', timeout: 60_000, killSignal: 'SIGKILL',
  })
  assert.ok(existsSync(join(env.DAMIAO_DIR, 'token')))
  assert.ok(!existsSync(join(env.DAMIAO_DIR, 'daemon.lock')), 'The daemon lock was not released')
} finally {
  await rm(home, { recursive: true, force: true })
}
