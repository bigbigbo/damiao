import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  ConflictError, ValidationError, type DecisionExecutionStepKey, type OrchestrationSetupProposal,
  type ProfileUpdateAnswer, type ProfileUpdateProposal,
} from '@damiao/contracts'
import type { AgentHomeConfigLock } from '../../platform/agent-home-config-lock.js'
import type { CapabilitySettings } from './capabilities.js'
import { maxOrchestrationFileBytes } from './orchestration-prefs.js'
import { defaultSoul, formatSoulMarkdown, parseSoulText } from './soul.js'

const begin = '<!-- damiao:onboarding-profile:start -->'
const end = '<!-- damiao:onboarding-profile:end -->'
const labels = {
  soul: '助手名称与语气 (SOUL.md)',
  user_md: '你的称呼与偏好 (USER.md)',
  orchestration_md: '编排规则 (ORCHESTRATION.md)',
  herdr_skill: 'Herdr 派工技能 (skills.json)',
} satisfies Record<DecisionExecutionStepKey, string>

export interface FileTarget {
  readonly stepKey: DecisionExecutionStepKey
  readonly baselineSha256: string
  readonly targetSha256: string
  readonly bytes: string
}

export const stepLabel = (key: DecisionExecutionStepKey) => labels[key]
export const normalizeProfileDraft = (draft: ProfileUpdateAnswer): ProfileUpdateAnswer => ({
  assistantName: draft.assistantName.trim(), personality: draft.personality.trim(),
  userPreferredName: draft.userPreferredName?.trim() ?? null,
  userPreferenceBullets: draft.userPreferenceBullets.map((line) => line.trim()),
})
const errno = (error: unknown) => (error as NodeJS.ErrnoException).code
const sha = (bytes: Buffer | null) => bytes === null ? 'missing' : createHash('sha256').update(bytes).digest('hex')
const changed = () => new ConflictError({ code: 'baseline_changed', message: '配置基线已变化。请在对话中生成新草稿后确认。' })

function readBytes(path: string, maxBytes = 1024 * 1024): Buffer | null {
  let fd: number
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) } catch (error) {
    if (errno(error) === 'ENOENT') return null
    throw error
  }
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.size > maxBytes) throw new ValidationError({ message: '配置文件不是普通文件，或超过大小上限。' })
    const bytes = Buffer.allocUnsafe(info.size + 1)
    let length = 0
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null)
      if (count === 0) break
      length += count
    }
    if (length > info.size) throw new ConflictError({ message: '配置文件正在更新，请重试。' })
    return bytes.subarray(0, length)
  } finally { closeSync(fd) }
}

function target(stepKey: DecisionExecutionStepKey, before: Buffer | null, after: Buffer): FileTarget {
  return { stepKey, baselineSha256: sha(before), targetSha256: sha(after), bytes: after.toString('base64') }
}

export function mergeManagedUserSection(before: Buffer, draft: ProfileUpdateAnswer) {
  // Latin-1 keeps offsets in bytes even for non-UTF-8 text outside the managed section.
  const offset = before.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? 3 : 0
  const raw = before.subarray(offset).toString('latin1')
  const opening = [...raw.matchAll(/^<!-- damiao:onboarding-profile:start -->\r?$/gm)]
  const closing = [...raw.matchAll(/^<!-- damiao:onboarding-profile:end -->\r?$/gm)]
  const start = opening[0] && opening[0].index + offset
  const close = closing[0] && closing[0].index + offset
  if ((start !== undefined || close !== undefined)
    && (opening.length !== 1 || closing.length !== 1 || start === undefined || close === undefined || close <= start)) {
    throw new ValidationError({ message: 'USER.md 的受管区块标记不完整或重复，请先在本地修复。' })
  }
  const stop = close === undefined ? undefined : close + end.length
  const eol = (start === undefined ? raw : raw.slice(start - offset, stop! - offset)).includes('\r\n') ? '\r\n' : '\n'
  const managed = [
    begin, '## 称呼与协作偏好',
    ...(draft.userPreferredName ? [`- 称呼：${draft.userPreferredName}`] : []),
    ...draft.userPreferenceBullets.map((line) => `- ${line}`), end,
  ].join(eol)
  const after = start === undefined
    ? Buffer.concat([before, Buffer.from(`${before.length ? eol + eol : ''}${managed}${eol}`)])
    : Buffer.concat([before.subarray(0, start), Buffer.from(managed), before.subarray(stop)])
  return { after, previous: start === undefined ? '' : before.subarray(start, stop).toString('utf8'), managed }
}

function durableWrite(path: string, bytes: Buffer) {
  const fd = openSync(path, 'wx', 0o600)
  try { writeFileSync(fd, bytes); fsyncSync(fd) } finally { closeSync(fd) }
}

function syncDirectory(path: string) {
  const fd = openSync(path, constants.O_RDONLY)
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

function privateDirectory(path: string) {
  mkdirSync(path, { mode: 0o700, recursive: true })
  const info = lstatSync(path)
  const uid = process.getuid?.()
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 || (uid !== undefined && info.uid !== uid)) {
    throw new Error('Backup directory is not private')
  }
}

