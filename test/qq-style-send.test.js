import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { OWNER_QQ } from '../src/owner.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { BUFFER_KEY, META_KEY } from '../src/state.js'
import { buildQqTools } from '../src/tools/qq.js'
import { QQ_STYLE_TOO_LONG, QQ_STYLE_TOO_MANY, QqStyleGateError } from '../src/qq-style-gate.js'

const SELF = '10000'
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
const OWNER_ENVELOPE = `<qq-message chat="private:${OWNER_QQ}" sender_id="${OWNER_QQ}" addressed="true">内部自检</qq-message>`

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-style-gate-'))
  try {
    return await fn(dir)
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
  return { table: api, maps: tables, close: async () => {} }
}

async function makeRuntime(dir, configOverrides = {}) {
  const calls = []
  const runtime = new QQSupervisorRuntime(
    { logger: { info() {}, warn() {}, error() {} } },
    {
      cwd: dir,
      historyFile: path.join(dir, 'history.sqlite'),
      mediaDownload: false,
      digestAfterSendIntervalMs: 0,
      fileSendMaxBytes: 1_024 * 1_024,
      styleGateEnabled: true,
      ...configOverrides,
    },
  )
  runtime.started = true
  runtime.stopping = false
  runtime.sessionId = 'supervisor-style-test'
  runtime.domain = fakeDomain()
  runtime.currentInboundText = OWNER_ENVELOPE
  runtime.schedulePump = () => {}
  runtime.client = {
    selfId: SELF,
    selfName: '铃',
    ready: true,
    async call(action, params) {
      calls.push({ action, params })
      return action.startsWith('upload_')
        ? { file_id: 'uploaded-file-1' }
        : { message_id: `out-${calls.length}` }
    },
  }
  await runtime.domain.table('meta').put(META_KEY, { seen: [] })
  await runtime.domain.table('buffer').put(BUFFER_KEY, { items: [] })
  await runtime.domain.table('chats').put('group:12345', {
    key: 'group:12345', kind: 'group', id: '12345', name: '测试群', updatedAt: 1,
  })
  await fs.mkdir(path.join(dir, '.qq-stickers'), { recursive: true })
  await fs.writeFile(path.join(dir, '.qq-stickers', 'cat.png'), PNG)
  return { runtime, calls }
}

const messageCalls = calls => calls.filter(call => call.action === 'send_group_msg' || call.action === 'send_private_msg')

function styleError(code) {
  return error => error instanceof QqStyleGateError
    && error.status === 'rejected'
    && error.code === code
    && error.message.includes(code)
}

test('with styleGateEnabled=true, a too-long text fails before OneBot/receipt; 40 chars, URL/path and explicit allow_long work', async () => {
  await withTempDir(async dir => {
    const { runtime, calls } = await makeRuntime(dir)
    const chat = 'private:20001'
    await assert.rejects(
      runtime.sendQQ({ chat, text: '啊'.repeat(41), callId: 'long-default' }),
      styleError(QQ_STYLE_TOO_LONG),
    )
    assert.equal(calls.length, 0, 'rejected length never calls OneBot')
    assert.equal(runtime.domain.table('receipts').get(`${runtime.sessionId}:long-default`), undefined)
    assert.equal(runtime.styleTextStreak.get(chat), undefined)

    const exact = await runtime.sendQQ({ chat: 'private:20002', text: '好'.repeat(40), callId: 'exact-40' })
    assert.equal(exact.status, 'confirmed')
    assert.equal(messageCalls(calls).length, 1)

    const url = `https://example.com/${'a'.repeat(80)}`
    const link = await runtime.sendQQ({
      chat: 'private:20003',
      text: `看 ${url} 这个`,
      callId: 'with-url',
    })
    assert.equal(link.status, 'confirmed')
    assert.equal(messageCalls(calls).length, 2)

    const pathText = '文件在 E:\\code\\Q-dsh\\src\\runtime.js 里面'
    const pathResult = await runtime.sendQQ({ chat: 'private:20004', text: pathText, callId: 'with-path' })
    assert.equal(pathResult.status, 'confirmed')
    assert.equal(messageCalls(calls).length, 3)

    const explicit = await runtime.sendQQ({
      chat: 'private:20005',
      text: '技'.repeat(41),
      allowLong: true,
      callId: 'explicit-long',
    })
    assert.equal(explicit.status, 'confirmed')
    assert.equal(messageCalls(calls).length, 4)
  })
})

