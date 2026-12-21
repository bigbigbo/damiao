import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context, Effect, Layer } from 'effect'

function xml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

export function launchdPlist(projectDir: string, nodePath: string, stateDir?: string) {
  const argumentsXml = [nodePath, '--import', 'tsx', join(projectDir, 'src/edge/main.ts')]
    .map((argument) => `    <string>${xml(argument)}</string>`).join('\n')
  const environment = stateDir ? `
  <key>EnvironmentVariables</key>
  <dict>
    <key>DAMIAO_DIR</key>
    <string>${xml(resolve(stateDir))}</string>
  </dict>` : ''

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>local.damiao</string>
  <key>ProgramArguments</key>
  <array>
${argumentsXml}
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(projectDir)}</string>
  <key>KeepAlive</key>
  <true/>${environment}
</dict>
</plist>
`
}

export class Launchd extends Context.Service<Launchd, { plist: typeof launchdPlist }>()('@damiao/daemon/Launchd') {
  static readonly layer = Layer.succeed(this, { plist: launchdPlist })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const projectDir = fileURLToPath(new URL('../../', import.meta.url))
  process.stdout.write(Effect.runSync(Launchd.useSync((launchd) =>
    launchd.plist(projectDir, process.execPath, process.env.DAMIAO_DIR),
  ).pipe(Effect.provide(Launchd.layer))))
}
