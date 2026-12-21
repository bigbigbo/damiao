import { execFileSync } from 'node:child_process'
import { test } from 'node:test'

test('the Timestamp contract shrinks without hanging fast-check', (t) => {
  // A test timeout alone cannot interrupt a synchronous shrink traversal.
  const output = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
    import assert from 'node:assert/strict'
    import { Timestamp } from '@damiao/contracts'
    import { schemaArbitrary } from '@damiao/testing'
    import fc from 'fast-check'

    const started = performance.now()
    const result = fc.check(fc.property(schemaArbitrary(Timestamp), () => false), { seed: 7821, numRuns: 1 })
    assert.deepEqual(result.counterexample, ['-1'])
    console.log(\`Timestamp seed 7821: shrinks=\${result.numShrinks}, counterexample \${JSON.stringify(result.counterexample)}, \${(performance.now() - started).toFixed(2)} ms\`)

    const property = fc.property(schemaArbitrary(Timestamp), () => false)
    const shrunk = fc.check(property, { seed: 42, numRuns: 1 })
    assert.ok(shrunk.numShrinks > 0)
    assert.ok(Number.isFinite(Date.parse(shrunk.counterexample[0])))
    const replay = fc.check(property, { seed: shrunk.seed, path: shrunk.counterexamplePath, numRuns: 1 })
    assert.deepEqual(replay.counterexample, shrunk.counterexample)
    console.log(\`Timestamp seed 42: shrinks=\${shrunk.numShrinks}, replay path \${shrunk.counterexamplePath}\`)
  `], { cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 5_000 })
  for (const diagnostic of output.trim().split('\n')) t.diagnostic(diagnostic)
})
