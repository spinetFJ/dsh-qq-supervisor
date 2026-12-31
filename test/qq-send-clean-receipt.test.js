import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { OWNER_QQ } from '../src/owner.js'
import { resolveConfig } from '../src/config.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { buildQqTools } from '../src/tools/qq.js'

const SELF = '200002'
const OWNER_ENVELOPE = `<qq-message chat="private:${OWNER_QQ}" sender_id="${OWNER_QQ}" addressed="true">测试</qq-message>`
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
const MEMORY_FIELDS = [
  'semanticHits',
  'semanticCheck',
  'querySource',
  'threshold',
  'hits',
  'blocked',
  'sent',
  'code',
]

async function withTempDir(run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-send-clean-receipt-'))
  try {
    return await run(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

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
  return { table: api }
}

async function makeRuntime(dir, { config = {}, clientCall } = {}) {
  const calls = []
  const memorySearchCalls = []
  const resolved = resolveConfig({
    cwd: dir,
    historyFile: path.join(dir, 'state', 'history.sqlite'),
    memoryEmbeddingModelDir: path.join(dir, 'fake-model'),
    // These settings were removed with the pre-send check. Passing stale
    // values (e.g. from an old saved settings override) must be a harmless no-op.
    sendSemanticCheckEnabled: true,
    sendSemanticCheckMinSimilarity: 0.01,
    sendSemanticCheckReasoningMinSimilarity: 0.01,
    sendSemanticCheckTimeoutMs: 200,
    ...config,
  })
  const runtime = new QQSupervisorRuntime(
    { logger: { info() {}, warn() {}, error() {} } },
    resolved,
  )
  runtime.started = false
  runtime.stopping = false
  runtime.sessionId = 'supervisor-send-clean-receipt-test'
  runtime.currentInboundText = OWNER_ENVELOPE
  runtime.currentQqTurn = 1
  runtime.domain = fakeDomain()
  runtime.schedulePump = () => {}
  runtime.client = {
    selfId: SELF,
    selfName: '铃',
    ready: true,
    async call(action, params) {
      calls.push({ action, params })
      if (clientCall !== undefined) return await clientCall({ action, params, attempt: calls.length })
      return { message_id: `out-${calls.length}` }
    },
  }
  // A trap: any attempt by sendQQ to look up memory would hit these methods and
  // be recorded (and fail). A normal send must never call them.
  const memoryTrap = async method => {
    memorySearchCalls.push(method)
    throw new Error(`send must not access the memory index (${method})`)
  }
  runtime.memorySearchStore = {
    searchSources: async () => await memoryTrap('searchSources'),
    search: async () => await memoryTrap('search'),
    reindex: async () => await memoryTrap('reindex'),
  }
  runtime.memorySearchStoreKey = JSON.stringify({
    memoryPath: runtime.memoryPath,
    indexDir: path.dirname(runtime.config.historyFile),
    modelDir: path.normalize(runtime.config.memoryEmbeddingModelDir),
    slangPath: '',
    provider: 'local',
    providerKey: `local:${path.normalize(runtime.config.memoryEmbeddingModelDir)}`,
  })
  return { runtime, calls, memorySearchCalls }
}

function assertCleanReceipt(receipt, expectedKeys) {
  assert.deepEqual(Object.keys(receipt).sort(), expectedKeys.slice().sort())
  for (const key of MEMORY_FIELDS) {
    assert.equal(key in receipt, false, `receipt must not contain ${key}`)
  }
  assert.equal(JSON.stringify(receipt).includes('semanticHits'), false)
  assert.equal(JSON.stringify(receipt).includes('semanticCheck'), false)
}

test('sendQQ returns the legacy receipt shape and never touches the memory indexes', async () => {
  await withTempDir(async dir => {
    const { runtime, calls, memorySearchCalls } = await makeRuntime(dir)
    assert.equal(runtime.config.styleGateEnabled, false, 'the optional style gate stays off')
    for (const key of [
      'sendSemanticCheckEnabled',
      'sendSemanticCheckMinSimilarity',
      'sendSemanticCheckReasoningMinSimilarity',
      'sendSemanticCheckTimeoutMs',
    ]) {
      assert.equal(key in runtime.config, false, `${key} must not exist on the live runtime config`)
    }
    const chat = `private:${OWNER_QQ}`
    const sent = await runtime.sendQQ({ chat, text: '工字钢是什么意思', callId: 'clean-1' })
    assert.equal(sent.status, 'confirmed')
    assert.equal(sent.chat, chat)
    assert.equal(sent.messageIds.length, 1)
    assert.equal(sent.parts.length, 1)
    assert.equal(sent.parts[0].ok, true)
    assertCleanReceipt(sent, ['chat', 'messageIds', 'parts', 'status', 'stickerCombo'])
    assert.deepEqual(memorySearchCalls, [])
    assert.equal(calls.length, 1)

    const again = await runtime.sendQQ({ chat, text: '工字钢是什么意思', callId: 'clean-2' })
    assert.equal(again.status, 'confirmed')
    assertCleanReceipt(again, ['chat', 'messageIds', 'parts', 'status', 'stickerCombo'])
    assert.deepEqual(memorySearchCalls, [], 'repeated sends must not start any memory access')
    assert.equal(calls.length, 2)
    assert.equal(runtime.styleTextStreak.get(chat), undefined, 'disabled style gate neither blocks nor accumulates')
  })
})

test('step reasoning capture is unchanged and sending neither reads nor consumes it', async () => {
  await withTempDir(async dir => {
    const { runtime, calls, memorySearchCalls } = await makeRuntime(dir)
    const reasoning = '我想起海风鲸鱼的约定，回复要避开旧日期。'
    runtime.observeSessionEvent({ id: runtime.sessionId }, { type: 'turn/start', data: { turn: 1 } })
    runtime.observeSessionEvent({ id: runtime.sessionId }, { type: 'step/start', data: { turn: 1, step: 1 } })
    runtime.observeSessionEvent(
      { id: runtime.sessionId },
      {
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: reasoning },
              { type: 'tool-call', id: 'call-1', name: 'qq_chat', arguments: '{}' },
            ],
          },
        },
      },
    )
    assert.equal(runtime.currentStepReasoning, reasoning)
    assert.deepEqual(runtime.currentSupervisorStep, { turn: 1, step: 1 })

    const sent = await runtime.sendQQ({ chat: `private:${OWNER_QQ}`, text: '今天天气不错', callId: 'reasoning-clean' })
    assert.equal(sent.status, 'confirmed')
    assertCleanReceipt(sent, ['chat', 'messageIds', 'parts', 'status', 'stickerCombo'])
    assert.deepEqual(memorySearchCalls, [])
    assert.equal(calls.length, 1)
    assert.equal(runtime.currentStepReasoning, reasoning, 'send must not consume, clear or rewrite step reasoning')
    assert.deepEqual(runtime.currentSupervisorStep, { turn: 1, step: 1 })

    runtime.observeSessionEvent({ id: runtime.sessionId }, { type: 'step/end', data: { turn: 1, step: 1 } })
    assert.equal(runtime.currentSupervisorStep, undefined)
    assert.equal(runtime.currentStepReasoning, undefined)
  })
})

