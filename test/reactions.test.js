import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { QQHistoryStore } from '../src/history.js'
import { OWNER_QQ } from '../src/owner.js'
import {
  mergeKnownReactionUsers,
  normalizeReactionSnapshot,
  normalizeReactionUsers,
  normalizeStoredReactions,
  reactionEmojiLabel,
} from '../src/reactions.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { BUFFER_KEY, INBOX_KEY, META_KEY } from '../src/state.js'

const SELF = '2723978730'
const GROUP = 1095732993
const CHAT = `group:${GROUP}`
const TARGET = '1533510735'
const CURRENT = '271395694'

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-reactions-'))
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

function makeRuntime(dir, { call, config = {} }) {
  const runtime = new QQSupervisorRuntime(
    { logger: { info() {}, warn() {}, error() {} } },
    {
      cwd: dir,
      historyFile: path.join(dir, 'history.sqlite'),
      historyMaxMessages: 20,
      mediaDownload: false,
      memeGalleryEnabled: false,
      autoMemeRecallEnabled: false,
      ...config,
    },
  )
  runtime.started = true
  runtime.stopping = false
  runtime.sessionId = 'supervisor-reaction-test'
  runtime.domain = fakeDomain()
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

async function seed(runtime) {
  await runtime.domain.table('meta').put(META_KEY, { seen: [] })
  await runtime.domain.table('buffer').put(BUFFER_KEY, { items: [] })
  await runtime.domain.table('inbox').put(INBOX_KEY, { items: [] })
}

function insertHistory(runtime, record) {
  runtime.historyStore.insert(record)
}

function seedRecentMessages(runtime, now) {
  insertHistory(runtime, {
    chatKey: CHAT,
    messageId: '1533510700',
    senderId: OWNER_QQ,
    senderName: '主人',
    timeMs: now - 9_000,
    text: '主人之前的话',
    addressed: true,
    isSelf: false,
  })
  insertHistory(runtime, {
    chatKey: CHAT,
    messageId: TARGET,
    senderId: SELF,
    senderName: '铃',
    timeMs: now - 5_000,
    text: '在呢，怎么啦',
    addressed: false,
    isSelf: true,
  })
}

function noticeEvent(overrides = {}) {
  return {
    post_type: 'notice',
    notice_type: 'group_msg_emoji_like',
    group_id: GROUP,
    user_id: Number(OWNER_QQ),
    message_id: Number(TARGET),
    likes: [{ emoji_id: '66', count: 1 }],
    is_add: true,
    time: Math.floor(Date.now() / 1000),
    ...overrides,
  }
}

function groupMessage({ messageId, text, timeMs, atSelf = true }) {
  return {
    post_type: 'message',
    message_type: 'group',
    group_id: GROUP,
    group_name: 'bot测试',
    user_id: Number(OWNER_QQ),
    message_id: Number(messageId),
    time: Math.floor(timeMs / 1000),
    sender: { user_id: Number(OWNER_QQ), nickname: '主人' },
    message: atSelf
      ? [{ type: 'at', data: { qq: SELF } }, { type: 'text', data: { text: ` ${text}` } }]
      : [{ type: 'text', data: { text } }],
  }
}

function inboxOf(runtime) {
  return runtime.domain.table('inbox').get(INBOX_KEY)?.items ?? []
}

test('reaction helpers normalize ids, labels, counts and known actors', () => {
  assert.equal(reactionEmojiLabel('66', '1'), '爱心')
  assert.equal(reactionEmojiLabel('128514', '2'), '😂')
  assert.equal(reactionEmojiLabel('999999', '1'), 'QQ表情 999999')
  const snapshot = normalizeReactionSnapshot([
    { emoji_id: '66', emoji_type: '1', likes_cnt: '2' },
    { emoji_id: '66', emoji_type: '1', likes_cnt: '2' },
    { emoji_id: 'not-a-face', likes_cnt: '0' },
  ])
  assert.equal(snapshot.length, 1)
  assert.deepEqual(snapshot[0], {
    emojiId: '66',
    emojiType: '1',
    emoji: '爱心',
    count: 2,
  })
  assert.deepEqual(normalizeReactionUsers([
    { user_id: '1678619227', nick_name: '' },
    { user_id: '1678619227', nick_name: '主人' },
  ]), [{ userId: '1678619227', name: '主人' }])
  const merged = mergeKnownReactionUsers(
    [{ emojiId: '66', emojiType: '1', count: 1, users: [{ userId: '1678619227', name: '主人' }] }],
    snapshot,
  )
  assert.deepEqual(merged[0].users, [{ userId: '1678619227', name: '主人' }])
  assert.equal(normalizeStoredReactions(snapshot).length, 1)
})

test('history keeps reaction snapshots and only changed undelivered rows are pending', async () => {
  await withTempDir(async dir => {
    const file = path.join(dir, 'history.sqlite')
    let store = new QQHistoryStore(file).open()
    try {
      store.insert({
        chatKey: CHAT,
        messageId: TARGET,
        senderId: SELF,
        senderName: '铃',
        timeMs: Date.now() - 5_000,
        text: '在呢，怎么啦',
        addressed: false,
        isSelf: true,
      })
      const reactions = [{
        emojiId: '66',
        emojiType: '1',
        emoji: '爱心',
        count: 1,
        users: [{ userId: OWNER_QQ, name: '主人' }],
      }]
      assert.equal(store.setMessageReactions(CHAT, TARGET, reactions), true)
      assert.equal(store.setMessageReactions(CHAT, TARGET, reactions), false)
      const found = store.findMessage(CHAT, TARGET)
      assert.equal(found.reactions[0].emoji, '爱心')
      assert.equal(found.reactions[0].users[0].name, '主人')
      assert.equal(store.search({ query: '在呢' }).messages[0].reactions[0].count, 1)
      assert.equal(store.pendingReactionMessages(CHAT).length, 1)
      assert.equal(store.markReactionsDelivered(CHAT, TARGET, found.reactions), true)
      assert.equal(store.pendingReactionMessages(CHAT).length, 0)
      assert.equal(store.setMessageReactions(CHAT, TARGET, []), true)
      assert.equal(store.findMessage(CHAT, TARGET).reactions, undefined)
      store.close()
      store = new QQHistoryStore(file).open()
      assert.equal(store.findMessage(CHAT, TARGET).text, '在呢，怎么啦')
    } finally {
      store.close()
    }
  })
})

test('a group reaction notice records its actor and the next envelope shows it once', async () => {
  await withTempDir(async dir => {
    const now = Date.now()
    const calls = []
    const runtime = makeRuntime(dir, {
      config: { reactionSyncEnabled: false },
      call: async (action, params) => {
        calls.push({ action, params })
        if (action === 'get_msg') {
          return {
            emoji_likes_list: [{ emoji_id: '66', emoji_type: '1', likes_cnt: '1' }],
          }
        }
        if (action === 'get_emoji_likes') {
          return { emoji_like_list: [{ user_id: OWNER_QQ, nick_name: '' }] }
        }
        throw new Error(`unexpected OneBot action ${action}`)
      },
    })
    try {
      await seed(runtime)
      seedRecentMessages(runtime, now)
      await runtime.handleOneBotEvent(noticeEvent())
      assert.equal(inboxOf(runtime).length, 0, 'a reaction notice does not wake by itself')
      assert.equal(calls.filter(call => call.action === 'get_msg').length, 1)
      assert.equal(calls.some(call => call.action === 'get_emoji_likes'), false, 'the notice actor is enough for a 1-count reaction')

      await runtime.handleOneBotEvent(groupMessage({ messageId: CURRENT, text: '能看到我回应的表情吗', timeMs: now }))
      const first = inboxOf(runtime)
      assert.equal(first.length, 1)
      const text = first[0].text
      assert.match(text, /<qq-reactions>/)
      assert.match(text, /target_message_id="1533510735"/)
      assert.match(text, /target_is_self="true"/)
      assert.match(text, /target_excerpt="在呢，怎么啦"/)
      assert.match(text, /emoji="爱心"/)
      assert.match(text, /emoji_id="66"/)
      assert.match(text, /emoji_type="1"/)
      assert.match(text, /count="1"/)
      assert.match(text, /known_users="1"/)
      assert.match(text, /<qq-reaction-user user_id="1678619227" name="主人"\/>/)

      await runtime.handleOneBotEvent(groupMessage({ messageId: '271395695', text: '下一句', timeMs: now + 1_000 }))
      const next = inboxOf(runtime)[1]
      assert.ok(next)
      assert.doesNotMatch(next.text, /<qq-reactions>/, 'the same reaction is not repeated')
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('wake-time get_msg polling catches reactions on recent own and inbound messages', async () => {
  await withTempDir(async dir => {
    const now = Date.now()
    const calls = []
    const runtime = makeRuntime(dir, {
      call: async (action, params) => {
        calls.push({ action, params })
        if (action === 'get_msg') {
          if (String(params.message_id) === TARGET) {
            return { emoji_likes_list: [{ emoji_id: '66', emoji_type: '1', likes_cnt: '1' }] }
          }
          if (String(params.message_id) === CURRENT) {
            return { emoji_likes_list: [{ emoji_id: '14', emoji_type: '1', likes_cnt: '1' }] }
          }
          return { emoji_likes_list: [] }
        }
        if (action === 'get_emoji_likes') {
          return { emoji_like_list: [{ user_id: OWNER_QQ, nick_name: '' }] }
        }
        throw new Error(`unexpected OneBot action ${action}`)
      },
    })
    try {
      await seed(runtime)
      seedRecentMessages(runtime, now)
      for (let index = 1; index <= 4; index += 1) {
        insertHistory(runtime, {
          chatKey: CHAT,
          messageId: `40000000${index}`,
          senderId: SELF,
          senderName: '铃',
          timeMs: now - 5_000 + index * 1_000,
          text: `后补的普通消息 ${index}`,
          addressed: false,
          isSelf: true,
        })
      }
      await runtime.handleOneBotEvent(groupMessage({ messageId: CURRENT, text: '能看到我回应的表情吗', timeMs: now }))
      const inbox = inboxOf(runtime)
      assert.equal(inbox.length, 1)
      const text = inbox[0].text
      assert.match(text, /target_message_id="1533510735"[^>]*emoji="爱心"[^>]*count="1"/)
      assert.match(text, /target_message_id="271395694"[^>]*emoji="微笑"[^>]*count="1"/)
      assert.match(text, /target_message_id="1533510735"[^>]*target_is_self="true"/)
      assert.match(text, /target_message_id="271395694"[^>]*target_is_self="false"/)
      assert.match(text, /<qq-reaction-user user_id="1678619227" name="主人"\/>/)
      assert.ok(calls.some(call => call.action === 'get_msg' && String(call.params.message_id) === TARGET),
        'the first wake backfills the reaction on the older target')
      assert.ok(calls.filter(call => call.action === 'get_msg').length <= 11, 'polling is bounded per wake')

      runtime.currentInboundText = text
      const search = runtime.searchHistory({ chat: CHAT, query: '在呢' })
      const target = search.messages.find(message => message.messageId === TARGET)
      assert.ok(target)
      assert.equal(target.reactions[0].emoji, '爱心')

      await runtime.handleOneBotEvent(groupMessage({ messageId: '271395695', text: '下一句', timeMs: now + 1_000 }))
      const next = inboxOf(runtime)[1]
      assert.ok(next)
      assert.doesNotMatch(next.text, /<qq-reactions>/, 'unchanged polled snapshots are not repeated')
    } finally {
      runtime.historyStore?.close()
    }
  })
})
