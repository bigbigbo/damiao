import { spawn, type ChildProcess } from 'node:child_process'
import { Context, Effect, Layer, Schema } from 'effect'

export interface CommandRequest {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd?: string
  readonly env?: Record<string, string | undefined>
  readonly timeoutMs?: number
}

export interface CommandResult {
  readonly stdout: string
  readonly stderr: string
}

export class CommandError extends Schema.TaggedError<CommandError>()('CommandError', {
  command: Schema.String,
  args: Schema.Array(Schema.String),
  message: Schema.String,
  code: Schema.NullOr(Schema.String),
  exitCode: Schema.NullOr(Schema.Number),
  stdout: Schema.String,
  stderr: Schema.String,
}) {}

const MAX_BUFFER_BYTES = 16 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 30_000

function stopChild(child: ChildProcess) {
  if (child.pid === undefined) return
  if (process.platform !== 'win32') {
    try {
      // The group can still own the pipes after its leader exits.
      process.kill(-child.pid, 'SIGKILL')
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return
    }
  }
  try {
    child.kill(process.platform === 'win32' ? undefined : 'SIGKILL')
  } catch {
    // Cancellation must settle even if the OS rejects the signal.
  }
}

function outputBuffer() {
  const chunks: Buffer[] = []
  let length = 0
  return {
    append(chunk: Buffer) {
      const remaining = MAX_BUFFER_BYTES - length
      const fits = chunk.length <= remaining
      chunks.push(fits ? chunk : chunk.subarray(0, remaining))
      length += Math.min(chunk.length, remaining)
      return fits
    },
    text: () => Buffer.concat(chunks, length).toString('utf8'),
  }
}

function spawnEffect(request: CommandRequest): Effect.Effect<CommandResult, CommandError> {
  return Effect.suspend(() => {
    const stdout = outputBuffer()
    const stderr = outputBuffer()
    const output = () => ({ stdout: stdout.text(), stderr: stderr.text() })
    const failure = (message: string, code: string | null = null, exitCode: number | null = null) =>
      Effect.fail(new CommandError({ command: request.command, args: request.args, message, code, exitCode, ...output() }))
    const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const run = Effect.callback<CommandResult, CommandError>((resume) => {
      const spawnFailure = (error: NodeJS.ErrnoException) => failure(error.message, error.code ?? null)
      const { command, args, cwd, env } = request
      let child
      try {
        child = spawn(command, args, {
          cwd,
          env: {
            ...(env ?? process.env),
            CI: env?.CI ?? '1',
            NO_COLOR: env?.NO_COLOR ?? '1',
            TERM: env?.TERM ?? 'dumb',
            GH_PROMPT_DISABLED: env?.GH_PROMPT_DISABLED ?? '1',
          },
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (error) {
        resume(spawnFailure(error as NodeJS.ErrnoException))
        return
      }

      let settled = false
      const stop = () => {
        if (settled) return
        settled = true
        stopChild(child)
        child.stdout.destroy()
        child.stderr.destroy()
        child.unref()
      }
      child.stdout.on('data', (chunk: Buffer) => collect('stdout', chunk))
      child.stderr.on('data', (chunk: Buffer) => collect('stderr', chunk))
      function collect(stream: 'stdout' | 'stderr', chunk: Buffer) {
        if (settled || (stream === 'stdout' ? stdout : stderr).append(chunk)) return
        stop()
        resume(failure(`${stream} maxBuffer length exceeded`, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'))
      }
      child.once('error', (error) => {
        if (settled) return
        stop()
        resume(spawnFailure(error))
      })
      child.once('close', (exitCode, signal) => {
        if (settled) return
        settled = true
        resume(exitCode === 0 ? Effect.succeed(output()) : failure(
          `Command failed: ${[command, ...args].join(' ')}${signal ? ` (${signal})` : ''}\n${stderr.text()}`,
          null,
          exitCode,
        ))
      })
      return Effect.sync(stop)
    })
    return timeoutMs === 0 ? run : run.pipe(Effect.timeoutOrElse({
      duration: timeoutMs,
      orElse: () => failure(`${request.command} timed out after ${timeoutMs}ms`),
    }))
  })
}

export class CommandRunner extends Context.Service<CommandRunner, {
  run(request: CommandRequest): Effect.Effect<CommandResult, CommandError>
}>()('@damiao/daemon/CommandRunner') {
  static isLive(runner: CommandRunner['Service']): boolean {
    return runner.run === spawnEffect
  }

  static readonly live = Layer.succeed(this, { run: spawnEffect })
}
