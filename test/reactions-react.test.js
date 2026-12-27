import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { QQHistoryStore } from '../src/history.js'
import { OWNER_QQ } from '../src/owner.js'
import { QQ_FACE_NAME_TO_ID, resolveReactionEmoji } from '../src/reactions.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { buildQqTools } from '../src/tools/qq.js'

const SELF = '2723978730'
const GROUP = 1095732993
const CHAT = `group:${GROUP}`
const TARGET = '1832874040'
const OTHER = '20001'

const ownerEnvelope = `<qq-message chat="private:${OWNER_QQ}" sender_id="${OWNER_QQ}" sender_name="主人" addressed="true">给这条点个表情</qq-message>`
const groupEnvelope = `<qq-message chat="${CHAT}" sender_id="${OTHER}" sender_name="群友" addressed="true">在吗</qq-message>`

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-react-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

function fakeDomain() {
  const tables = new Map()
  const table = name => {
    if (!tables.has(name)) {
      const map = new Map()
      tables.set(name, {
        get: key => map.get(key),
        put: async (key, value) => { map.set(key, value) },
        update: async (key, change) => {
          const next = change(map.get(key))
          map.set(key, next)
          return next
        },
      })
    }
    return tables.get(name)
  }
  return { table }
}

function makeRuntime(dir, { call, currentInboundText = ownerEnvelope }) {
  const runtime = new QQSupervisorRuntime(
    { logger: { info() {}, warn() {}, error() {} } },
    {
      cwd: dir,
      historyFile: path.join(dir, 'history.sqlite'),
      mediaDownload: false,
      memeGalleryEnabled: false,
      autoMemeRecallEnabled: false,
      reactionSyncEnabled: false,
    },
  )
  runtime.started = true
  runtime.stopping = false
  runtime.sessionId = 'supervisor-react-test'
  runtime.domain = fakeDomain()
  runtime.currentInboundText = currentInboundText
  runtime.client = {
    selfId: SELF,
    selfName: '铃',
    ready: true,
    stop: async () => {},
    call,
  }
  runtime.schedulePump = () => {}
  runtime.historyStore = new QQHistoryStore(runtime.config.historyFile).open()
  return runtime
}

function archiveTarget(runtime, chatKey = CHAT, messageId = TARGET) {
  runtime.historyStore.insert({
    chatKey,
    messageId,
    senderId: OWNER_QQ,
    senderName: '主人',
    timeMs: Date.now() - 5_000,
    text: '主人的一条消息',
    addressed: true,
    isSelf: false,
  })
}

function toolOf(runtime) {
  const tool = buildQqTools(runtime).find(candidate => candidate.name === 'qq_chat')
  assert.ok(tool)
  return tool
}

function exec(runtime) {
  return { agent: { id: runtime.sessionId }, callId: `react-${Math.random()}`, signal: new AbortController().signal }
}

test('resolveReactionEmoji maps names, numeric ids and Unicode emoji, preferring classic faces', () => {
  assert.deepEqual(resolveReactionEmoji('爱心'), { emojiId: '66', emojiType: '1', emoji: '爱心' })
  assert.deepEqual(resolveReactionEmoji('赞'), { emojiId: '76', emojiType: '1', emoji: '赞' })
  assert.deepEqual(resolveReactionEmoji('/爱心'), { emojiId: '66', emojiType: '1', emoji: '爱心' })
  assert.equal(QQ_FACE_NAME_TO_ID['微笑'], '14', 'duplicate name prefers the classic face id')
  assert.deepEqual(resolveReactionEmoji('微笑'), { emojiId: '14', emojiType: '1', emoji: '微笑' })
  assert.deepEqual(resolveReactionEmoji('66'), { emojiId: '66', emojiType: '1', emoji: '爱心' })
  assert.deepEqual(resolveReactionEmoji('128514'), { emojiId: '128514', emojiType: '2', emoji: '😂' })
  assert.deepEqual(resolveReactionEmoji('😂'), { emojiId: '128514', emojiType: '2', emoji: '😂' })
  assert.deepEqual(resolveReactionEmoji('👍'), { emojiId: '128077', emojiType: '2', emoji: '👍' })
  assert.throws(() => resolveReactionEmoji('加油'), /unknown emoji/)
  assert.throws(() => resolveReactionEmoji(''), /emoji is required/)
  assert.throws(() => resolveReactionEmoji(undefined), /emoji is required/)
})

test('qq_chat exposes react with emoji/set in its schema', () => {
  const runtime = { config: {}, sessionId: 'react-schema-test' }
  const tool = buildQqTools(runtime).find(candidate => candidate.name === 'qq_chat')
  assert.ok(tool.parameters.properties.action.enum.includes('react'))
  assert.ok(tool.parameters.properties.emoji !== undefined)
  assert.equal(tool.parameters.properties.set.type, 'boolean')
  assert.match(tool.description, /- react:/)
})

