import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { herdrWorkerFilePrompt } from '@damiao/prompts'
import type { HerdrGateway } from '../../platform/herdr-gateway.js'

export async function sendPrompt(gateway: HerdrGateway['Service'], target: string, prompt: string, signal?: AbortSignal, waitForStart?: boolean) {
  if (Buffer.byteLength(prompt) <= 16_000) return gateway.promptAgent({ target, prompt, waitForStart }, signal)
  const directory = await mkdtemp(join(tmpdir(), 'damiao-prompt-'))
  const file = join(directory, 'prompt.md')
  try {
    await writeFile(file, prompt, { flag: 'wx', mode: 0o600 })
    const result = await gateway.promptAgent({ target, waitForStart, prompt: herdrWorkerFilePrompt.render({ file }) }, signal)
    // The worker may not read the file until after Herdr acknowledges submission.
    setTimeout(() => { void rm(directory, { recursive: true, force: true }).catch(() => {}) }, 86_400_000).unref()
    return result
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}
