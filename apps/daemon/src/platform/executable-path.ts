import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'

export function normalizedExecutablePath(path = process.env.PATH ?? '/usr/bin:/bin') {
  const home = homedir()
  return [...new Set([
    ...path.split(delimiter),
    join(home, '.local/bin'),
    join(home, '.npm-global/bin'),
    join(home, '.bun/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ].filter(isAbsolute))].join(delimiter)
}
