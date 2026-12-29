import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Message } from '@damiao/contracts'
import type { DeclinableCapability } from '@damiao/contracts'
import { brainSystemPrompt, brainUserPrompt, capabilityGapHintPrompt, standingContextPrompt, type CapabilityGapSnapshot } from '@damiao/prompts'
import { proactivePreferencesFile, readProactivePreferencesFile } from '../proactive/preference-file.js'
import type { HerdrPromptEnvironment, TurnContext } from './domain.js'
import { standingMarkdownLimits } from './memory-files.js'

export function buildUserPrompt(context: TurnContext, currentTimeUtc?: string): string {
  return brainUserPrompt.render({
    content: context.message.content,
    quotedMessage: context.quotedMessage,
    ...(currentTimeUtc !== undefined ? { currentTimeUtc } : {}),
  })
}

export const DEFAULT_TAIL_CHAR_BUDGET = 70_000

/** The newest messages that fit the character budget; at least the latest one is always kept. */
export function tailWithinBudget(messages: readonly Message[], tailCharBudget = DEFAULT_TAIL_CHAR_BUDGET): readonly Message[] {
  const budget = Math.max(1, Math.floor(tailCharBudget))
  let used = 0
  let start = messages.length
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const length = messages[index]!.content.length
    if (start < messages.length && used + length > budget) break
    used += length
    start = index
  }
  return messages.slice(start)
}

export function herdrReady(environment?: HerdrPromptEnvironment) {
  return environment?.skillEnabled === true && environment.state === 'ready'
}

export function renderCapabilityGapHint({
  enabledConnectorsCount, disabledConnectorsCount, enabledSensorsCount, herdrState, discoveredSkillsCount,
}: Omit<CapabilityGapSnapshot, 'declinedCapabilities'>, declinedCapabilities: readonly DeclinableCapability[]) {
  return capabilityGapHintPrompt.render({
    enabledConnectorsCount, disabledConnectorsCount, enabledSensorsCount, herdrState, discoveredSkillsCount, declinedCapabilities,
  })
}

export function buildSystemPrompt(scope: 'main' | 'side_chat', environment?: HerdrPromptEnvironment): string {
  if (!environment) return brainSystemPrompt.render({ scope })
  const { state, skillEnabled, binaryPath, orchestration } = environment
  return brainSystemPrompt.render({ scope, environment: { state, skillEnabled, binaryPath, orchestration } })
}

export async function loadStandingMarkdownFromDir(
  directory: string,
  options?: {
    readonly scope?: 'main' | 'side_chat'
    readonly proactiveIndex?: string | null
  },
): Promise<string> {
  const isSideChat = options?.scope === 'side_chat'
  const proactiveIndex = isSideChat ? null : options?.proactiveIndex ?? null
  const read = (relativePath: string) => readFile(join(directory, relativePath), 'utf8').catch(() => null)
  const [agentsMd, userMd, memoryMd, goalsMd, focusMd, orchestrationMd, preferencesMd, peopleIndex] = await Promise.all([
    read('AGENTS.md'),
    read('memory/USER.md'),
    read('memory/MEMORY.md'),
    isSideChat ? null : read('memory/GOALS.md'),
    isSideChat ? null : read('memory/FOCUS.md'),
    isSideChat ? null : read('memory/ORCHESTRATION.md'),
    isSideChat ? null : readProactivePreferencesFile(directory).catch(() => null),
    isSideChat ? null : read('memory/people/INDEX.md'),
  ])
  const sections: { label: string; text: string; truncated?: boolean }[] = []
  const warnings: { file: string; size: number; limit: number; bytes: boolean }[] = []
  const append = (file: keyof typeof standingMarkdownLimits, raw: string | null | undefined, label = file as string) => {
    const text = raw?.trim()
    if (!text) return
    const limit = standingMarkdownLimits[file]
    const bytes = file === proactivePreferencesFile ? Buffer.from(text) : undefined
    const size = bytes?.length ?? text.length
    if (!isSideChat && size > limit * 0.8) {
      warnings.push({ file, size, limit, bytes: Boolean(bytes) })
    }
    const bounded = bytes ? new TextDecoder().decode(bytes.subarray(0, limit), { stream: true }) : text.slice(0, limit)
    sections.push({ label, text: bounded, truncated: isSideChat && text.length > limit })
  }
  append('AGENTS.md', agentsMd)
  append('USER.md', userMd)
  append('MEMORY.md', memoryMd)
  if (!isSideChat) {
    append('FOCUS.md', focusMd, 'FOCUS.md (只读投影)')
    append('ORCHESTRATION.md', orchestrationMd)
    append(proactivePreferencesFile, preferencesMd)
    append('people/INDEX.md', peopleIndex)
    const hasGoals = Boolean(goalsMd?.replace(/^#.*$/gmu, '').replace(/^（.*）$/gmu, '').trim())
    if (goalsMd && hasGoals) sections.push({ label: 'GOALS.md (长期目标)', text: goalsMd.trim().slice(0, standingMarkdownLimits['FOCUS.md']) })
  }
  return standingContextPrompt.render({ directory, sections, proactiveIndex, warnings })
}