test('with styleGateEnabled=true, the fourth text in one chat is rejected STYLE_TOO_MANY; stickers stay allowed and a new inbound message resets', async () => {
  await withTempDir(async dir => {
    const { runtime, calls } = await makeRuntime(dir)
    const chat = 'group:12345'
    for (let index = 1; index <= 3; index++) {
      const sent = await runtime.sendQQ({ chat, text: `短句${index}`, callId: `short-${index}` })
      assert.equal(sent.status, 'confirmed')
    }
    assert.equal(messageCalls(calls).length, 3)
    assert.equal(runtime.styleTextStreak.get(chat), 3)

    await assert.rejects(
      runtime.sendQQ({ chat, text: '第四条', callId: 'fourth' }),
      styleError(QQ_STYLE_TOO_MANY),
    )
    assert.equal(messageCalls(calls).length, 3, 'the fourth text was never sent')
    assert.equal(runtime.domain.table('receipts').get(`${runtime.sessionId}:fourth`), undefined)

    const sticker = await runtime.sendQQ({ chat, text: '', sticker: 'cat', callId: 'sticker' })
    assert.equal(sticker.status, 'confirmed')
    assert.equal(messageCalls(calls).length, 4)
    assert.equal(runtime.styleTextStreak.get(chat), 3, 'a pure sticker neither consumes nor resets text quota')
    await assert.rejects(
      runtime.sendQQ({ chat, text: '还是第四条', callId: 'fourth-again' }),
      styleError(QQ_STYLE_TOO_MANY),
    )
    await assert.rejects(
      runtime.sendQQ({ chat, text: '长答也不能绕过连发', allowLong: true, callId: 'fourth-long' }),
      styleError(QQ_STYLE_TOO_MANY),
    )
    assert.equal(messageCalls(calls).length, 4)

    // An ordinary inbound group message resets the chat's text streak.
    await runtime.handleOneBotEvent({
      post_type: 'message',
      message_type: 'group',
      self_id: Number(SELF),
      group_id: 12345,
      user_id: 20002,
      message_id: 779001,
      time: 1_798_000_000,
      sender: { user_id: 20002, nickname: '群友' },
      message: [{ type: 'text', data: { text: '在吗' } }],
    })
    assert.equal(runtime.styleTextStreak.get(chat), undefined)
    const next = await runtime.sendQQ({ chat, text: '我在', callId: 'after-inbound' })
    assert.equal(next.status, 'confirmed')
    assert.equal(messageCalls(calls).length, 5)
  })
})

test('with styleGateEnabled=true, allow_long works through qq_chat and a long text fails with the same code', async () => {
  await withTempDir(async dir => {
    const { runtime, calls } = await makeRuntime(dir)
    const [qqChat] = buildQqTools(runtime)
    assert.equal(qqChat.parameters.properties.allow_long.type, 'boolean')
    const exec = { agent: { id: runtime.sessionId }, callId: 'via-tool-long', signal: new AbortController().signal }
    await assert.rejects(
      qqChat.execute({ action: 'send', chat: 'private:20011', text: '嗯'.repeat(41) }, exec),
      styleError(QQ_STYLE_TOO_LONG),
    )
    assert.equal(messageCalls(calls).length, 0)
    const allowed = await qqChat.execute({
      action: 'send', chat: 'private:20011', text: '嗯'.repeat(41), allow_long: true,
    }, exec)
    assert.equal(allowed.status, 'confirmed')
    assert.equal(messageCalls(calls).length, 1)
  })
})

