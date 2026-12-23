import * as fs from 'node:fs'
import * as asyncFs from 'node:fs/promises'
import { agentHomeFence, commitAgentHomeWrite } from './agent-home-lock.js'

// Keep an asynchronous interface for callers, but hold ownership through each
// filesystem mutation under Agent Home. Reads and unowned paths are unchanged.
export const mkdir: typeof asyncFs.mkdir = (async (path, options) => {
  const fence = typeof path === 'string' ? agentHomeFence(path) : undefined
  return fence ? fence.commit(() => fs.mkdirSync(path, options)) : asyncFs.mkdir(path, options)
}) as typeof asyncFs.mkdir

export async function writeFile(
  path: string, data: string | Uint8Array, options?: Parameters<typeof fs.writeFileSync>[2],
) {
  const fence = agentHomeFence(path)
  return fence ? fence.commit(() => fs.writeFileSync(path, data, options)) : asyncFs.writeFile(path, data, options)
}

export async function rename(from: string, to: string) {
  const fence = agentHomeFence(to) ?? agentHomeFence(from)
  return fence ? fence.commit(() => fs.renameSync(from, to)) : asyncFs.rename(from, to)
}

export async function link(from: string, to: string) {
  const fence = agentHomeFence(to)
  return fence ? fence.commit(() => fs.linkSync(from, to)) : asyncFs.link(from, to)
}

export async function copyFile(from: string, to: string, mode?: number) {
  const fence = agentHomeFence(to)
  return fence ? fence.commit(() => fs.copyFileSync(from, to, mode)) : asyncFs.copyFile(from, to, mode)
}

export async function chmod(path: string, mode: fs.Mode) {
  const fence = agentHomeFence(path)
  return fence ? fence.commit(() => fs.chmodSync(path, mode)) : asyncFs.chmod(path, mode)
}

export async function mkdtemp(prefix: string) {
  const fence = agentHomeFence(prefix)
  return fence ? fence.commit(() => fs.mkdtempSync(prefix)) : asyncFs.mkdtemp(prefix)
}

export async function symlink(target: string, path: string, type?: fs.symlink.Type) {
  const fence = agentHomeFence(path)
  return fence ? fence.commit(() => fs.symlinkSync(target, path, type)) : asyncFs.symlink(target, path, type)
}

export async function rm(path: string, options?: fs.RmOptions) {
  const fence = agentHomeFence(path)
  return fence ? fence.commit(() => fs.rmSync(path, options)) : asyncFs.rm(path, options)
}

export const mkdirSync = ((path: string, options?: fs.MakeDirectoryOptions) =>
  commitAgentHomeWrite(path, () => fs.mkdirSync(path, options))) as typeof fs.mkdirSync

export const writeFileSync = (path: string, data: string | Uint8Array, options?: Parameters<typeof fs.writeFileSync>[2]) =>
  commitAgentHomeWrite(path, () => fs.writeFileSync(path, data, options))

export const appendFileSync = (path: string, data: string | Uint8Array, options?: Parameters<typeof fs.appendFileSync>[2]) =>
  commitAgentHomeWrite(path, () => fs.appendFileSync(path, data, options))

export function renameSync(from: string, to: string) {
  const fence = agentHomeFence(to) ?? agentHomeFence(from)
  if (fence) fence.commit(() => fs.renameSync(from, to))
  else fs.renameSync(from, to)
}

export const linkSync = (from: string, to: string) => commitAgentHomeWrite(to, () => fs.linkSync(from, to))
export const unlinkSync = (path: string) => commitAgentHomeWrite(path, () => fs.unlinkSync(path))
export const rmSync = (path: string, options?: fs.RmOptions) => commitAgentHomeWrite(path, () => fs.rmSync(path, options))
