import { cp, mkdir, readdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const outdir = process.argv[2]
if (!outdir || !isAbsolute(outdir)) throw new Error('Expected an absolute desktop staging directory')
const root = resolve(import.meta.dirname, '..')
await mkdir(outdir, { recursive: true })
if ((await readdir(outdir)).length) throw new Error('Expected an empty desktop staging directory')

// Keep the native driver outside the JS bundle for the target Electron ABI.
// All chunks share a directory so import.meta.url also locates worker scripts and assets.
const sdk = '@earendil-works/pi-coding-agent'
await build({
  absWorkingDir: root,
  entryPoints: { daemon: 'src/edge/main.ts' },
  outdir,
  outExtension: { '.js': '.mjs' },
  platform: 'node',
  target: 'node24',
  format: 'esm',
  bundle: true,
  splitting: true,
  minify: true,
  charset: 'utf8',
  legalComments: 'external',
  external: ['better-sqlite3', sdk],
  define: { DAMIAO_BUNDLED_ASSETS: JSON.stringify('./assets/') },
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
})
await cp(join(root, 'assets'), join(outdir, 'assets'), { recursive: true })
await cp(join(root, 'src/contexts/mini-app/worker-runner.mjs'), join(outdir, 'worker-runner.mjs'))

// Pi ships a Node bundle with explicit OAuth, provider, image and extension loaders.
// Its dist/index.js package entry and the adjacent schema are resolved by pi-config-files.
const pi = resolve(dirname(fileURLToPath(import.meta.resolve(sdk))), '..')
const modules = join(outdir, 'node_modules')
const target = join(modules, sdk)
async function copyFiles(from, to, paths) {
  for (const path of paths) await cp(join(from, path), join(to, path), { recursive: true })
}
await copyFiles(pi, target, [
  'package.json', 'schemas/models.schema.json', 'dist/bundle',
  'dist/modes/interactive/theme/dark.json', 'dist/modes/interactive/theme/light.json',
])
await writeFile(join(target, 'dist/index.js'), "export * from './bundle/index.js'\n")

// These are loaded via createRequire, dynamic import or filesystem paths by Pi's bundle.
const piRequire = createRequire(join(pi, 'package.json'))
for (const [name, entry, paths] of [
  ['jiti', 'jiti/package.json', ['package.json', 'LICENSE', 'dist', 'lib/jiti.cjs']],
  ['quickjs-wasi', 'quickjs-wasi/quickjs.wasm', ['package.json', 'LICENSE', 'quickjs.wasm']],
  ['@silvia-odwyer/photon-node', '@silvia-odwyer/photon-node', [
    'package.json', 'LICENSE.md', 'photon_rs.js', 'photon_rs_bg.wasm',
  ]],
]) {
  await copyFiles(dirname(piRequire.resolve(entry)), join(modules, name), paths)
}
