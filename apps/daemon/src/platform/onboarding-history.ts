import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { defaultAssistantSoul } from '@damiao/contracts'

export const userMemoryTemplate = [
  '# 全局个人偏好 (USER.md)',
  '',
  '- 沟通风格：结论先行、给明确选项，不倒底层原始报错与过程噪音。',
  '- 授权边界：对外发消息、删除重要数据、强制推送等不可逆动作先确认；本地探查与隔离 Worktree 内的编码、单测免确认。',
  '',
].join('\n')

export const normalizeOnboardingText = (text: string) => text.replace(/\r\n/g, '\n').trim()
const soulTemplate = `---\nname: ${defaultAssistantSoul.name}\n---\n\n${defaultAssistantSoul.personality}`
const read = (directory: string, path: string) => {
  try { return normalizeOnboardingText(readFileSync(join(directory, path), 'utf8')) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return ''
  }
}

export function hasOnboardingHistory(directory: string, upgrading: boolean) {
  const soul = read(directory, 'SOUL.md')
  const user = read(directory, 'memory/USER.md')
  const brain = upgrading && read(directory, 'brain-config.json')
  if (brain) {
    try {
      const { provider, modelId } = JSON.parse(brain) ?? {}
      if (typeof provider === 'string' && provider.trim() && typeof modelId === 'string' && modelId.trim()) return true
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
    }
  }
  if ((soul && soul !== normalizeOnboardingText(soulTemplate))
    || (user && user !== normalizeOnboardingText(userMemoryTemplate))
    || read(directory, 'memory/ORCHESTRATION.md')) return true
  try { return readdirSync(join(directory, 'sessions')).some((name) => name.endsWith('.jsonl') || !name.startsWith('.')) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return false
  }
}
