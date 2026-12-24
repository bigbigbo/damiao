import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Cause, Effect, Exit, Fiber, Option } from 'effect'
import { TestClock } from 'effect/testing'
import { CommandError, CommandRunner, type CommandRequest } from '../src/platform/command-runner.js'

const run = (request: CommandRequest) => CommandRunner.use((runner) => runner.run(request)).pipe(Effect.provide(CommandRunner.live))
const node = (source: string, options: Partial<CommandRequest> = {}) => run({
  command: process.execPath, args: ['-e', source], ...options,
})

test('live commands see EOF on stdin and enforce non-interactive settings over inherited env', { timeout: 5_000 }, async () => {
  const runner = await Effect.runPromise(CommandRunner.pipe(Effect.provide(CommandRunner.live)))
  assert.equal(CommandRunner.isLive(runner), true)
  assert.equal(CommandRunner.isLive({ run: (request) => runner.run(request) }), false)
  const source = `
    let bytes = 0
    process.stdin.on('data', (chunk) => { bytes += chunk.length })
    process.stdin.on('end', () => {
      const { CI, NO_COLOR, TERM, GH_PROMPT_DISABLED, FIXTURE_VALUE } = process.env
      console.log(JSON.stringify({ bytes, CI, NO_COLOR, TERM, GH_PROMPT_DISABLED, FIXTURE_VALUE }))
    })
  `
  assert.deepEqual(JSON.parse((await Effect.runPromise(node(source))).stdout), {
    bytes: 0, CI: '1', NO_COLOR: '1', TERM: 'dumb', GH_PROMPT_DISABLED: '1',
  })
  const env = { ...process.env, TERM: 'xterm-256color', CI: '0', NO_COLOR: '', GH_PROMPT_DISABLED: '0', FIXTURE_VALUE: 'kept' }
  assert.deepEqual(JSON.parse((await Effect.runPromise(node(source, { env }))).stdout), {
    bytes: 0, CI: '1', NO_COLOR: '1', TERM: 'dumb', GH_PROMPT_DISABLED: '1', FIXTURE_VALUE: 'kept',
  })
})

test('command failures retain exit codes, OS error codes and captured output', async (context) => {
  const fixture = await mkdtemp(join(tmpdir(), 'damiao-command-error-'))
  context.after(() => rm(fixture, { recursive: true, force: true }))
  const args = ['-e', 'console.log("partial"); console.error("fixture error"); process.exitCode = 7']
  await assert.rejects(Effect.runPromise(run({ command: process.execPath, args })), (error) => {
    assert.ok(error instanceof CommandError)
    assert.equal(error.command, process.execPath)
    assert.deepEqual(error.args, args)
    assert.equal(error.exitCode, 7)
    assert.equal(error.code, null)
    assert.equal(error.stdout, 'partial\n')
    assert.equal(error.stderr, 'fixture error\n')
    assert.match(error.message, /Command failed:.*fixture error/s)
    return true
  })
  const command = join(fixture, 'missing-command')
  await assert.rejects(Effect.runPromise(run({ command, args: [] })), {
    code: 'ENOENT', exitCode: null, stdout: '', stderr: '',
  })
})

