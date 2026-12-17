import assert from 'node:assert/strict'
import fs, { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { archiveOldClosedFocusItems } from '../src/contexts/brain/focus-store.js'
import { loadStandingMarkdownFromDir, systemPrompt } from '../src/contexts/brain/infra.js'
import { createMemorySnapshot, restoreMemorySnapshot, runMemoryMetabolism, validateConsolidationResult } from '../src/contexts/brain/memory-metabolism.js'
import { scaffoldAgentHomeLayout } from '../src/edge/agent-home.js'

const now = new Date('2026-11-30T12:00:00Z')
const focus = '# Focus\r\n\r\n## 目标\r\n- 保持这个目标  \r\n\r\n## 在跟的事\r\n### [F-01] 活跃\r\n- 手写字段：不要丢  \r\n\r\n## 已关闭\r\n\r\n'
const oversizedFocus = focus.replace('活跃', '活'.repeat(8300))
const oldFocus = '### [F-02] 2026-09-10 建立\r\n- 上次核实：2026-09-20\r\n- 关闭结论（2026-10-30）：已交付\r\n'
const recentFocus = '### [F-03] 2026-09-10 建立\r\n- 关闭结论（2026-10-31）：刚满 30 天\r\n'
const legacyOld = '- 2026-09-24 已关闭旧事项\r\n  附注保留\r\n'
const undated = '- 未写日期的事项\r\n- 2026-09-31 非法日期\r\n'
const privateSection = '## 私人分区\r\n- 2026-08-03 仍保留\r\n'
const ruleJournal = '### 明确规则\n2026-11-29\n> 不要在 09:00 前通知 Casey。\n'
const rule = { file: 'USER.md', kind: '规则', anchors: [{ date: '2026-11-29', quote: '不要在 09:00 前通知 Casey。' }] }
const promotedRule = '- 规则：2026-11-29 原话：「不要在 09:00 前通知 Casey。」'

async function home(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'memory-metabolism-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  return {
    directory,
    read: (path: string) => readFile(join(directory, path), 'utf8'),
    write: async (path: string, text: string) => {
      const target = join(directory, path)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, text)
    },
  }
}

test('standing Markdown reports 80% and truncation and skips the Focus projection', async (context) => {
  const { directory, write } = await home(context)
  await write('AGENTS.md', 'a'.repeat(3276))
  await write('memory/USER.md', 'u'.repeat(4916))
  await write('memory/MEMORY.md', 'm'.repeat(6144) + 'TAIL')
  await write('memory/FOCUS.md', focus + '- ' + 'c'.repeat(12000))
  const first = await loadStandingMarkdownFromDir(directory)
  assert.match(first, /USER\.md：4916 字符，上限 6144，未截断/u)
  assert.match(first, /MEMORY\.md：6148 字符，上限 6144，已截断/u)
  assert.doesNotMatch(first, /TAIL|AGENTS\.md：|FOCUS\.md：|c{50}/u)
  await write('AGENTS.md', 'a'.repeat(3277))
  await write('memory/FOCUS.md', focus.replace('活跃', '活'.repeat(9000)))
  const second = await loadStandingMarkdownFromDir(directory)
  assert.match(second, /AGENTS\.md：3277 字符，上限 4096，未截断/u)
  assert.doesNotMatch(second, /FOCUS\.md：|活{20}/u)
  assert.match(systemPrompt, /memory\/journal\/YYYY-MM-DD\.md.*> .*日志只追加/u)
})