test('a send_file upload is not blocked by the text quota and does not reset or consume it', async () => {
  await withTempDir(async dir => {
    const { runtime, calls } = await makeRuntime(dir)
    const chat = `private:${OWNER_QQ}`
    for (let index = 1; index <= 3; index++) {
      await runtime.sendQQ({ chat, text: `说明${index}`, callId: `owner-short-${index}` })
    }
    await assert.rejects(
      runtime.sendQQ({ chat, text: '第四条', callId: 'owner-fourth' }),
      styleError(QQ_STYLE_TOO_MANY),
    )
    const file = path.join(dir, 'note.txt')
    await fs.writeFile(file, 'file body', 'utf8')
    const sent = await runtime.sendFile({ chat, file, callId: 'style-file-1' })
    assert.equal(sent.status, 'confirmed')
    assert.equal(calls.filter(call => call.action === 'upload_private_file').length, 1)
    assert.equal(messageCalls(calls).length, 3)
    assert.equal(runtime.styleTextStreak.get(chat), 3, 'send_file does not reset text quota')
    await assert.rejects(
      runtime.sendQQ({ chat, text: '还是等回复', callId: 'owner-fourth-again' }),
      styleError(QQ_STYLE_TOO_MANY),
    )
  })
})

test('a synchronous reservation blocks a concurrent fourth text and rollback frees the slot after a failed send', async () => {
  await withTempDir(async dir => {
    const { runtime, calls } = await makeRuntime(dir)
    const chat = 'private:20021'
    runtime.styleTextStreak.set(chat, 2)
    let release
    const gate = new Promise(resolve => { release = resolve })
    runtime.client.call = async (action, params) => {
      calls.push({ action, params })
      await gate
      return { message_id: 'delayed' }
    }
    const third = runtime.sendQQ({ chat, text: '第三条', callId: 'concurrent-third' })
    await assert.rejects(
      runtime.sendQQ({ chat, text: '并发第四条', callId: 'concurrent-fourth' }),
      styleError(QQ_STYLE_TOO_MANY),
    )
    release()
    assert.equal((await third).status, 'confirmed')
    assert.equal(messageCalls(calls).length, 1)

    const failing = await makeRuntime(dir)
    const failChat = 'private:20022'
    failing.runtime.styleTextStreak.set(failChat, 2)
    failing.runtime.client.call = async () => { throw new Error('simulated network failure') }
    const failed = await failing.runtime.sendQQ({ chat: failChat, text: '第三条失败', callId: 'fail-third' })
    assert.equal(failed.status, 'failed')
    assert.equal(failing.runtime.styleTextStreak.get(failChat), 2, 'definitely failed send releases its reservation')
  })
})

test('with styleGateEnabled=true, style limits update live from volatile holders without reload', async () => {
  await withTempDir(async dir => {
    let maxChars = 20
    let maxConsecutiveText = 1
    const { runtime, calls } = await makeRuntime(dir, {
      styleMaxChars: { get: () => maxChars },
      styleMaxConsecutiveText: { get: () => maxConsecutiveText },
    })
    const chat = 'private:20031'
    const twentyOne = '字'.repeat(21)
    await assert.rejects(
      runtime.sendQQ({ chat, text: twentyOne, callId: 'live-too-long' }),
      styleError(QQ_STYLE_TOO_LONG),
    )
    assert.equal(calls.length, 0)
    assert.equal(runtime.styleTextStreak.get(chat), undefined, 'rejection does not reserve a text slot')

    maxChars = 21
    const first = await runtime.sendQQ({ chat, text: twentyOne, callId: 'live-now-allowed' })
    assert.equal(first.status, 'confirmed')
    assert.equal(runtime.styleTextStreak.get(chat), 1)

    await assert.rejects(
      runtime.sendQQ({ chat, text: '再来', callId: 'live-new-streak' }),
      styleError(QQ_STYLE_TOO_MANY),
    )
    maxConsecutiveText = 2
    const second = await runtime.sendQQ({ chat, text: '再来', callId: 'live-streak-now-allowed' })
    assert.equal(second.status, 'confirmed')

    maxChars = 20
    maxConsecutiveText = 1
    const otherChat = 'private:20032'
    const longAllowed = await runtime.sendQQ({
      chat: otherChat,
      text: twentyOne,
      allowLong: true,
      callId: 'live-allow-long',
    })
    assert.equal(longAllowed.status, 'confirmed', 'allow_long waives the live length cap')
    await assert.rejects(
      runtime.sendQQ({
        chat: otherChat,
        text: twentyOne,
        allowLong: true,
        callId: 'live-allow-long-not-streak',
      }),
      styleError(QQ_STYLE_TOO_MANY),
      'allow_long never waives the live consecutive-text cap',
    )
    assert.equal(messageCalls(calls).length, 3)
  })
})

