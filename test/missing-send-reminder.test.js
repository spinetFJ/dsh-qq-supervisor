import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { MISSING_SEND_REMINDER_TEXT, QQSupervisorRuntime } from '../src/runtime.js'
import { INBOX_KEY } from '../src/state.js'
import { OWNER_QQ } from '../src/owner.js'

function installFakeDomain(runtime) {
  const tables = new Map()
  runtime.domain = {
    table(name) {
      if (!tables.has(name)) {
        const map = new Map()
        tables.set(name, {
          map,
          api: {
            get: key => map.get(key),
            put: async (key, value) => { map.set(key, value) },
            update: async (key, change) => {
              const next = change(map.get(key))
              map.set(key, next)
              return next
            },
            entries: () => map.entries(),
          },
        })
      }
      return tables.get(name).api
    },
  }
  return { table: name => tables.get(name)?.map }
}

function makeRuntime({ config = {}, sessionController } = {}) {
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get(name) {
      if (name === 'sessionController') return sessionController
      return undefined
    },
    on() { return () => {} },
  }
  if (sessionController !== undefined) ctx.sessionController = sessionController
  const runtime = new QQSupervisorRuntime(ctx, {
    cwd: os.tmpdir(),
    historyFile: path.join(os.tmpdir(), 'qq-missing-send-reminder-test', 'history.sqlite'),
    ...config,
  })
  runtime.sessionId = 'supervisor-self'
  runtime.abort = new AbortController()
  installFakeDomain(runtime)
  runtime.domain.table('inbox').put(INBOX_KEY, { items: [] })
  runtime.pumpCalls = 0
  runtime.schedulePump = () => { runtime.pumpCalls += 1 }
  return runtime
}

async function inboxItems(runtime) {
  return runtime.domain.table('inbox').get(INBOX_KEY)?.items ?? []
}

function startTrackedTurn(runtime, { turn = 1, requestId = 'req-1', reminder = false } = {}) {
  runtime.trackedPrompts.set(requestId, reminder ? 'reminder' : 'normal')
  runtime.observeSessionEvent({ id: runtime.sessionId }, { type: 'turn/start', data: { turn } })
  runtime.observeAgentInboxClaimed({
    agent: { id: runtime.sessionId },
    turn,
    message: { source: { kind: 'user', rpcId: requestId } },
  })
}

function endTurn(runtime, turn, kind = 'completed') {
  return runtime.observeSessionEvent(
    { id: runtime.sessionId },
    { type: 'turn/end', data: { turn, reason: { kind } } },
  )
}

test('a completed plugin-delivered turn without a QQ send queues exactly one short system reminder', async () => {
  const runtime = makeRuntime()
  startTrackedTurn(runtime)
  const pending = endTurn(runtime, 1)
  assert.ok(pending instanceof Promise)
  await pending

  const items = await inboxItems(runtime)
  assert.equal(items.length, 1)
  assert.equal(items[0].kind, 'reminder')
  assert.equal(items[0].text, MISSING_SEND_REMINDER_TEXT)
  assert.match(items[0].text, /^系统提醒：/)
  assert.match(items[0].text, /没有成功调用发送 QQ 的工具/)
  assert.match(items[0].text, /如果本该在 QQ 回复，请现在补发；不需要的话忽略本条/)
  assert.doesNotMatch(items[0].text, /<qq-message|<qq-digest|主人刚才说|用户说/)
  assert.equal(runtime.pumpCalls, 1)

  assert.equal(endTurn(runtime, 1), undefined, 'the same turn cannot enqueue a second reminder')
  assert.equal((await inboxItems(runtime)).length, 1)

  // The reminder itself is a tracked prompt, but its turn is marked as a
  // reminder turn and therefore may not enqueue another reminder.
  startTrackedTurn(runtime, { turn: 2, requestId: items[0].id, reminder: true })
  assert.equal(endTurn(runtime, 2), undefined)
  assert.equal((await inboxItems(runtime)).length, 1)
})

test('a confirmed send in the turn suppresses the reminder; failed or uncertain sends do not', async () => {
  const confirmed = makeRuntime()
  confirmed.client = { selfId: '999999', async call() { return { message_id: 'sent-1' } } }
  startTrackedTurn(confirmed)
  const sent = await confirmed.sendQQ({ chat: 'private:10001', text: 'hello', callId: 'call-1' })
  assert.equal(sent.status, 'confirmed')
  assert.equal(confirmed.qqTurnStates.get(1).sent, true)
  assert.equal(endTurn(confirmed, 1), undefined)
  assert.equal((await inboxItems(confirmed)).length, 0)

  const cancelled = makeRuntime()
  cancelled.client = { selfId: '999999', async call() { throw new Error('should not be called') } }
  startTrackedTurn(cancelled)
  const controller = new AbortController()
  controller.abort(new Error('new incoming QQ message'))
  const unsent = await cancelled.sendQQ({ chat: 'private:10001', text: 'hello', callId: 'call-2', signal: controller.signal })
  assert.equal(unsent.status, 'failed')
  assert.equal(cancelled.qqTurnStates.get(1).sent, false)
  await endTurn(cancelled, 1)
  assert.equal((await inboxItems(cancelled)).length, 1)

  const uncertain = makeRuntime()
  uncertain.client = {
    selfId: '999999',
    async call() { throw Object.assign(new Error('timed out'), { code: 'ONEBOT_TIMEOUT' }) },
  }
  startTrackedTurn(uncertain)
  const maybe = await uncertain.sendQQ({ chat: 'private:10001', text: 'hello', callId: 'call-3' })
  assert.equal(maybe.status, 'uncertain')
  assert.equal(uncertain.qqTurnStates.get(1).sent, false)
  await endTurn(uncertain, 1)
  assert.equal((await inboxItems(uncertain)).length, 1)
})

