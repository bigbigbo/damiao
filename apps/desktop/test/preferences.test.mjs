import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { attachPreferences } from '../src/preferences.ts'

const origin = 'http://127.0.0.1:23456'
const preferences = {
  'damiao.theme.v1': 'dark',
  'damiao.sidebar-collapsed': 'true',
  'damiao.notification-prefs.v1': '{"desktopEnabled":false}',
  'damiao.conversation-read.v1': '{"baseline":20}',
  'damiao.composer-draft.v1:main': '未发送',
  'damiao.composer-draft.v1:thread:thread-1': 'draft',
}
const rejected = {
  'damiao.host-token': 'secret',
  'damiao.composer-draft.v1:main.other': 'bad',
  'damiao.composer-draft.v1:thread:../path': 'bad',
  'damiao.composer-draft.v1:thread:': 'bad',
  'damiao.composer-draft.v1:thread:object': { invalid: true },
  'damiao.anything': 'bad',
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'damiao-prefs-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  function launch(home = 'example-home', url = origin) {
    const contents = { ipc: new EventEmitter(), mainFrame: { url: url + '/#pair=example' } }
    attachPreferences(contents, url, root, join(root, home))
    const ipc = (action, data, overrides) => {
      const event = { sender: contents, senderFrame: contents.mainFrame, ...overrides }
      contents.ipc.emit('damiao:preferences', event, action, data)
      return event.returnValue
    }
    ipc.navigate = (url) => { contents.mainFrame.url = url }
    return ipc
  }
  return { launch, directory: join(root, 'workbench') }
}

test('only workbench preferences and drafts survive an origin change within one Agent Home', (t) => {
  const { launch, directory } = fixture(t)
  const ipc = launch()
  const matcher = new RegExp(ipc('restore').keys)
  assert.ok(!matcher.test('damiao.host-token'))
  ipc('save', { ...preferences, ...rejected })
  const files = readdirSync(directory)
  assert.equal(files.length, 1)
  assert.match(files[0], /^[a-f0-9]{64}\.json$/)
  const file = join(directory, files[0])
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), preferences)
  assert.deepEqual(launch('./example-home', 'http://127.0.0.1:23457')('restore').values, preferences)
  assert.deepEqual(launch('other-home')('restore').values, {})
  ipc('save', {})
  assert.deepEqual(launch()('restore').values, {})
  writeFileSync(file, JSON.stringify(rejected))
  assert.deepEqual(launch()('restore').values, {})
  writeFileSync(file, '{')
  assert.deepEqual(launch()('restore').values, {})
})

test('subframes, unrelated windows and redirected frames cannot read or replace preferences', (t) => {
  const { launch } = fixture(t)
  const ipc = launch()
  ipc('save', preferences)
  for (const overrides of [{ senderFrame: null }, { senderFrame: { url: origin } }, { sender: {} }]) {
    assert.equal(ipc('restore', undefined, overrides), null)
    ipc('save', {}, overrides)
  }
  ipc.navigate('http://127.0.0.1:23457/')
  assert.equal(ipc('restore'), null)
  ipc('save', {})
  assert.deepEqual(launch()('restore').values, preferences)
})
