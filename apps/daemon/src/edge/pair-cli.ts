import { readFile } from 'node:fs/promises'
import { request } from 'node:http'
import { join } from 'node:path'
import { PairResult } from '@damiao/contracts/local-pairing'
import { Schema } from 'effect'
import { defaultAgentHome } from '../platform/config.js'
import { defaultPort, hostname, localPreview } from './local-address.js'

const decodePair = Schema.decodeUnknownSync(PairResult, { onExcessProperty: 'error' })

function requestPairCode(port: number, token: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname, port, path: '/v1/auth/pair', method: 'POST', agent: false, signal: AbortSignal.timeout(2_000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': '2' },
    }, (response) => {
      if (response.statusCode !== 201) {
        response.resume()
        reject(new Error('Pairing request rejected'))
        return
      }
      let raw = ''
      response.setEncoding('utf8')
      response.on('data', (chunk: string) => {
        raw += chunk
        if (raw.length > 1024) response.destroy(new Error('Invalid pairing response'))
      })
      response.on('error', reject)
      response.on('end', () => {
        try { resolve(decodePair(JSON.parse(raw)).pairCode) } catch (error) { reject(error) }
      })
    })
    req.on('error', reject)
    req.end('{}')
  })
}

export async function runPairCli(
  { terminal, directory = defaultAgentHome(), port = defaultPort, report }: {
    terminal: boolean; directory?: string; port?: number; report: (line: string) => void
  },
): Promise<number> {
  if (!terminal) {
    report('Pairing URL withheld: run pnpm --filter @damiao/daemon pair in a local terminal.')
    return 1
  }
  try {
    const token = (await readFile(join(directory, 'token'), 'utf8')).trim()
    if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid daemon token file')
    const pairCode = await requestPairCode(port, token)
    report(`${localPreview}/#pair=${pairCode}`)
    return 0
  } catch {
    report('Could not pair. Check that the local daemon is running and uses the same Agent Home.')
    return 1
  }
}

if (import.meta.main) {
  process.exitCode = await runPairCli({ terminal: process.stdout.isTTY === true, report: (line) => console.log(line) })
}
