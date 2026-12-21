import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { herdrWorkerFilePrompt } from '@damiao/prompts'
import type { HerdrGateway } from '../../platform/herdr-gateway.js'

type PromptResult = ReturnType<HerdrGateway['Service']['promptAgent']>
export type DispatchPrompt = (send: () => PromptResult) => PromptResult

export async function sendPrompt(gateway: HerdrGateway['Service'], target: string, prompt: string, signal?: AbortSignal,
  waitForStart?: boolean, dispatch: DispatchPrompt = (send) => send()) {
  const send = (text: string) => dispatch(() => gateway.promptAgent({ target, prompt: text, waitForStart }, signal))
  if (Buffer.byteLength(prompt) <= 16_000) return send(prompt)
  const directory = await mkdtemp(join(tmpdir(), 'damiao-prompt-'))
  const file = join(directory, 'prompt.md')
  try {
    await writeFile(file, prompt, { flag: 'wx', mode: 0o600 })
    const result = await send(herdrWorkerFilePrompt.render({ file }))
    // The worker may not read the file until after Herdr acknowledges submission.
    setTimeout(() => { void rm(directory, { recursive: true, force: true }).catch(() => {}) }, 86_400_000).unref()
    return result
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}
