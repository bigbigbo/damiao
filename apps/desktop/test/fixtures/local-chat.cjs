const assert = require('node:assert/strict')
const { once } = require('node:events')
const { mkdirSync, writeFileSync } = require('node:fs')
const { createServer } = require('node:http')
const { tmpdir } = require('node:os')
const { basename, dirname, join, resolve } = require('node:path')

// Only the provider is scripted. The composer, API, Pi session and event stream
// use the packaged application. Configure it while the first daemon is stopped.
module.exports = async function localChat(env) {
  assert.equal(dirname(env.HOME), resolve(tmpdir()))
  assert.match(basename(env.HOME), /^damiao-parity-[\w-]+$/)
  assert.equal(env.DAMIAO_DIR, join(env.HOME, '.damiao'))
  assert.equal(env.PI_CODING_AGENT_DIR, join(env.HOME, '.pi/agent'))
  env.PI_OFFLINE = '1'

  let pending
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') return response.writeHead(404).end()
    try {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const last = body.messages.findLast(message => message.role === 'user')
      const match = pending && body.model === 'test' && body.stream === true
        && JSON.stringify(last?.content ?? '').includes(pending.prompt)
      // An unrelated background review must never satisfy a composer assertion.
      const content = match ? pending.reply : 'NO_ACTION'
      if (match) pending.requests++
      response.setHeader('Content-Type', 'text/event-stream')
      const send = (delta, finish = null) => response.write('data: ' + JSON.stringify({
        id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'test',
        choices: [{ index: 0, delta, finish_reason: finish }],
      }) + '\n\n')
      send({ role: 'assistant', content: content.slice(0, 3) })
      send({ content: content.slice(3) })
      send({}, 'stop')
      response.end('data: [DONE]\n\n')
    } catch {
      response.writeHead(400).end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  function close() {
    server.close()
    server.closeAllConnections()
  }

  try {
    const provider = {
      api: 'openai-completions', apiKey: 'offline', baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      models: [{
        id: 'test', name: '本地对话测试', reasoning: false, input: ['text'], contextWindow: 128_000, maxTokens: 512,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }],
    }
    const write = (path, json) => writeFileSync(path, JSON.stringify(json), { mode: 0o600, flag: 'wx' })
    mkdirSync(env.PI_CODING_AGENT_DIR, { recursive: true })
    write(join(env.PI_CODING_AGENT_DIR, 'models.json'), { providers: { loopback: provider } })
    write(join(env.DAMIAO_DIR, 'brain-config.json'), {
      provider: 'loopback', modelId: 'test', thinkingLevel: null, updatedAt: new Date().toISOString(),
    })
  } catch (error) {
    close()
    throw error
  }

  async function exercise(page, label) {
    assert.ok(label === 'Electron' || label === 'Web')
    assert.equal(new URL(page.url()).hostname, '127.0.0.1')
    const ready = await page.evaluate(async () => {
      const response = await fetch('/v1/bootstrap', {
        headers: { Authorization: 'Bearer ' + localStorage.getItem('damiao.host-token') }, redirect: 'error',
      })
      const { effectiveBrainModel: model } = await response.json()
      return model?.provider === 'loopback' && model.modelId === 'test' && model.modelReady
    })
    assert.ok(ready, 'Expected the isolated loopback model')
    const side = label === 'Electron' ? '桌面版' : '网页版'
    const prompt = `干吧，先整理${side}反馈。`
    const reply = `收到，已整理${side}反馈。`
    await page.getByTestId('sidebar-main-button').click()
    const input = page.getByTestId('main-composer').getByRole('textbox')
    await input.fill(prompt)
    pending = { prompt, reply, requests: 0 }
    const [posted] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === '/v1/messages' && r.request().method() === 'POST'),
      input.press('Enter'),
    ])
    assert.equal(posted.status(), 201)
    const { message } = await posted.json()
    assert.equal(message.role, 'user')
    assert.equal(message.content, prompt)
    await page.getByTestId('message-item-' + message.id).filter({ hasText: prompt }).waitFor()
    await page.getByTestId(/^assistant-reply-body-/).getByText(reply, { exact: true }).first().waitFor()
    assert.equal(pending.requests, 1, label + ' produced exactly one matching model request')
    assert.equal(await input.inputValue(), '')
    pending = undefined
    return { prompt, reply }
  }
  return { exercise, close }
}
