import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'

import { resolveConfig } from '../src/config.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { BUFFER_KEY, INBOX_KEY } from '../src/state.js'
import { buildTools } from '../src/tools/index.js'

const BASE = 1_700_000_000_000

function fakeDomain() {
  const tables = new Map()
  const api = name => {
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
  }
  return { table: api, maps: tables, close: async () => {} }
}

function makeRuntime({ call } = {}) {
  const runtime = new QQSupervisorRuntime(
    { logger: { info() {}, warn() {}, error() {} } },
    resolveConfig({
      cwd: process.cwd(),
      historyFile: path.join(os.tmpdir(), 'qq-digest-cadence-test', 'history.sqlite'),
      digestIntervalMs: 300_000,
      digestAfterSendIntervalMs: 60_000,
      mediaDownload: false,
    }),
  )
  runtime.started = true
  runtime.stopping = false
  runtime.sessionId = 'supervisor-cadence'
  runtime.domain = fakeDomain()
  runtime.client = {
    selfId: '10000',
    stop: async () => {},
    call: call ?? (async () => ({ message_id: 'out-cadence-1' })),
  }
  runtime.schedulePump = () => {}
  return runtime
}

function bufferedMessage(text = '群里刚有人说话') {
  return {
    chatKey: 'group:900',
    chatName: '测试群',
    senderId: '20001',
    senderName: '小明',
    messageId: 'in-cadence-1',
    timeMs: BASE,
    text,
    addressed: false,
  }
}

function sendTool(runtime) {
  const tool = buildTools(runtime).find(candidate => candidate.name === 'qq_chat')
  assert.ok(tool)
  return tool
}

async function sendText(runtime, text, callId) {
  return sendTool(runtime).execute(
    { action: 'send', chat: 'group:900', text },
    { agent: { id: runtime.sessionId }, callId, signal: new AbortController().signal },
  )
}

async function settle() {
  await new Promise(resolve => setImmediate(resolve))
}

test('a successful qq_chat send checks buffered groups after one minute, then resumes the normal interval', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: BASE })
  const runtime = makeRuntime()
  try {
    await runtime.domain.table('buffer').put(BUFFER_KEY, { items: [bufferedMessage()] })
    await runtime.domain.table('inbox').put(INBOX_KEY, { items: [] })

    const first = await sendText(runtime, '总控刚在群里说话了', 'cadence-send-1')
    assert.equal(first.status, 'confirmed')
    assert.equal(runtime.digestDueAt, BASE + 60_000)
    assert.equal(runtime.domain.table('inbox').get(INBOX_KEY).items.length, 0)

    mock.timers.tick(59_999)
    await settle()
    assert.equal(runtime.digestDueAt, BASE + 60_000, 'the fast round is not early')
    assert.equal(runtime.domain.table('inbox').get(INBOX_KEY).items.length, 0)

    mock.timers.tick(1)
    await settle()
    const inbox = runtime.domain.table('inbox').get(INBOX_KEY)?.items ?? []
    assert.equal(inbox.length, 1)
    assert.equal(inbox[0].kind, 'digest')
    assert.match(inbox[0].text, /群里刚有人说话/)
    assert.deepEqual(runtime.domain.table('buffer').get(BUFFER_KEY)?.items ?? [], [])
    assert.equal(runtime.digestDueAt, BASE + 60_000 + 300_000, 'without another send the next round is back to five minutes')

    const second = await sendText(runtime, '这轮又回了一句', 'cadence-send-2')
    assert.equal(second.status, 'confirmed')
    assert.equal(runtime.digestDueAt, BASE + 60_000 + 60_000, 'another successful send shortens the next round again')

    mock.timers.tick(60_000)
    await settle()
    assert.equal(runtime.digestDueAt, BASE + 60_000 + 60_000 + 300_000)
  } finally {
    try {
      await runtime.stop()
    } finally {
      mock.timers.reset()
    }
  }
})

test('a failed send leaves the already planned digest time unchanged', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: BASE })
  let fail = false
  const runtime = makeRuntime({
    call: async () => {
      if (fail) throw new Error('simulated send failure')
      return { message_id: 'out-cadence-failed-check' }
    },
  })
  try {
    const first = await sendText(runtime, '第一句成功', 'cadence-fail-1')
    assert.equal(first.status, 'confirmed')
    assert.equal(runtime.digestDueAt, BASE + 60_000)

    mock.timers.tick(10_000)
    const planned = runtime.digestDueAt
    const timer = runtime.digestTimer
    fail = true
    const failed = await sendText(runtime, '这句没有发出', 'cadence-fail-2')
    assert.equal(failed.status, 'failed')
    assert.equal(runtime.digestDueAt, planned)
    assert.equal(runtime.digestTimer, timer)
  } finally {
    try {
      await runtime.stop()
    } finally {
      mock.timers.reset()
    }
  }
})
