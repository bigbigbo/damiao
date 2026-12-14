import { execFile } from 'node:child_process'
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

function execFileEffect(request: CommandRequest): Effect.Effect<CommandResult, CommandError> {
  return Effect.tryPromise({
    try: (signal) => new Promise<CommandResult>((resolve, reject) => {
      execFile(
        request.command,
        [...request.args],
        {
          cwd: request.cwd,
          env: request.env as NodeJS.ProcessEnv | undefined,
          timeout: request.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          maxBuffer: MAX_BUFFER_BYTES,
          encoding: 'utf8',
          signal,
        },
        (error, stdout, stderr) => {
          if (error) {
            const enriched = Object.assign(error, {
              stdout: typeof stdout === 'string' ? stdout : '',
              stderr: typeof stderr === 'string' ? stderr : '',
            })
            reject(enriched)
            return
          }
          resolve({
            stdout: typeof stdout === 'string' ? stdout : '',
            stderr: typeof stderr === 'string' ? stderr : '',
          })
        },
      )
    }),
    catch: (error) => {
      const err = error as Error & {
        code?: string | number
        stdout?: string
        stderr?: string
      }
      const code = typeof err.code === 'string' ? err.code : null
      const exitCode = typeof err.code === 'number' ? err.code : null
      return new CommandError({
        command: request.command,
        args: [...request.args],
        message: err.message || `${request.command} failed`,
        code,
        exitCode,
        stdout: err.stdout ?? '',
        stderr: err.stderr ?? '',
      })
    },
  })
}

export class CommandRunner extends Context.Service<CommandRunner, {
  run(request: CommandRequest): Effect.Effect<CommandResult, CommandError>
}>()('@damiao/daemon/CommandRunner') {
  static isLive(runner: CommandRunner['Service']): boolean {
    return runner.run === execFileEffect
  }

  static readonly live = Layer.succeed(this, { run: execFileEffect })
}
