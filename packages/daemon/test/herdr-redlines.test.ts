import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const cliName = /(?<![A-Za-z0-9])(?:agy|cursor|claude|codex|copilot|gemini)(?![A-Za-z0-9])/i
const coreFiles = ['herdr-session.ts', 'herdr-observer.ts', 'herdr-coordinator.ts', 'herdr-worker-io.ts']
const lineLimit = 1_100

function cliLiterals(file: string, content: string) {
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest)
  const violations: string[] = []
  const regexTokens = (value: string) => value.slice(1, value.lastIndexOf('/'))
    .replace(/\\(?:[bBwWsSdD]|x([0-9a-f]{2})|u([0-9a-f]{4})|u\{([0-9a-f]+)\})/gi,
      (escape, hex?: string, unicode?: string, codePoint?: string) => {
        const digits = hex ?? unicode ?? codePoint
        if (!digits) return ' '
        const code = parseInt(digits, 16)
        return code <= 0x10FFFF ? String.fromCodePoint(code) : escape
      })
  function visit(node: ts.Node) {
    const literal = ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) ? node.text
      : ts.isRegularExpressionLiteral(node) ? regexTokens(node.text)
      : undefined
    if (literal && cliName.test(literal)) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
      violations.push(`${file}:${line + 1}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return violations
}

function scanHerdrCliLiterals(brain: string, assets: string) {
  const locations = [
    { directory: brain, files: /^herdr-.*\.ts$/, recursive: false },
    { directory: assets, files: /\.json$/, recursive: true },
  ]
  return locations.flatMap(({ directory, files, recursive }) => readdirSync(directory, { withFileTypes: true, recursive })
    .filter((entry) => entry.isFile() && files.test(entry.name))
    .flatMap((entry) => {
      const path = join(entry.parentPath, entry.name)
      return cliLiterals(relative(directory, path), readFileSync(path, 'utf8'))
    }))
}

function enforceLineBudget(sources: readonly string[]) {
  const lines = sources.reduce((total, content) => total + (content.match(/[^\n]*\n|[^\n]+$/g)?.length ?? 0), 0)
  assert.ok(lines <= lineLimit, `Herdr coordination core: ${lines}/${lineLimit} lines`)
}

test('Herdr orchestration and packaged JSON contain no CLI literals', () => {
  const violations = scanHerdrCliLiterals(fileURLToPath(new URL('../src/contexts/brain/', import.meta.url)),
    fileURLToPath(new URL('../assets/', import.meta.url)))
  assert.deepEqual(violations, [], 'Move CLI-specific behavior out of the Herdr kernel')
})

test('Herdr coordination core stays within its physical line budget', () => {
  enforceLineBudget(coreFiles.map((file) => readFileSync(new URL(`../src/contexts/brain/${file}`, import.meta.url), 'utf8')))
})

test('Herdr redlines flag CLI strings, regexes and JSON values without matching comments or unrelated identifiers', () => {
  assert.deepEqual(cliLiterals('example.ts', [
    '// A note mentioning Codex',
    'const cursor = 0',
    'const label = "cursorPosition"',
    'const kind = "CuRsOr-agent"',
    'const command = `agy ${args}`',
    'const quota = /Claude|Copilot/i',
    String.raw`const cli = /\bcodex\b/i`,
    String.raw`const name = "cod\u0065x"`,
    'const integration = "claude_code"',
    'const label = "cursor_agent"',
    'const env = "CODEX_CLI"',
    String.raw`const escaped = /\u{63}odex/u`,
    String.raw`const ordinary = /\u{FFFFFF}/`,
  ].join('\n')), ['example.ts:4', 'example.ts:5', 'example.ts:6', 'example.ts:7', 'example.ts:8',
    'example.ts:9', 'example.ts:10', 'example.ts:11', 'example.ts:12'])
  assert.deepEqual(cliLiterals('fixture.json', '{"Gemini": ["launch CoDeX", "generic"]}'), ['fixture.json:1', 'fixture.json:1'])
  assert.deepEqual(cliLiterals('fixture.json', '{"agent":"generic"}'), [])
  enforceLineBudget(['line\n'.repeat(1099), 'last line'])
  assert.throws(() => enforceLineBudget(['line\n'.repeat(1100), 'one more\n']), /1101\/1100/)
})

test('Herdr redlines scan nested asset JSON and ignore license files', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'herdr-redlines-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const brain = join(root, 'brain')
  const assets = join(root, 'assets')
  const herdr = join(assets, 'herdr')
  mkdirSync(brain)
  mkdirSync(herdr, { recursive: true })
  writeFileSync(join(assets, 'config.json'), '{"label":"cursorPosition"}')
  writeFileSync(join(herdr, 'LICENSE'), 'Codex')
  writeFileSync(join(herdr, 'rules.json'), '{"target":"claude_code"}')
  assert.deepEqual(scanHerdrCliLiterals(brain, assets), [join('herdr', 'rules.json:1')])
})
