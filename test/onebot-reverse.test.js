import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'

import { OneBotClient } from '../src/onebot/client.js'

async function freePort() {
  const server = net.createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

async function waitFor(predicate, timeoutMs = 3_000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out')
    await delay(10)
  }
}

/** Mimic the small part of NapCat's reverse WebSocket client we depend on. */
class ReverseOneBot {
  constructor(url, { token, selfId = '10000', onAction } = {}) {
    this.url = url
    this.token = token
    this.selfId = selfId
    this.onAction = onAction
    this.actions = []
    this.received = []
    this.socket = new WebSocket(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Self-ID': selfId,
        'x-client-role': 'Universal',
      },
    })
    this.socket.on('message', raw => {
      const action = JSON.parse(raw.toString())
      this.actions.push(action)
      if (action.action === 'get_login_info') {
        this.send({ status: 'ok', retcode: 0, data: { user_id: Number(selfId), nickname: 'fake-bot' }, echo: action.echo })
        return
      }
      const data = this.onAction?.(action) ?? null
      this.send({ status: 'ok', retcode: 0, data, echo: action.echo })
    })
  }

  send(payload) {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(payload))
  }

  pushEvent(payload) {
    this.send(payload)
  }

  async opened() {
    if (this.socket.readyState === WebSocket.OPEN) return
    await new Promise((resolve, reject) => {
      this.socket.once('open', resolve)
      this.socket.once('error', reject)
    })
  }

  close() {
    this.socket.terminate()
  }
}

async function startServerClient(t, options = {}) {
  const port = await freePort()
  const client = new OneBotClient({
    mode: 'server',
    listenHost: '127.0.0.1',
    listenPort: port,
    listenPath: '/ws',
    token: 'reverse-secret',
    actionTimeoutMs: 500,
    reconnectMinMs: 40,
    reconnectMaxMs: 80,
    ...options,
  })
  t.after(async () => { await client.stop() })
  client.start()
  await waitFor(() => client.state.status === 'listening')
  return { client, port, url: `ws://127.0.0.1:${port}/ws` }
}

test('reverse mode accepts a token-authenticated OneBot client and serves actions', async t => {
  const { client, url } = await startServerClient(t)
  const events = []
  client.on('event', event => events.push(event))
  const fake = new ReverseOneBot(url, { token: 'reverse-secret', onAction: action => action.action === 'send_private_msg' ? { message_id: 55 } : null })
  t.after(() => fake.close())
  await fake.opened()
  await waitFor(() => client.ready)
  assert.equal(client.state.mode, 'server')
  assert.equal(client.selfId, '10000')

  const result = await client.call('send_private_msg', { user_id: 1, message: 'hello' })
  assert.equal(result.message_id, 55)
  const sent = fake.actions.find(action => action.action === 'send_private_msg')
  assert.deepEqual(sent.params, { user_id: 1, message: 'hello' })

  fake.pushEvent({ post_type: 'message', message_type: 'private', user_id: 7, message_id: 1, message: 'hi' })
  await waitFor(() => events.length === 1)
  assert.equal(events[0].message, 'hi')
})

test('reverse mode rejects a wrong token and accepts the next correct connection', async t => {
  const { client, url } = await startServerClient(t)
  const bad = new ReverseOneBot(url, { token: 'wrong-token' })
  t.after(() => bad.close())
  await bad.opened()
  await waitFor(() => bad.socket.readyState === WebSocket.CLOSED)
  assert.equal(client.ready, false)
  assert.equal(client.state.status, 'listening')

  const good = new ReverseOneBot(url, { token: 'reverse-secret' })
  t.after(() => good.close())
  await good.opened()
  await waitFor(() => client.ready)
  assert.equal(client.selfId, '10000')
})

test('reverse mode waits for the next connection after a socket drops', async t => {
  const { client, url } = await startServerClient(t)
  const first = new ReverseOneBot(url, { token: 'reverse-secret' })
  await first.opened()
  await waitFor(() => client.ready)
  first.close()
  await waitFor(() => client.ready === false && client.state.status === 'listening')
  const second = new ReverseOneBot(url, { token: 'reverse-secret' })
  t.after(() => second.close())
  await second.opened()
  await waitFor(() => client.ready)
  assert.equal(client.selfId, '10000')
})

test('reverse mode authenticates with access_token in the query string', async t => {
  const { client, port } = await startServerClient(t)
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?access_token=reverse-secret`, {
    headers: { 'X-Self-ID': '10000' },
  })
  t.after(() => { try { socket.terminate() } catch { /* ignore */ } })
  socket.on('message', raw => {
    const action = JSON.parse(raw.toString())
    if (action.action === 'get_login_info') {
      socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 10000 }, echo: action.echo }))
    }
  })
  await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
  await waitFor(() => client.ready)
})