test('send_poke and send_file success also count as a successful QQ send', async () => {
  const poke = makeRuntime()
  poke.client = { selfId: '999999', async call() { return {} } }
  startTrackedTurn(poke)
  const poked = await poke.sendPoke({ chat: 'private:10001' })
  assert.equal(poked.status, 'confirmed')
  assert.equal(poke.qqTurnStates.get(1).sent, true)
  assert.equal(endTurn(poke, 1), undefined)
  assert.equal((await inboxItems(poke)).length, 0)

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-missing-send-file-'))
  try {
    const file = path.join(dir, 'a.txt')
    await fs.writeFile(file, 'attachment', 'utf8')
    const sendFile = makeRuntime()
    sendFile.currentInboundText = `<qq-message chat="private:${OWNER_QQ}" sender_id="${OWNER_QQ}" addressed="true">发文件</qq-message>`
    sendFile.client = { selfId: '999999', async call() { return { message_id: 'file-msg-1', file_id: 'file-1' } } }
    startTrackedTurn(sendFile)
    const uploaded = await sendFile.sendFile({ chat: `private:${OWNER_QQ}`, file, callId: 'call-file-1' })
    assert.equal(uploaded.status, 'confirmed')
    assert.equal(sendFile.qqTurnStates.get(1).sent, true)
    assert.equal(endTurn(sendFile, 1), undefined)
    assert.equal((await inboxItems(sendFile)).length, 0)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('the setting disables reminders; untracked, non-supervisor, aborted and errored turns never trigger one', async () => {
  const disabled = makeRuntime({ config: { remindMissingSend: false } })
  startTrackedTurn(disabled)
  assert.equal(endTurn(disabled, 1), undefined)
  assert.equal((await inboxItems(disabled)).length, 0)

  const runtime = makeRuntime()
  // A manual desktop/scheduled prompt has no tracked request id.
  runtime.observeSessionEvent({ id: runtime.sessionId }, { type: 'turn/start', data: { turn: 1 } })
  await endTurn(runtime, 1)
  assert.equal((await inboxItems(runtime)).length, 0)

  startTrackedTurn(runtime, { turn: 2, requestId: 'req-2' })
  assert.equal(
    runtime.observeSessionEvent({ id: 'ordinary-sub-session' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } }),
    undefined,
  )
  await endTurn(runtime, 2, 'aborted')
  assert.equal((await inboxItems(runtime)).length, 0)

  startTrackedTurn(runtime, { turn: 3, requestId: 'req-3' })
  await endTurn(runtime, 3, 'error')
  assert.equal((await inboxItems(runtime)).length, 0)

  startTrackedTurn(runtime, { turn: 4, requestId: 'req-4' })
  await endTurn(runtime, 4, 'max-tokens')
  assert.equal((await inboxItems(runtime)).length, 0)

  startTrackedTurn(runtime, { turn: 5, requestId: 'req-5' })
  await endTurn(runtime, 5, 'completed')
  assert.equal((await inboxItems(runtime)).length, 1, 'a later completed tracked turn still gets its one reminder')
})

test('the real inbox pump records tracked prompt kinds and a reminder turn does not recurse', async () => {
  const prompts = []
  const sessionController = {
    async prompt(request) {
      prompts.push(request)
      return { accepted: true }
    },
  }
  const runtime = makeRuntime({ sessionController })
  runtime.schedulePump = QQSupervisorRuntime.prototype.schedulePump.bind(runtime)
  await runtime.domain.table('inbox').put(INBOX_KEY, {
    items: [{ id: 'qq-1', kind: 'digest', text: '<qq-digest>...</qq-digest>', createdAt: Date.now() }],
  })

  runtime.schedulePump()
  await runtime.pumpPromise
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].requestId, 'qq-1')
  assert.equal(prompts[0].mode, 'queue')
  assert.equal(runtime.trackedPrompts.get('qq-1'), 'normal')

  runtime.observeSessionEvent({ id: runtime.sessionId }, { type: 'turn/start', data: { turn: 1 } })
  runtime.observeAgentInboxClaimed({ agent: { id: runtime.sessionId }, turn: 1, message: { source: { rpcId: 'qq-1' } } })
  await endTurn(runtime, 1)
  // Let the queued reminder be delivered by the real pump.
  await runtime.pumpPromise
  assert.equal(prompts.length, 2)
  assert.equal(prompts[1].mode, 'queue')
  assert.equal(prompts[1].content[0].text, MISSING_SEND_REMINDER_TEXT)
  const reminderId = prompts[1].requestId
  assert.equal(runtime.trackedPrompts.get(reminderId), 'reminder')
  assert.equal((await inboxItems(runtime)).length, 0)

  runtime.observeSessionEvent({ id: runtime.sessionId }, { type: 'turn/start', data: { turn: 2 } })
  runtime.observeAgentInboxClaimed({ agent: { id: runtime.sessionId }, turn: 2, message: { source: { rpcId: reminderId } } })
  assert.equal(endTurn(runtime, 2), undefined)
  await runtime.pumpPromise
  assert.equal(prompts.length, 2, 'the reminder turn did not trigger another prompt')
  assert.equal((await inboxItems(runtime)).length, 0)
})
