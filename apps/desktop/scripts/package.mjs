import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { packager } from '@electron/packager'
import png2icons from 'png2icons'
import checksums from 'electron/checksums.json' with { type: 'json' }
import pkg from '../package.json' with { type: 'json' }
import { build } from './build.mjs'

const arch = process.argv[2] ?? process.arch
const version = pkg.devDependencies.electron
const out = resolve(import.meta.dirname, '../out')
const electronZipDir = process.env.ELECTRON_ZIP_DIR
if (!['arm64', 'x64'].includes(arch)) throw new Error('Expected arm64 or x64')
if (electronZipDir) {
  // Packager normally checks downloads, but trusts a caller-provided ZIP directory.
  const file = `electron-v${version}-darwin-${arch}.zip`
  const digest = createHash('sha256').update(await readFile(join(electronZipDir, file))).digest('hex')
  if (digest !== checksums[file]) throw new Error('Unexpected Electron checksum')
}

const stage = await build('darwin', arch, true)
const icon = resolve(stage, '../Damiao.icns')
const png = await readFile(join(stage, 'web/favicon-192x192.png'))
await writeFile(icon, png2icons.createICNS(png, png2icons.BICUBIC, 0))

async function prepareRuntime({ buildPath }) {
  const contents = join(buildPath, 'Electron.app/Contents')
  const resources = join(contents, 'Resources')
  const framework = join(contents, 'Frameworks/Electron Framework.framework/Versions/A/Resources')
  for (const directory of [resources, framework]) {
    for (const name of await readdir(directory)) {
      if (name.endsWith('.lproj') && !/^(en|zh)[_.]/.test(name)) {
        await rm(join(directory, name), { recursive: true })
      }
    }
  }
  for (const name of ['LICENSE', 'LICENSES.chromium.html']) {
    await cp(join(buildPath, name), join(resources, 'electron-' + name))
  }
}

const [folder] = await packager({
  name: 'Damiao', appBundleId: 'io.github.bigbigbo.damiao', appCategoryType: 'public.app-category.productivity',
  dir: stage, out, platform: 'darwin', arch, icon, overwrite: true,
  // The child runs directly from disk. The staged tree already contains only runtime files.
  asar: false, prune: false, electronVersion: version, electronZipDir,
  afterExtract: [prepareRuntime],
})
const bundle = 'Damiao.app'
const base = join(out, `Damiao-${pkg.version}-darwin-${arch}`)
const run = (cmd, ...args) => execFileSync(cmd, args, { cwd: folder, stdio: 'inherit' })
if (process.platform === 'darwin') {
  // Local testing signature. Public distribution needs Developer ID and notarization.
  run('codesign', '--force', '--deep', '--sign', '-', bundle)
  run('codesign', '--verify', '--deep', '--strict', bundle)
} else {
  console.warn('Cross-build only: unsigned. Build on macOS for ad-hoc signing and verification.')
}
const archive = base + '.zip'
await rm(archive, { force: true })
run('zip', '-q', '-9', '-y', '-r', archive, bundle)
run('unzip', '-tq', archive)
await checksum(archive)

// A solid archive compresses the repeated code and resources across files.
if (process.argv[3] === '--xz') {
  const compact = base + '.tar.xz'
  execFileSync('tar', ['-cJf', compact, bundle], {
    cwd: folder, stdio: 'inherit', env: { ...process.env, XZ_OPT: '-7 -T1' },
  })
  execFileSync('tar', ['-tJf', compact], { stdio: ['ignore', 'ignore', 'inherit'] })
  await checksum(compact)
}

async function checksum(path) {
  const digest = createHash('sha256').update(await readFile(path)).digest('hex')
  await writeFile(path + '.sha256', digest + '  ' + basename(path) + '\n')
  console.log(`${path} (${((await stat(path)).size / 1e6).toFixed(2)} MB)`)
}
