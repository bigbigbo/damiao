import { execFileSync } from 'node:child_process'
import { cp, mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeNotices } from '../../../scripts/desktop/notices.mjs'
import pkg from '../package.json' with { type: 'json' }

const desktop = resolve(import.meta.dirname, '..')
const root = resolve(desktop, '../..')
export const hostStage = join(desktop, 'dist/app')

export async function build(platform, arch, packaging = false) {
  if (!['darwin', 'linux'].includes(platform) || !['arm64', 'x64'].includes(arch)) {
    throw new Error('Expected darwin or linux, arm64 or x64')
  }
  const stage = packaging ? join(desktop, 'dist/package') : hostStage
  await rm(stage, { recursive: true, force: true })
  await mkdir(stage, { recursive: true })
  const run = (file, args, env = process.env) => execFileSync(file, args, { cwd: desktop, env, stdio: 'inherit' })
  run('tsc', ['--outDir', stage])
  await writeFile(join(stage, 'package.json'), JSON.stringify({
    name: 'damiao', productName: 'Damiao', version: pkg.version, main: 'main.js', type: 'module', license: 'MIT',
  }))
  await cp(join(root, 'LICENSE'), join(stage, 'LICENSE'))
  await cp(join(root, 'apps/web/LIQUID-GLASS-LICENSE'), join(stage, 'LIQUID-GLASS-LICENSE'))
  writeNotices(['daemon', 'web'].map(app => join(root, 'apps', app)), stage)
  run('pnpm', ['--filter', '@damiao/web', 'exec', 'vite', 'build', '--mode', 'desktop', '--outDir', join(stage, 'web')], {
    ...process.env, VITE_DAEMON_URL: '',
  })
  const daemon = join(stage, 'daemon')
  run(process.execPath, [join(root, 'apps/daemon/scripts/build-desktop.mjs'), daemon])

  // v13 uses Node-API. Include only the selected prebuild, never a host node-gyp build.
  const sqlite = dirname(fileURLToPath(import.meta.resolve('better-sqlite3/package.json')))
  for (const file of ['package.json', 'LICENSE', 'lib', `prebuilds/${platform}-${arch}.node`]) {
    await cp(join(sqlite, file), join(daemon, 'node_modules/better-sqlite3', file), { recursive: true })
  }
  return stage
}
if (import.meta.main) await build(process.platform, process.arch)
