import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type test from 'node:test'
import { promisify } from 'node:util'
import type { ProbeCommand } from '../../src/contexts/attention/probes/index.js'

const exec = promisify(execFile)

/** The real `git`, for the fixtures that need true history semantics. */
export const realGit: ProbeCommand = async (command, args, options) => {
  try {
    const { stdout } = await exec(command, [...args], {
      timeout: options?.timeoutMs ?? 10_000, maxBuffer: 64 * 1024 * 1024, ...(options?.signal ? { signal: options.signal } : {}),
    })
    return { stdout, exitCode: 0 }
  } catch (error) {
    const failed = error as { code?: unknown; stdout?: string }
    if (typeof failed.code === 'number') return { stdout: failed.stdout ?? '', exitCode: failed.code }
    throw error
  }
}

/** A throwaway repository on `main` with one commit, isolated from the user's git config. */
export async function gitRepo(context: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'attention-git-'))
  context.after(() => rm(dir, { recursive: true, force: true }))
  const env = {
    ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test',
  }
  const git = async (...args: string[]) => (await exec('git', ['-C', dir, ...args], { env, maxBuffer: 64 * 1024 * 1024 })).stdout.trim()
  await git('init', '-q', '-b', 'main')
  await writeFile(join(dir, 'a.txt'), 'one\n')
  await git('add', '.')
  await git('commit', '-q', '-m', 'init')
  return { dir, git, env }
}
