import { execFile } from 'node:child_process'

export interface DesktopNotification {
  title: string
  body: string
}

const script = `on run argv
  display notification (item 2 of argv) with title (item 1 of argv)
end run`
const sanitize = (value: string, limit: number) =>
  [...value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim()].slice(0, limit).join('')

export async function notifyDesktop({ title, body }: DesktopNotification): Promise<void> {
  if (process.platform !== 'darwin') return
  if (process.env.NODE_ENV === 'test' || process.env.VITEST || process.env.NODE_TEST_CONTEXT) return
  await new Promise<void>((resolve) => {
    execFile('/usr/bin/osascript', ['-e', script, '--', sanitize(title, 80), sanitize(body, 240)],
      { timeout: 5_000 }, () => resolve())
  })
}