test('maxBuffer counts UTF-8 bytes independently on stdout and stderr and stops overflowing writers', { timeout: 8_000 }, async () => {
  const limit = 16 * 1024 * 1024
  const source = `
    const block = '\\u00e9'.repeat(${limit / 2})
    process.stdout.write(block, () => process.stderr.write(block))
  `
  const exact = await Effect.runPromise(node(source))
  assert.equal(Buffer.byteLength(exact.stdout), limit)
  assert.equal(Buffer.byteLength(exact.stderr), limit)
  for (const stream of ['stdout', 'stderr'] as const) {
    await assert.rejects(Effect.runPromise(node(`
      process.${stream}.write('\\u00e9'.repeat(${limit / 2 + 1}))
      setInterval(() => {}, 1000)
    `)), (error) => {
      assert.ok(error instanceof CommandError)
      assert.equal(error.code, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
      assert.equal(error.exitCode, null)
      assert.equal(error.message, `${stream} maxBuffer length exceeded`)
      assert.equal(Buffer.byteLength(error[stream]), limit)
      return true
    })
  }
})

test('maxBuffer safely decodes an incomplete UTF-8 character at the odd-offset cut', { timeout: 8_000 }, async () => {
  const characterCount = 16 * 1024 * 1024 / 2
  await assert.rejects(Effect.runPromise(node(`
    process.stdout.write('a' + '\\u00e9'.repeat(${characterCount}))
  `)), (error) => {
    assert.ok(error instanceof CommandError)
    assert.equal(error.code, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
    assert.equal(error.stdout.length, characterCount + 1)
    assert.ok(error.stdout.startsWith('a' + '\u00e9'.repeat(characterCount - 1)))
    assert.equal(error.stdout.at(-1), '\uFFFD')
    return true
  })
})

function alive(pid: number) {
  try {
    process.kill(pid, 0)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
  try {
    // An unreaped zombie is already dead.
    return !execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim().startsWith('Z')
  } catch (error) {
    if ((error as { status?: number }).status === 1) return false
    throw error
  }
}

for (const mode of ['timeout', 'abort'] as const) {
  test(`${mode} terminates the POSIX process group, even when a descendant holds stdout open`, {
    skip: process.platform === 'win32', timeout: 10_000,
  }, async (context) => {
    const fixture = await mkdtemp(join(tmpdir(), 'damiao-command-group-'))
    const marker = join(fixture, 'ready.json')
    let pids: number[] = []
    const controller = new AbortController()
    context.after(async () => {
      controller.abort()
      for (const pid of pids) if (alive(pid)) process.kill(pid, 'SIGKILL')
      await rm(fixture, { recursive: true, force: true })
    })
    const child = `
      const fs = require('node:fs')
      fs.writeFileSync(${JSON.stringify(`${marker}.tmp`)}, JSON.stringify([Number(process.argv[1]), process.pid]))
      fs.renameSync(${JSON.stringify(`${marker}.tmp`)}, ${JSON.stringify(marker)})
      setInterval(() => {}, 1000)
    `
    const parent = `
      const { spawn } = require('node:child_process')
      console.error('fixture diagnostic')
      const child = spawn(process.execPath, ['-e', ${JSON.stringify(child)}, String(process.pid)], {
        stdio: ['ignore', 'inherit', 'inherit'],
      })
      child.unref()
      ${mode === 'timeout' ? '' : 'setInterval(() => {}, 1000)'}
    `
    const source = node(parent, { timeoutMs: 2_000 })
    let ready = false
    const result = await Effect.runPromiseExit(Effect.gen(function* () {
      const command = yield* Effect.forkChild(source)
      yield* Effect.promise(async () => {
        for (let attempt = 0; attempt < 200; attempt++) {
          try {
            if (pids.length === 0) pids = JSON.parse(await readFile(marker, 'utf8'))
            if (mode === 'abort' || !alive(pids[0]!)) {
              ready = alive(pids[1]!)
              return
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          }
          await delay(10)
        }
      })
      if (mode === 'abort') controller.abort()
      else yield* TestClock.adjust(2_000)
      return yield* Fiber.join(command)
    }).pipe(Effect.provide(TestClock.layer())), { signal: controller.signal })
    assert.ok(ready, 'descendant was alive at cancellation')
    assert.ok(Exit.isFailure(result))
    if (mode === 'abort') assert.ok(Cause.hasInterrupts(result.cause))
    else {
      const error = Option.getOrThrow(Cause.findErrorOption(result.cause))
      assert.ok(error instanceof CommandError)
      assert.match(error.message, /timed out after 2000ms/)
      assert.equal(error.stderr, 'fixture diagnostic\n')
      assert.equal(error.code, null)
      assert.equal(error.exitCode, null)
    }
    for (let attempt = 0; attempt < 200 && pids.some(alive); attempt++) await delay(10)
    assert.deepEqual(pids.map(alive), [false, false])
  })
}