test('styleGateEnabled=false by default: long text and the fourth consecutive text send normally, and allow_long is a harmless legacy parameter', async () => {
  await withTempDir(async dir => {
    const { runtime, calls } = await makeRuntime(dir, { styleGateEnabled: false })
    const long = await runtime.sendQQ({
      chat: 'private:20041',
      text: '长'.repeat(500),
      callId: 'gate-off-long',
    })
    assert.equal(long.status, 'confirmed')
    assert.equal(calls.length, 1)
    assert.equal(runtime.styleTextStreak.get('private:20041'), undefined)

    const chat = 'private:20042'
    for (let index = 1; index <= 4; index += 1) {
      const sent = await runtime.sendQQ({ chat, text: `第${index}条`, callId: `gate-off-${index}` })
      assert.equal(sent.status, 'confirmed')
    }
    assert.equal(messageCalls(calls).length, 5)
    assert.equal(runtime.styleTextStreak.get(chat), undefined, 'disabled sends do not accumulate a quota')

    const [qqChat] = buildQqTools(runtime)
    assert.equal(qqChat.parameters.properties.allow_long.type, 'boolean')
    assert.match(qqChat.parameters.properties.allow_long.description, /Legacy compatibility only/)
    const toolResult = await qqChat.execute(
      { action: 'send', chat: 'private:20043', text: '长'.repeat(300), allow_long: false },
      { agent: { id: runtime.sessionId }, callId: 'gate-off-tool-long', signal: new AbortController().signal },
    )
    assert.equal(toolResult.status, 'confirmed')
    assert.equal(messageCalls(calls).length, 6)
  })
})

test('styleGateEnabled is live: disabling clears the count and re-enabling restores both legacy checks', async () => {
  await withTempDir(async dir => {
    let gateEnabled = false
    const { runtime, calls } = await makeRuntime(dir, {
      styleGateEnabled: { get: () => gateEnabled },
    })
    const chat = 'private:20051'
    const longText = '长'.repeat(41)
    assert.equal((await runtime.sendQQ({ chat, text: longText, callId: 'toggle-off-long' })).status, 'confirmed')
    assert.equal(runtime.styleTextStreak.get(chat), undefined)

    gateEnabled = true
    await assert.rejects(
      runtime.sendQQ({ chat, text: longText, callId: 'toggle-on-long' }),
      styleError(QQ_STYLE_TOO_LONG),
    )
    for (let index = 1; index <= 3; index += 1) {
      assert.equal((await runtime.sendQQ({ chat, text: `第${index}条`, callId: `toggle-on-${index}` })).status, 'confirmed')
    }
    await assert.rejects(
      runtime.sendQQ({ chat, text: '第四条', callId: 'toggle-on-fourth' }),
      styleError(QQ_STYLE_TOO_MANY),
    )
    assert.equal(runtime.styleTextStreak.get(chat), 3)

    gateEnabled = false
    const offAgain = await runtime.sendQQ({ chat, text: longText, callId: 'toggle-off-again' })
    assert.equal(offAgain.status, 'confirmed')
    assert.equal(runtime.styleTextStreak.get(chat), undefined, 'a disabled send clears stale quota before any later re-enable')
    assert.equal(messageCalls(calls).length, 5)
  })
})
