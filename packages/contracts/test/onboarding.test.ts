import assert from 'node:assert/strict'
import test from 'node:test'
import { ProviderBaseUrl } from '@damiao/contracts'
import { assertSchemaRoundTrip } from '@damiao/testing'
import { Schema } from 'effect'

test('provider URLs accept exact IPv6 loopback but not ambiguous or credential-bearing URLs', () => {
  const decode = Schema.decodeUnknownSync(ProviderBaseUrl)
  for (const url of ['http://[::1]:11434/v1', 'http://127.0.0.1:8080', 'https://example.invalid/v1', 'http://localhost']) {
    assert.equal(decode(url), url)
  }
  for (const url of [
    'https://example.invalid?', 'https://example.invalid/#', 'https://example.invalid?q=1', 'https://example.invalid/#test',
    'http://[::2]', 'http://[0:0:0:0:0:0:0:1]', 'http://[::ffff:127.0.0.1]',
    'https://user:pass@example.invalid/v1', 'https://@example.invalid', 'https://exa mple.invalid',
    ' http://localhost', 'http://localhost/\t', 'http://localhost/\\host', 'https:///example.invalid', 'file:///tmp',
  ]) assert.throws(() => decode(url), url)
  assertSchemaRoundTrip(ProviderBaseUrl)
})