export function makeOnboardingProposalFiles(directory: string, capabilities: CapabilitySettings, lock: AgentHomeConfigLock['Service']) {
  const paths: Record<DecisionExecutionStepKey, string> = {
    soul: join(directory, 'SOUL.md'), user_md: join(directory, 'memory/USER.md'),
    orchestration_md: join(directory, 'memory/ORCHESTRATION.md'), herdr_skill: capabilities.skillsFile,
  }
  const read = (key: DecisionExecutionStepKey) => {
    const parent = lstatSync(dirname(paths[key]), { throwIfNoEntry: false })
    if ((key === 'user_md' || key === 'orchestration_md') && parent && !parent.isDirectory()) {
      throw new ValidationError({ message: '记忆目录必须是 Agent Home 内的普通目录。' })
    }
    return readBytes(paths[key], key === 'orchestration_md' ? maxOrchestrationFileBytes : undefined)
  }
  const skillState = () => {
    try { return capabilities.herdrEnabled() } catch (error) {
      if (error instanceof ValidationError) return null
      throw error
    }
  }
  const profile = (draft: ProfileUpdateAnswer) => {
    const soul = read('soul')
    const user = read('user_md')
    const soulAfter = formatSoulMarkdown({ name: draft.assistantName, personality: draft.personality })
    const { after, previous, managed } = mergeManagedUserSection(user ?? Buffer.alloc(0), draft)
    return {
      baseline: { soul: sha(soul), userMd: sha(user) },
      preview: {
        soulBefore: formatSoulMarkdown(soul ? parseSoulText(soul.toString('utf8')) : defaultSoul),
        soulAfter, userManagedBefore: previous, userManagedAfter: managed,
      },
      targets: [target('soul', soul, Buffer.from(soulAfter)), target('user_md', user, after)],
    }
  }
  return {
    profile,
    orchestrationBaseline: () => ({
      orchestration: sha(read('orchestration_md')), skills: sha(read('herdr_skill')), skillEnabled: skillState(),
    }),
    profileTargets(proposal: ProfileUpdateProposal) {
      if (sha(read('soul')) !== proposal.baseline.soul || sha(read('user_md')) !== proposal.baseline.userMd) throw changed()
      const next = profile(proposal.draft)
      if (next.baseline.soul !== proposal.baseline.soul || next.baseline.userMd !== proposal.baseline.userMd) throw changed()
      return next.targets
    },
    orchestrationTargets(proposal: OrchestrationSetupProposal, enableHerdr: boolean) {
      const before = read('orchestration_md')
      if (sha(before) !== proposal.baseline.orchestration) throw changed()
      const targets = [target('orchestration_md', before, Buffer.from(proposal.content))]
      if (enableHerdr) {
        const skills = read('herdr_skill')
        const enabled = skillState()
        if (sha(skills) !== proposal.baseline.skills || enabled !== proposal.baseline.skillEnabled) throw changed()
        if (enabled === null) throw new ValidationError({ message: '请先修复 skills.json，或选择仅保存编排规则。' })
        const saved: unknown = skills ? JSON.parse(skills.toString('utf8')) : undefined
        if (skills && (!saved || typeof saved !== 'object' || Array.isArray(saved))) throw changed()
        targets.push(target('herdr_skill', skills, Buffer.from(`${JSON.stringify({ ...saved as object, herdr: true }, null, 2)}\n`)))
      }
      return targets
    },
    fact({ stepKey, baselineSha256, targetSha256 }: FileTarget) {
      const current = sha(read(stepKey))
      if (current === targetSha256 && (stepKey !== 'herdr_skill' || skillState() === true)) return 'applied'
      return current === baselineSha256 ? 'pending' : 'failed_conflict'
    },
    apply(decisionId: string, file: FileTarget, nonce: string) {
      return lock.commit(() => {
        if (!/^[a-zA-Z0-9_-]+$/.test(decisionId)) throw new Error('Invalid backup directory name')
        const { stepKey, baselineSha256 } = file
        const before = read(stepKey)
        const current = sha(before)
        if (current === file.targetSha256) return true
        if (current !== baselineSha256) return false
        const root = join(directory, 'config-backups')
        const folder = join(root, decisionId)
        privateDirectory(root)
        privateDirectory(folder)
        const backup = join(folder, stepKey)
        try { durableWrite(backup, before ?? Buffer.alloc(0)) } catch (error) {
          if (errno(error) !== 'EEXIST') throw error
          const original = readBytes(backup)
          if (original === null || (before === null ? original.length !== 0 : !original.equals(before))) {
            throw new Error('Original backup does not match the authorized baseline')
          }
        }
        syncDirectory(folder)
        syncDirectory(root)
        syncDirectory(directory)
        const path = paths[stepKey]
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
        const temp = `${path}.${nonce}.tmp`
        try {
          durableWrite(temp, Buffer.from(file.bytes, 'base64'))
          if (sha(read(stepKey)) !== baselineSha256) return false
          renameSync(temp, path)
          syncDirectory(dirname(path))
          return true
        } finally { rmSync(temp, { force: true }) }
      })
    },
  }
}