test('side chat reads only shared standing Markdown and reports only actual truncation', async (context) => {
  const { directory, write } = await home(context)
  await Promise.all([
    write('AGENTS.md', 'Agent charter'),
    write('memory/USER.md', 'u'.repeat(6144)),
    write('memory/MEMORY.md', 'Shared reference index'),
    write('PROACTIVE_PREFERENCES.md', '每天最多: 2 条'),
    write('memory/FOCUS.md', oversizedFocus.replace('### [F-01] ', '### [F-01] Private tracking item ')),
  ])
  const main = await loadStandingMarkdownFromDir(directory, { scope: 'main' })
  assert.equal(main, await loadStandingMarkdownFromDir(directory))
  assert.doesNotMatch(main, /PROACTIVE_PREFERENCES\.md|FOCUS\.md|Private tracking item/u)

  const originalReadFile = fs.readFile
  const diskReads = context.mock.method(fs, 'readFile', originalReadFile)
  syncBuiltinESMExports()
  try {
    const side = await loadStandingMarkdownFromDir(directory, { scope: 'side_chat' })
    assert.equal(side, await loadStandingMarkdownFromDir(directory, { scope: 'side_chat' }))
    assert.match(side, /## AGENTS\.md\nAgent charter[\s\S]*## USER\.md\nu+[\s\S]*## MEMORY\.md\nShared reference index/)
    assert.doesNotMatch(side, /PROACTIVE_PREFERENCES\.md|FOCUS\.md|Private tracking item|常驻文件体积预警|整理前先读原文件|注入已截断/u)

    await write('memory/USER.md', 'u'.repeat(6144) + 'USER_TAIL')
    const truncated = await loadStandingMarkdownFromDir(directory, { scope: 'side_chat' })
    assert.match(truncated, /## USER\.md\nu{6144}\n\n（注入已截断，需要完整内容可按需 `read`）\n\n## MEMORY\.md/u)
    assert.doesNotMatch(truncated, /USER_TAIL|常驻文件体积预警|整理前先读原文件/u)
    const sharedPaths = ['AGENTS.md', 'memory/USER.md', 'memory/MEMORY.md'].map((path) => join(directory, path))
    assert.deepEqual(diskReads.mock.calls.map(({ arguments: [path] }) => path), [...sharedPaths, ...sharedPaths, ...sharedPaths])
  } finally {
    context.mock.restoreAll()
    syncBuiltinESMExports()
  }
})

test('new Agent Home seeds journal, archive and compact memory guidance without overwriting existing files', async (context) => {
  const { directory, read, write } = await home(context)
  await scaffoldAgentHomeLayout(directory)
  for (const path of ['memory/journal', 'memory/archive']) assert.ok((await stat(join(directory, path))).isDirectory())
  const charter = await read('AGENTS.md')
  assert.match(charter, /memory\/USER\.md.*memory\/MEMORY\.md.*简短索引.*memory\/REPOS\.md.*memory\/people\/.*按需读取/u)
  assert.doesNotMatch(charter, /项目路径直接查/u)
  assert.match(charter, /主对话待办.*`todo`.*`focus`/u)
  assert.match(charter, /`memory\/FOCUS\.md` 是只读投影，长期目标写入 `memory\/GOALS\.md`/u)
  assert.match(charter, /主对话明确提出提醒偏好时，用 `proactive_preferences`/u)
  assert.doesNotMatch(charter, /register_recheck|PROACTIVE_PREFERENCES\.md/u)
  await write('AGENTS.md', 'existing charter')
  await scaffoldAgentHomeLayout(directory)
  assert.equal(await read('AGENTS.md'), 'existing charter')
})

test('Agent Home upgrades only the retired stock charter lines', async (context) => {
  const { directory, read, write } = await home(context)
  const personal = '# My charter\r\n- 自定义规则保持不动。'
  await write('AGENTS.md', `${personal}\r\n- 提醒偏好和记忆：用户在主对话明确提出提醒偏好时，用 \`attention_rule\` 记录。更新记忆文件时先读后改，原地替换旧结论，别存临时 Git 分支状态。用户消息都要有简短自然的可见回复。\r\n`)
  await scaffoldAgentHomeLayout(directory)
  const updated = await read('AGENTS.md')
  assert.ok(updated.startsWith(`${personal}\r\n`))
  assert.match(updated, /用 `proactive_preferences` 记录/)
  assert.doesNotMatch(updated, /attention_rule/)
  await scaffoldAgentHomeLayout(directory)
  assert.equal(await read('AGENTS.md'), updated)
})

const repoHeading = '## 仓库目录'
const repoSection = `${repoHeading}\r\n| 仓库 | 路径 |\r\n| --- | --- |\r\n${Array.from({ length: 110 }, (_, index) => `| 项目${index} | /work/${'long-repository-directory/'.repeat(2)}${index} |\r\n`).join('')}`
const repoMove = { file: 'USER.md', target: 'REPOS.md', heading: repoHeading } as const
const standingRule = '# 偏好\r\n\r\n## 授权\r\n- 对外发消息先确认。\r\n\r\n'
const moveProposal = (move: { file: string; target: string; heading: string }) =>
  JSON.stringify({ promotions: [], archives: [], references: [move] })

test('weekly maintenance moves an oversized reference section verbatim, appending to an existing file without needing a journal', async (context) => {
  const { directory, read, write } = await home(context)
  const original = `${standingRule}${repoSection}`
  await write('memory/USER.md', original)
  await write('memory/REPOS.md', '# Existing maps\n\n- original entry\n')
  assert.match(await loadStandingMarkdownFromDir(directory), /USER\.md：\d+ 字符，上限 6144，已截断/u)
  const result = await runMemoryMetabolism(directory, now, async (prompt) => {
    assert.match(prompt, /80%.*REPOS\.md/u)
    return moveProposal(repoMove)
  })
  assert.equal(result.status, 'consolidated')
  assert.equal(await read('memory/USER.md'), `${standingRule}${repoHeading}\r\n- 详见 [memory/REPOS.md](REPOS.md)。\r\n`)
  assert.equal(await read('memory/REPOS.md'), `# Existing maps\n\n- original entry\n\r\n\r\n${repoSection}`)
  assert.doesNotMatch(await loadStandingMarkdownFromDir(directory), /long-repository-directory|USER\.md：/u)
  const [snapshot] = await readdir(join(directory, 'memory/.snapshots'))
  assert.equal(await read(`memory/.snapshots/${snapshot}/USER.md`), original)
  assert.equal(await read(`memory/.snapshots/${snapshot}/REPOS.md`), '# Existing maps\n\n- original entry\n')
})

test('a warning below the hard limit can create a dedicated reference file', async (context) => {
  const { directory, read, write } = await home(context)
  const section = `## 字段对照\n- alpha: ${'a'.repeat(2500)}\n- beta: ${'b'.repeat(2500)}\n`
  await write('memory/MEMORY.md', standingRule + section)
  assert.match(await loadStandingMarkdownFromDir(directory), /MEMORY\.md：\d+ 字符，上限 6144，未截断/u)
  const result = await runMemoryMetabolism(directory, now, async () => moveProposal({
    file: 'MEMORY.md', target: 'REFERENCES.md', heading: '## 字段对照',
  }))
  assert.equal(result.status, 'consolidated')
  assert.equal(await read('memory/REFERENCES.md'), section)
  assert.match(await read('memory/MEMORY.md'), /\[memory\/REFERENCES\.md\]\(REFERENCES\.md\)/u)
})

test('reference moves reject unsafe targets, short sources and unbacked destination writes', async (context) => {
  const { directory, read, write } = await home(context)
  const original = `${standingRule}${repoSection}`
  const before = { 'USER.md': original }
  assert.match(validateConsolidationResult(before, { ...before, 'REPOS.md': repoSection }).join(), /cannot change/u)
  assert.match(validateConsolidationResult(before, { ...before, 'REPOS.md': repoSection }, [repoMove]).join(), /keep its index/u)
  assert.match(validateConsolidationResult({ 'USER.md': `${standingRule}## 仓库目录\n- A\n- B\n` }, {}, [repoMove]).join(), /oversized/u)
  const next = `${repoHeading}\r\n- 详见 [memory/REPOS.md](REPOS.md)。\r\n`
  assert.match(validateConsolidationResult(before, { 'USER.md': next, 'REPOS.md': repoSection }, [repoMove]).join(), /removed unrelated/u)
  await write('memory/USER.md', original)
  const result = await runMemoryMetabolism(directory, now, async () => moveProposal({ ...repoMove, target: '../REPOS.md' }))
  assert.equal(result.status, 'failed')
  assert.equal(await read('memory/USER.md'), original)
  await assert.rejects(read('REPOS.md'), { code: 'ENOENT' })
})

test('a failed source write rolls back newly created reference files', async (context) => {
  const { directory, read, write } = await home(context)
  const original = `${standingRule}${repoSection}`
  await write('memory/MEMORY.md', original)
  const rename = fs.rename
  context.mock.method(fs, 'rename', async (source: string, target: string) => {
    if (target === join(directory, 'memory/MEMORY.md')) throw new Error('forced standing write failure')
    await rename(source, target)
  })
  syncBuiltinESMExports()
  try {
    const result = await runMemoryMetabolism(directory, now, async () => moveProposal({ ...repoMove, file: 'MEMORY.md' }))
    assert.deepEqual(result, { status: 'failed', error: 'forced standing write failure' })
    assert.equal(await read('memory/MEMORY.md'), original)
    await assert.rejects(read('memory/REPOS.md'), { code: 'ENOENT' })
  } finally {
    context.mock.restoreAll()
    syncBuiltinESMExports()
  }
})

test('archives only old closed Focus entries, retains raw active content, and appends by month', async (context) => {
  const { directory, read, write } = await home(context)
  await write('memory/FOCUS.md', focus + oldFocus + '\r\n' + recentFocus + '\r\n' + legacyOld + '\r\n' + undated + privateSection)
  await write('memory/archive/focus-2026-10.md', '# Keep this\n\n- Earlier archive\n')
  assert.equal(await archiveOldClosedFocusItems(directory, now), 2)
  const retained = await read('memory/FOCUS.md')
  assert.equal(retained, focus + '\r\n' + recentFocus + '\r\n\r\n' + undated + privateSection)
  const october = await read('memory/archive/focus-2026-10.md')
  assert.ok(october.startsWith('# Keep this\n\n- Earlier archive\n'))
  assert.ok(october.includes(oldFocus.trimEnd()))
  assert.ok((await read('memory/archive/focus-2026-09.md')).includes(legacyOld.trimEnd()))
  assert.equal(await archiveOldClosedFocusItems(directory, now), 0)
  assert.equal(await read('memory/archive/focus-2026-10.md'), october)
})

test('closed cards use explicit closure dates and keep dated fields after blank lines with the card', async (context) => {
  const { directory, read, write } = await home(context)
  const oldFullWidth = '### [F-04] 已关闭\r\n\r\n\r\n- 上次核实：2026-09-20\r\n- 关闭结论 ：2026-10-25 已交付\r\n'
  const oldAscii = '#### [F-05] 已关闭\r\n- 关闭结论: 2026-10-28 已交付\r\n'
  const recent = '### [F-06] 2026-09-10 建立\r\n\r\n- 上次核实：2026-09-20\r\n- 关闭结论：2026-11-28 已交付\r\n'
  const noDate = '#### [F-07] 2026-09-10 建立\r\n\r\n\r\n- 上次核实：2026-09-20\r\n- 关闭结论：已交付\r\n'
  const noClosure = '### [F-08] 2026-08-03 建立\r\n- 已交付\r\n'
  await write('memory/FOCUS.md', focus + oldFullWidth + oldAscii + recent + noDate + noClosure)
  assert.equal(await archiveOldClosedFocusItems(directory, now), 2)
  assert.equal(await read('memory/FOCUS.md'), focus + recent + noDate + noClosure)
  const archive = await read('memory/archive/focus-2026-10.md')
  assert.ok(archive.includes(oldFullWidth.trimEnd()))
  assert.ok(archive.includes(oldAscii.trimEnd()))
  await assert.rejects(read('memory/archive/focus-2026-09.md'), { code: 'ENOENT' })
})

test('snapshot copies managed memory and retains 10; restore leaves the journal untouched', async (context) => {
  const { directory, read, write } = await home(context)
  await write('memory/USER.md', 'original')
  await write('memory/people/team/Lee.md', 'Lee')
  await write('memory/archive/existing.md', 'old archive')
  let snapshot = ''
  for (let index = 0; index < 11; index++) snapshot = await createMemorySnapshot(directory, new Date(now.getTime() + index * 1000))
  const snapshots = await readdir(join(directory, 'memory/.snapshots'))
  assert.equal(snapshots.length, 10)
  assert.ok(!snapshots.some((name) => name.startsWith('2026-11-30T12-00-00.000Z')))
  assert.equal(await readFile(join(snapshot, 'people/team/Lee.md'), 'utf8'), 'Lee')
  await write('memory/USER.md', 'damaged')
  await write('memory/MEMORY.md', 'new')
  await write('memory/archive/existing.md', 'later archive')
  await write('memory/journal/2026-11-30.md', 'journal kept')
  await restoreMemorySnapshot(directory, snapshot)
  assert.equal(await read('memory/USER.md'), 'original')
  assert.equal(await read('memory/archive/existing.md'), 'old archive')
  assert.equal(await read('memory/journal/2026-11-30.md'), 'journal kept')
  await assert.rejects(read('memory/MEMORY.md'), { code: 'ENOENT' })
})

test('validation rejects blanks, oversized files, data loss, invented quotes and same-day repeats', () => {
  const oldLine = `- ${'a'.repeat(100)}`
  const before = { 'USER.md': `# User\n${oldLine}\n`, 'journal/2026-11-29.md': ruleJournal }
  assert.match(validateConsolidationResult(before, { 'USER.md': '' }).join(), /empty/u)
  assert.match(validateConsolidationResult(before, { 'USER.md': 'x'.repeat(6145) }).join(), /exceeds/u)
  assert.match(validateConsolidationResult(before, { 'USER.md': '# User\n' }).join(), /40%/u)
  assert.deepEqual(validateConsolidationResult(before, { 'USER.md': '# User\n', 'archive/user.md': `${oldLine}\n` }), [])
  assert.deepEqual(validateConsolidationResult(before, { 'USER.md': `${before['USER.md']}${promotedRule}\n` }), [])
  assert.match(validateConsolidationResult(before, { 'USER.md': `${before['USER.md']}${promotedRule.replace('09:00', '08:00')}\n` }).join(), /evidence/u)
  assert.match(validateConsolidationResult({ ...before, 'journal/2026-11-29.md': ruleJournal.replace('明确规则', '临时记录') },
    { 'USER.md': `${before['USER.md']}${promotedRule}\n` }).join(), /evidence/u)
  const observation = '原话：「周末经常看日志。」'
  const journal = '### 稳定观察\n> 周末经常看日志。\n'
  const repeated = { 'journal/2026-11-29.md': journal, 'journal/2026-11-30.md': journal }
  assert.match(validateConsolidationResult(repeated, {
    'MEMORY.md': `# MEMORY.md\n- 重复观察：2026-11-29 ${observation}；2026-11-29 ${observation}\n`,
  }).join(), /evidence/u)
  assert.deepEqual(validateConsolidationResult(repeated, {
    'MEMORY.md': `# MEMORY.md\n- 重复观察：2026-11-29 ${observation}；2026-11-30 ${observation}\n`,
  }), [])
})

test('an oversized unchanged USER.md does not block Focus-only archiving', async (context) => {
  const { directory, read, write } = await home(context)
  const user = `# User\n- ${'a'.repeat(6200)}\n`
  await write('memory/USER.md', user)
  await write('memory/FOCUS.md', focus + oldFocus)
  const result = await runMemoryMetabolism(directory, now, async () => assert.fail('Focus-only maintenance needs no model'))
  assert.equal(result.status, 'consolidated')
  assert.equal(await read('memory/USER.md'), user)
  assert.equal(await read('memory/FOCUS.md'), focus)
  assert.ok((await read('memory/archive/focus-2026-10.md')).includes(oldFocus.trimEnd()))
})

test('an oversized active Focus can still archive old closed items without changing its active text', async (context) => {
  const { directory, read, write } = await home(context)
  const original = oversizedFocus + oldFocus
  const archive = 'archive/focus-2026-10.md'
  assert.deepEqual(validateConsolidationResult({ 'FOCUS.md': original }, {
    'FOCUS.md': oversizedFocus, [archive]: oldFocus,
  }), [])
  await write('memory/FOCUS.md', original)
  const result = await runMemoryMetabolism(directory, now, async () => assert.fail('Focus-only maintenance needs no model'))
  assert.equal(result.status, 'consolidated')
  assert.equal(await read('memory/FOCUS.md'), oversizedFocus)
  assert.ok((await read(`memory/${archive}`)).includes(oldFocus.trimEnd()))
})

test('an edited oversized Focus rejects active growth or an unchanged active size without total shrinkage', () => {
  const original = oversizedFocus + oldFocus
  const before = { 'FOCUS.md': original }
  const growsDuringArchive = oversizedFocus.replace('[F-01] ', '[F-01] 长')
  assert.ok(growsDuringArchive.trim().length < original.trim().length)
  assert.match(validateConsolidationResult(before, {
    'FOCUS.md': growsDuringArchive, 'archive/focus-2026-10.md': oldFocus,
  }).join(), /FOCUS\.md: .*exceeds 8192/u)
  assert.match(validateConsolidationResult(before, {
    'FOCUS.md': original.replace('已交付', '已完成'),
  }).join(), /FOCUS\.md: .*exceeds 8192/u)
})

test('an edited oversized standing file must shrink even if it stays over the limit', () => {
  const long = `- ${'a'.repeat(6200)}\n`
  const duplicate = '- Duplicate\n'
  const original = `# Memory\n${duplicate}${long}${duplicate}`
  const before = { 'MEMORY.md': original }
  assert.deepEqual(validateConsolidationResult(before, {
    'MEMORY.md': `# Memory\n${long}${duplicate}`, 'archive/memory-2026-11.md': duplicate,
  }), [])
  assert.match(validateConsolidationResult(before, { 'MEMORY.md': `${original}${duplicate}` }).join(), /exceeds/u)
  assert.match(validateConsolidationResult(before, { 'MEMORY.md': `# Memory\n${long}${duplicate}${duplicate}` }).join(), /exceeds/u)
})

test('validation rejects unsafe paths, unauthorized edits and any archive rewrite or deletion', () => {
  const archive = 'archive/focus-2026-10.md'
  const oldText = '- 原归档\n'
  const before = { [archive]: oldText, 'people/Lee.md': '原文', 'journal/2026-11-29.md': ruleJournal }
  for (const file of ['../PROACTIVE_PREFERENCES.md', 'archive/../../evil.md', '/tmp/evil.md', 'C:/evil.md', 'archive\\evil.md', 'archive/bad\u0000.md']) {
    assert.match(validateConsolidationResult(before, { ...before, [file]: 'bad' }).join(), /unsafe path/u, file)
  }
  for (const file of ['people/Lee.md', 'people/New.md', 'journal/2026-11-29.md', 'journal/2026-11-30.md', 'AGENTS.md', 'archive/nested/evil.md', 'archive/evil.txt']) {
    assert.match(validateConsolidationResult(before, { ...before, [file]: 'bad' }).join(), /cannot change/u, file)
  }
  for (const text of ['', oldText.slice(0, -2), '- 改写\n', `${oldText}\u0000`, `${oldText}\uFFFD`]) {
    assert.match(validateConsolidationResult(before, { ...before, [archive]: text }).join(), /append-only/u)
  }
  assert.match(validateConsolidationResult(before, {}).join(), /archive cannot be deleted/u)
  assert.match(validateConsolidationResult(before, { ...before, 'archive/new.md': ' \n' }).join(), /append-only/u)
  assert.deepEqual(validateConsolidationResult(before, { ...before, [archive]: `${oldText}- 新归档\n` }), [])
})

test('journal heading suffixes allow date and context while temporary entries remain ineligible', () => {
  const after = {
    'USER.md': `# USER.md\n${promotedRule}\n`,
    'MEMORY.md': '# MEMORY.md\n- 重复观察：2026-11-29 原话：「周末经常看日志。」；2026-11-30 原话：「周末经常看日志。」\n',
  }
  const before = {
    'journal/2026-11-29.md': ruleJournal.replace('明确规则', '明确规则（2026-11-29）') + '### 稳定观察 2026-11-29\n> 周末经常看日志。\n',
    'journal/2026-11-30.md': '### 稳定观察：周末习惯\n> 周末经常看日志。\n',
  }
  assert.deepEqual(validateConsolidationResult(before, after), [])
  assert.match(validateConsolidationResult({ ...before, 'journal/2026-11-30.md': '### 稳定观察\n### 临时记录（周末）\n> 周末经常看日志。\n' }, after).join(), /MEMORY\.md: .*evidence/u)
})

test('consolidation accepts a Markdown-fenced JSON proposal and validates its contents', async (context) => {
  const { directory, read, write } = await home(context)
  const original = '# User\n- Keep this.\n'
  await write('memory/USER.md', original)
  await write('memory/journal/2026-11-29.md', ruleJournal)
  const proposal = JSON.stringify({ promotions: [rule], archives: [] }, null, 2)
  const result = await runMemoryMetabolism(directory, now, async () => `\n\`\`\`json\n${proposal}\n\`\`\`\n`)
  assert.equal(result.status, 'consolidated')
  assert.equal(await read('memory/USER.md'), `${original}\n${promotedRule}\n`)
})

test('consolidation rejects an invalid proposal, logs failure and throttles persisted attempts for 7 days', async (context) => {
  const { directory, read, write } = await home(context)
  const original = '# User\n- Keep this.\n'
  await write('memory/USER.md', original)
  await write('memory/journal/2026-11-29.md', ruleJournal)
  const broken = JSON.stringify({ promotions: [{ ...rule, anchors: [{ date: '2026-11-29', quote: 'invented' }] }], archives: [] })
  assert.equal((await runMemoryMetabolism(directory, now, async () => broken)).status, 'failed')
  assert.equal(await read('memory/USER.md'), original)
  assert.match(await read('memory/.metabolism-state.json'), /"status":"failed".*evidence/u)
  await write('memory/journal/2026-12-07.md', ruleJournal)
  const due = new Date(now.getTime() + 7 * 86_400_000)
  assert.equal((await runMemoryMetabolism(directory, new Date(due.getTime() - 1), async () => assert.fail('throttled'))).status, 'skipped')
  const retry = JSON.stringify({ promotions: [{ ...rule, anchors: [{ ...rule.anchors[0], date: '2026-12-07' }] }], archives: [] })
  assert.equal((await runMemoryMetabolism(directory, due, async (prompt) => {
    assert.match(prompt, /2026-12-07/u)
    assert.doesNotMatch(prompt, /2026-11-29\.md/u)
    return retry
  })).status, 'consolidated')
  assert.match(await read('memory/USER.md'), /2026-12-07 原话：「不要在 09:00 前通知 Casey。」/u)
  assert.equal((await runMemoryMetabolism(directory, new Date(due.getTime() + 7 * 86_400_000), async () => assert.fail('journal already processed'))).status, 'skipped')
})

test('a later write failure restores already changed memory and removes the partial archive', async (context) => {
  const { directory, read, write } = await home(context)
  const original = '# Memory\n- Duplicate\n- Duplicate\n'
  await write('memory/MEMORY.md', original)
  await write('memory/FOCUS.md', focus + oldFocus)
  await write('memory/journal/2026-11-29.md', ruleJournal)
  const rename = fs.rename
  const destination = join(directory, 'memory/FOCUS.md')
  context.mock.method(fs, 'rename', async (source: string, target: string) => {
    if (target === destination) throw new Error('forced FOCUS write failure')
    await rename(source, target)
  })
  syncBuiltinESMExports()
  try {
    const result = await runMemoryMetabolism(directory, now, async () => JSON.stringify({
      promotions: [], archives: [{ file: 'MEMORY.md', entry: '- Duplicate' }],
    }))
    assert.deepEqual(result, { status: 'failed', error: 'forced FOCUS write failure' })
    assert.equal(await read('memory/MEMORY.md'), original)
    assert.equal(await read('memory/FOCUS.md'), focus + oldFocus)
    assert.deepEqual(await readdir(join(directory, 'memory/archive')), [])
    assert.match(await read('memory/.metabolism-state.json'), /forced FOCUS write failure/u)
  } finally {
    context.mock.restoreAll()
    syncBuiltinESMExports()
  }
  assert.equal((await runMemoryMetabolism(directory, new Date('2026-12-07T12:00:00Z'), async () => assert.fail('Focus-only maintenance needs no model'))).status, 'consolidated')
  assert.ok(!(await read('memory/FOCUS.md')).includes(oldFocus))
})
