import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

// Include notices for Pi's own pre-bundled dependencies too. Those packages
// are invisible to esbuild's output graph. Never write absolute paths.
export function writeNotices(roots, outdir) {
  const packages = new Map()
  function visit(directory) {
    const manifest = join(directory, 'package.json')
    const { name, version, license, dependencies } = JSON.parse(readFileSync(manifest, 'utf8'))
    const id = name + '@' + version
    if (packages.has(id)) return
    const files = readdirSync(directory, { withFileTypes: true })
      .filter(file => file.isFile() && /^(licen[sc]e|notice|copyright)([.-]|$)/i.test(file.name))
      .map(file => readFileSync(join(directory, file.name), 'utf8'))
    packages.set(id, [license, ...files].join('\n'))
    const require = createRequire(manifest)
    for (const dep of Object.keys(dependencies ?? {})) {
      // The packager supplies the platform-specific SQLite module and its own license.
      if (dep.startsWith('@damiao/') || dep === 'tsx' || dep === 'better-sqlite3') continue
      const path = require.resolve.paths(dep)?.map(base => join(base, dep))
        .find(path => existsSync(join(path, 'package.json')))
      if (path) visit(realpathSync(path))
    }
  }
  for (const root of roots) visit(root)
  // Pi's npm packages omit their upstream MIT text (earendil-works/pi v1.6.0).
  const pi = readFileSync(new URL('./licenses/pi.txt', import.meta.url), 'utf8')
  const notices = [...packages.keys()].sort().map(id => id + '\n' + packages.get(id))
  writeFileSync(join(outdir, 'THIRD-PARTY-NOTICES.txt'), ['@earendil-works/pi', pi, ...notices].join('\n\n'))
}