test('react adds a reaction by name and returns a confirmed receipt with emoji fields', async () => {
  await withTempDir(async dir => {
    const calls = []
    const runtime = makeRuntime(dir, {
      call: async (action, params) => {
        calls.push({ action, params })
        if (action === 'set_msg_emoji_like') return {}
        throw new Error(`unexpected OneBot action ${action}`)
      },
    })
    try {
      archiveTarget(runtime)
      const result = await toolOf(runtime).execute(
        { action: 'react', chat: CHAT, message_id: TARGET, emoji: '赞' },
        exec(runtime),
      )
      assert.equal(result.status, 'confirmed')
      assert.equal(result.chat, CHAT)
      assert.equal(result.message_id, TARGET)
      assert.equal(result.emoji, '赞')
      assert.equal(result.emoji_id, '76')
      assert.equal(result.emoji_type, '1')
      assert.equal(result.set, true)
      assert.equal(calls.length, 1, 'archive proves belonging, so no get_msg is needed')
      assert.deepEqual(calls[0], {
        action: 'set_msg_emoji_like',
        params: { message_id: TARGET, emoji_id: '76', set: true },
      })
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('react with set:false removes the reaction and accepts a numeric emoji_id', async () => {
  await withTempDir(async dir => {
    const calls = []
    const runtime = makeRuntime(dir, {
      call: async (action, params) => {
        calls.push({ action, params })
        if (action === 'set_msg_emoji_like') return {}
        throw new Error(`unexpected OneBot action ${action}`)
      },
    })
    try {
      archiveTarget(runtime)
      const result = await toolOf(runtime).execute(
        { action: 'react', chat: CHAT, message_id: TARGET, emoji: '66', set: false },
        exec(runtime),
      )
      assert.equal(result.status, 'confirmed')
      assert.equal(result.set, false)
      assert.equal(result.emoji_id, '66')
      assert.equal(result.emoji, '爱心')
      assert.deepEqual(calls[0].params, { message_id: TARGET, emoji_id: '66', set: false })
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('react is scoped like qq_chat search: a non-owner may react in their current group but not another chat', async () => {
  await withTempDir(async dir => {
    const runtime = makeRuntime(dir, {
      currentInboundText: groupEnvelope,
      call: async action => {
        if (action === 'set_msg_emoji_like') return {}
        throw new Error(`unexpected OneBot action ${action}`)
      },
    })
    try {
      archiveTarget(runtime)
      const ok = await toolOf(runtime).execute(
        { action: 'react', chat: CHAT, message_id: TARGET, emoji: '爱心' },
        exec(runtime),
      )
      assert.equal(ok.status, 'confirmed')
      await assert.rejects(
        toolOf(runtime).execute({ action: 'react', chat: 'group:999', message_id: TARGET, emoji: '爱心' }, exec(runtime)),
        /permission denied/,
      )
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('react refuses a message that is not verified to belong to the chat', async () => {
  await withTempDir(async dir => {
    const calls = []
    const runtime = makeRuntime(dir, {
      call: async (action, params) => {
        calls.push({ action, params })
        if (action === 'get_msg') return { group_id: 777, message_type: 'group', sender: { user_id: Number(OWNER_QQ) } }
        if (action === 'set_msg_emoji_like') return {}
        throw new Error(`unexpected OneBot action ${action}`)
      },
    })
    try {
      // message 5550000 is not archived; get_msg says it lives in group 777, not CHAT.
      await assert.rejects(
        toolOf(runtime).execute({ action: 'react', chat: CHAT, message_id: '5550000', emoji: '赞' }, exec(runtime)),
        /was not verified to belong/,
      )
      assert.equal(calls.some(call => call.action === 'set_msg_emoji_like'), false, 'no reaction is sent for a foreign message')
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('react reports uncertain on a OneBot timeout instead of claiming success', async () => {
  await withTempDir(async dir => {
    const runtime = makeRuntime(dir, {
      call: async action => {
        if (action === 'set_msg_emoji_like') {
          const error = new Error('timed out')
          error.code = 'ONEBOT_TIMEOUT'
          throw error
        }
        throw new Error(`unexpected OneBot action ${action}`)
      },
    })
    try {
      archiveTarget(runtime)
      const result = await toolOf(runtime).execute(
        { action: 'react', chat: CHAT, message_id: TARGET, emoji: '赞' },
        exec(runtime),
      )
      assert.equal(result.status, 'uncertain')
      assert.equal(result.emoji_id, '76')
      assert.match(result.error, /timed out/)
    } finally {
      runtime.historyStore?.close()
    }
  })
})