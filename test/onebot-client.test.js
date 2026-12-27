import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocketServer } from 'ws'

import { OneBotClient, OneBotError } from '../src/onebot/client.js'

/**
 * Start a tiny OneBot 11 facade that answers the login handshake and records
 * every action. Tests inject additional behaviour through `onAction`.
 */
async function startFakeOneBot({ selfId = '10000', token, onAction } = {}) {
  const actions = []
  let connections = 0
  const sockets = new Set()
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise(resolve => wss.once('listening', resolve))
  wss.on('connection', (socket, request) => {
    connections += 1
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    if (token !== undefined && request.headers.authorization !== `Bearer ${token}`) {
      socket.close(1008, 'bad token')
      return
    }
    socket.on('message', raw => {
      let message
      try { message = JSON.parse(raw.toString()) } catch { return }
      actions.push(message)
      if (message.action === 'get_login_info') {
        socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: selfId, nickname: 'bot' }, echo: message.echo }))
        return
      }
      void Promise.resolve(onAction?.(message, socket)).then(result => {
        if (result === undefined) return
        if (result && result.__raw === true) {
          socket.send(JSON.stringify(result.payload))
        } else {
          socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: result, echo: message.echo }))
        }
      })
    })
  })
  return {
    port: wss.address().port,
    url: `ws://127.0.0.1:${wss.address().port}`,
    actions,
    sockets,
    get connections() { return connections },
    push(payload) {
      for (const socket of sockets) socket.send(JSON.stringify(payload))
    },
    close: () => new Promise(resolve => {
      for (const socket of sockets) socket.terminate()
      wss.close(() => resolve())
    }),
  }
}

async function waitFor(predicate, timeoutMs = 3_000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out')
    await delay(10)
  }
}

test('client logs in with the bearer token, emits events and correlates actions', async t => {
  const server = await startFakeOneBot({
    token: 'secret-token',
    onAction: message => message.action === 'send_group_msg' ? { message_id: 77 } : { ok: true },
  })
  const client = new OneBotClient({
    url: server.url,
    token: 'secret-token',
    actionTimeoutMs: 500,
    heartbeatIntervalMs: 10_000,
    reconnectMinMs: 40,
    reconnectMaxMs: 80,
  })
  t.after(async () => {
    await client.stop()
    await server.close()
  })
  const events = []
  client.on('event', event => events.push(event))
  client.start()
  await waitFor(() => client.ready)
  assert.equal(client.selfId, '10000')
  assert.equal(client.selfName, 'bot')
  assert.equal(client.state.selfName, 'bot')
  assert.equal(client.state.status, 'connected')

  const result = await client.call('send_group_msg', { group_id: 123, message: 'hi' })
  assert.equal(result.message_id, 77)
  const send = server.actions.find(action => action.action === 'send_group_msg')
  assert.deepEqual(send.params, { group_id: 123, message: 'hi' })
  assert.equal(send.echo, 'qqsv-' + send.echo.slice('qqsv-'.length))

  server.push({ post_type: 'message', message_type: 'private', user_id: 1, message_id: 1, message: 'x' })
  await waitFor(() => events.length === 1)
  assert.equal(events[0].message, 'x')
})

test('client rejects failed actions and removes the pending echo', async t => {
  const server = await startFakeOneBot({
    onAction: message => ({
      __raw: true,
      payload: { status: 'failed', retcode: 1404, wording: 'no such group', echo: message.echo },
    }),
  })
  const client = new OneBotClient({ url: server.url, actionTimeoutMs: 500, reconnectMinMs: 40, reconnectMaxMs: 80 })
  t.after(async () => {
    await client.stop()
    await server.close()
  })
  client.start()
  await waitFor(() => client.ready)
  await assert.rejects(
    client.call('send_group_msg', { group_id: 1, message: 'x' }),
    error => error instanceof OneBotError && error.code === 'ONEBOT_ACTION_FAILED' && error.details.retcode === 1404,
  )
  assert.equal(client.pending.size, 0)
})

test('client times out an unanswered action without wedging the socket', async t => {
  const server = await startFakeOneBot({ onAction: () => undefined })
  const client = new OneBotClient({ url: server.url, actionTimeoutMs: 80, reconnectMinMs: 40, reconnectMaxMs: 80 })
  t.after(async () => {
    await client.stop()
    await server.close()
  })
  client.start()
  await waitFor(() => client.ready)
  await assert.rejects(client.call('get_group_info', { group_id: 1 }), error => error.code === 'ONEBOT_TIMEOUT')
  assert.equal(client.pending.size, 0)
  assert.equal(client.ready, true)
})

test('client reconnects after a dropped socket and keeps working', async t => {
  const server = await startFakeOneBot({ onAction: () => ({ message_id: 1 }) })
  const client = new OneBotClient({ url: server.url, actionTimeoutMs: 500, reconnectMinMs: 40, reconnectMaxMs: 80 })
  t.after(async () => {
    await client.stop()
    await server.close()
  })
  client.start()
  await waitFor(() => client.ready)
  const firstPort = server.port
  assert.equal(firstPort, server.port)
  for (const socket of server.sockets) socket.terminate()
  await waitFor(() => client.ready && client.reconnectAttempts === 0 && server.connections >= 2)
  await waitFor(() => client.ready)
  const result = await client.call('send_private_msg', { user_id: 1, message: 'x' })
  assert.equal(result.message_id, 1)
})

test('client stops permanently when the logged-in id does not match', async t => {
  const server = await startFakeOneBot({ selfId: '999' })
  const client = new OneBotClient({ url: server.url, expectedSelfId: '10000', reconnectMinMs: 40, reconnectMaxMs: 80 })
  t.after(async () => {
    await client.stop()
    await server.close()
  })
  client.start()
  await waitFor(() => client.fatal !== undefined)
  assert.equal(client.fatal.code, 'ONEBOT_SELF_ID_MISMATCH')
  await delay(150)
  assert.equal(client.ready, false)
  assert.equal(client.reconnectAttempts, 0)
})
