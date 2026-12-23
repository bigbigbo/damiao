import { lstat } from 'node:fs/promises'
import { mkdir, writeFile } from '../platform/fenced-files.js'
import { join } from 'node:path'
import { readMemoryFile, writeMemoryFile } from '../contexts/brain/memory-files.js'
import { initializeProactivePreferencesFile } from '../contexts/proactive/preference-file.js'

const todoGuidance = '- 主对话待办与正在办：按用户要求用 `todo` 记录和更新待办，用 `focus` 设置或清空正在办，用 `world_fact` 记录态势。准点提醒用 `schedule`，记录待办不意味着自动监控。`memory/FOCUS.md` 是只读投影，长期目标写入 `memory/GOALS.md`。'
const preferenceGuidance = '- 提醒偏好和记忆：用户对主动消息的反馈记入 `memory/PROACTIVE_PREFERENCES.md`。更新记忆文件时先读后改，原地替换旧结论。用户消息都要有简短自然的可见回复。'
const legacyCharterLines = new Map([
  ['- 主对话待办：本轮未办完、等待用户答复或承诺后续跟进的事，用 `loop_capture` 记录，已有待办的状态用 `loop_feedback` 更新。只有挂上只读探针或时间约定后，才承诺持续跟进。`memory/FOCUS.md` 是只读投影，长期目标写入 `memory/GOALS.md`。', todoGuidance],
  ['- 提醒偏好和记忆：用户在主对话明确提出提醒偏好时，用 `attention_rule` 记录。更新记忆文件时先读后改，原地替换旧结论，别存临时 Git 分支状态。用户消息都要有简短自然的可见回复。', preferenceGuidance],
  ['- 提醒偏好和记忆：用户在主对话明确提出提醒偏好时，用 `proactive_preferences` 记录。更新记忆文件时先读后改，原地替换旧结论，别存临时 Git 分支状态。用户消息都要有简短自然的可见回复。', preferenceGuidance],
])

async function writeIfMissing(path: string, content: string): Promise<void> {
  await writeFile(path, content, { mode: 0o600, flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error
  })
}

export async function scaffoldAgentHomeLayout(directory: string): Promise<void> {
  const subdirs = ['memory/journal', 'memory/archive', 'sessions', 'skills', 'connectors', 'sensors', 'apps']
  await Promise.all(subdirs.map((sub) => mkdir(join(directory, sub), { recursive: true, mode: 0o700 })))
  await initializeProactivePreferencesFile(directory)

  const charter = join(directory, 'AGENTS.md')
  await writeIfMissing(charter, [
    '# Agent Home 运行宪章 (AGENTS.md)',
    '',
    '- 角色与全量原生手脚：你拥有本机完整的原生 `read / bash / edit / write / grep / find / ls` 工具、MCP 以及 `ego-browser`、`agent-desktop` 等标准 `SKILL.md` 技能。',
    '- 常驻记忆：`memory/USER.md` 和 `memory/MEMORY.md` 只保留高优先级规则与简短索引。仓库目录地图（如 `memory/REPOS.md`）、联系人（`memory/people/`）等大块静态资料拆成子文件，按需读取。',
    '- 直接探查：只读调研、代码定位与环境排障直接用原生工具当场解决并给出证据。',
    '- 产出落点：给用户看的交付物（报告、方案、草稿、截图、导出物）写之前先调 `asset_path` 拿路径，落在 `artifacts/`；可重算的中间物用 `asset_path` 拿 `scratch/` 路径。不要写进 `/tmp` 或 `memory/`，找旧产出与资料用 `asset`。',
    todoGuidance,
    preferenceGuidance,
    '',
  ].join('\n'))
  if ((await lstat(charter)).isFile()) {
    const original = await readMemoryFile(charter)
    if (original !== undefined) {
      const updated = original.replace(/[^\r\n]+/g, (line) => legacyCharterLines.get(line) ?? line)
      if (updated !== original) await writeMemoryFile(charter, updated, async () => {
        if (await readMemoryFile(charter) !== original) throw new Error('Agent Home charter changed during migration')
      })
    }
  }

  await writeIfMissing(join(directory, 'memory', 'USER.md'), [
    '# 全局个人偏好 (USER.md)',
    '',
    '- 沟通风格：结论先行、给明确选项，不倒底层原始报错与过程噪音。',
    '- 授权边界：对外发消息、删除重要数据、强制推送等不可逆动作先确认；本地探查与隔离 Worktree 内的编码、单测免确认。',
    '',
  ].join('\n'))
}