test('sticker-only and text+sticker sends deliver normally with clean receipts and no memory access', async () => {
  await withTempDir(async dir => {
    const { runtime, calls, memorySearchCalls } = await makeRuntime(dir)
    await fs.mkdir(path.join(dir, '.qq-stickers'), { recursive: true })
    await fs.writeFile(path.join(dir, '.qq-stickers', 'cat.png'), PNG)
    const chat = `private:${OWNER_QQ}`

    const stickerOnly = await runtime.sendQQ({ chat, text: '', sticker: 'cat', callId: 'sticker-only' })
    assert.equal(stickerOnly.status, 'confirmed')
    assertCleanReceipt(stickerOnly, ['chat', 'messageIds', 'parts', 'status', 'sticker', 'stickerCombo'])
    assert.equal(stickerOnly.sticker.name, 'cat')

    const sent = await runtime.sendQQ({ chat, text: '工字钢', sticker: 'cat', callId: 'caption-clean' })
    assert.equal(sent.status, 'confirmed')
    assertCleanReceipt(sent, ['chat', 'messageIds', 'parts', 'status', 'sticker', 'stickerCombo'])
    assert.equal(sent.sticker.name, 'cat')
    assert.equal(calls.length, 2)
    const segments = calls[1].params.message
    assert.ok(segments.some(segment => segment.type === 'image'))
    assert.ok(segments.some(segment => segment.type === 'text' && segment.data.text === '工字钢'))
    assert.deepEqual(memorySearchCalls, [])
  })
})

test('partial and failed delivery receipts stay clean and never mention memory', async () => {
  await withTempDir(async dir => {
    const partial = await makeRuntime(dir, {
      config: { maxMessageChars: 100 },
      clientCall: async ({ attempt }) => {
        if (attempt === 2) throw Object.assign(new Error('simulated second-part failure'), { code: 'ONEBOT_ERROR' })
        return { message_id: `out-${attempt}` }
      },
    })
    const partiallySent = await partial.runtime.sendQQ({
      chat: `private:${OWNER_QQ}`,
      text: '工字钢'.repeat(60),
      callId: 'partial-clean',
    })
    assert.equal(partiallySent.status, 'partial')
    assert.equal(partiallySent.parts.length, 2)
    assert.equal(partiallySent.parts[0].ok, true)
    assert.equal(partiallySent.parts[1].ok, false)
    assertCleanReceipt(partiallySent, ['chat', 'error', 'messageIds', 'parts', 'status', 'stickerCombo'])
    assert.deepEqual(partial.memorySearchCalls, [])

    const failed = await makeRuntime(dir, {
      clientCall: async () => { throw Object.assign(new Error('simulated delivery failure'), { code: 'ONEBOT_ERROR' }) },
    })
    const notSent = await failed.runtime.sendQQ({ chat: `private:${OWNER_QQ}`, text: '工字钢', callId: 'failed-clean' })
    assert.equal(notSent.status, 'failed')
    assertCleanReceipt(notSent, ['chat', 'error', 'parts', 'status'])
    assert.deepEqual(failed.memorySearchCalls, [])
  })
})

test('the qq_chat send tool itself no longer performs recall or returns a deferred receipt', async () => {
  await withTempDir(async dir => {
    const { runtime, calls, memorySearchCalls } = await makeRuntime(dir, {
      config: { styleGateEnabled: false },
    })
    const [qqChat] = buildQqTools(runtime)
    const deferred = []
    assert.equal(typeof runtime.prepareSendRecall, 'undefined', 'recall mechanics live outside the runtime')
    const exec = {
      agent: { id: runtime.sessionId },
      callId: 'via-tool-clean',
      signal: new AbortController().signal,
      deferContext: context => deferred.push(context),
    }
    const sent = await qqChat.execute(
      { action: 'send', chat: `private:${OWNER_QQ}`, text: '工字钢是什么意思' },
      exec,
    )
    assert.equal(sent.status, 'confirmed')
    assertCleanReceipt(sent, ['chat', 'messageIds', 'parts', 'status', 'stickerCombo'])
    assert.equal(calls.length, 1)
    assert.equal(deferred.length, 0)
    assert.deepEqual(memorySearchCalls, [], 'the tool handler must not touch memory; stream middleware runs before it')
  })
})
