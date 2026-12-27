import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { resolveConfig } from '../src/config.js'
import {
  QQHistoryStore,
  authorizeHistoryChat,
  normalizeHistorySearch,
  normalizeHistorySender,
  parseHistoryTime,
  resolveHistoryScope,
} from '../src/history.js'
import { OWNER_QQ } from '../src/owner.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { buildTools } from '../src/tools/index.js'

const OWNER = OWNER_QQ
const OWNER_ENVELOPE = `<qq-message chat="private:${OWNER}" sender_id="${OWNER}" addressed="true">查旧消息</qq-message>`
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-history-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

function record(overrides = {}) {
  return {
    chatKey: 'group:900',
    chatName: '绘理聊天屋',
    senderId: '20001',
    senderName: '小明',
    messageId: 'm1',
    timeMs: 1_798_000_000_000,
    text: '普通消息',
    addressed: false,
    ...overrides,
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
  return { table: api, maps: tables }
}

function makeRuntime(dir, { historyFile, currentInboundText = OWNER_ENVELOPE } = {}) {
  const ctx = { logger: { info() {}, warn() {}, error() {} } }
  const runtime = new QQSupervisorRuntime(ctx, {
    cwd: dir,
    historyFile: historyFile ?? path.join(dir, 'history.sqlite'),
    mediaDownload: false,
    historyMaxMessages: 10,
  })
  runtime.started = true
  runtime.stopping = false
  runtime.sessionId = 'supervisor-test'
  runtime.client = { selfId: '10000' }
  runtime.currentInboundText = currentInboundText
  runtime.domain = fakeDomain()
  runtime.schedulePump = () => {}
  runtime.historyStore = new QQHistoryStore(runtime.config.historyFile).open()
  return runtime
}

test('SQLite history archive keeps messages, attachments and reply links across reopen', async () => {
  await withTempDir(async dir => {
    const file = path.join(dir, 'nested', 'history.sqlite')
    let store = new QQHistoryStore(file).open()
    try {
      assert.equal(store.insert(record({
        messageId: 'old',
        timeMs: 1_790_000_000_000,
        text: '上个月的消息 Hello',
      })), true)
      assert.equal(store.insert(record({
        messageId: 'm1',
        timeMs: 1_798_000_000_000,
        text: '老板，我昨天在群里说我被梦吓醒了',
        replyTo: 'old',
        replyExcerpt: '上个月的消息 Hello',
        attachments: [{
          id: 'att-1',
          kind: 'image',
          name: '梦.jpg',
          size: 123,
          path: 'C:/tmp/x.jpg',
          status: 'downloaded',
          url: 'https://signed.example/private.jpg',
          file: 'signed-file-id',
        }],
      })), true)
      assert.equal(store.insert(record({
        messageId: 'm2',
        timeMs: 1_799_000_000_000,
        senderId: '30002',
        senderName: '小红',
        text: '我梦到考试了',
      })), true)
      assert.equal(store.insert(record({ messageId: 'm1', text: 'changed but duplicate' })), false)
      assert.equal(store.findMessage('group:900', 'old').text, '上个月的消息 Hello')
      assert.equal(store.findMessage('group:900', 'missing'), undefined)

      const all = store.search({ chat: 'group:900', limit: 10 })
      assert.equal(all.total, 3)
      assert.deepEqual(all.messages.map(item => item.messageId), ['m2', 'm1', 'old'])
      assert.equal(all.messages[1].timeMs, 1_798_000_000_000)
      assert.equal(all.messages[1].replyTo, 'old')
      assert.equal(all.messages[1].replyExcerpt, '上个月的消息 Hello')
      assert.equal(all.messages[1].attachments[0].id, 'att-1')
      assert.equal('url' in all.messages[1].attachments[0], false)
      assert.equal('file' in all.messages[1].attachments[0], false)

      assert.deepEqual(store.search({ query: 'hello' }).messages.map(item => item.messageId), ['old'])
      assert.deepEqual(store.search({ query: '梦' }).messages.map(item => item.messageId), ['m2', 'm1'])
      assert.deepEqual(store.search({ sender: '30002' }).messages.map(item => item.messageId), ['m2'])
      assert.deepEqual(store.search({ after: 1_798_000_000_001, before: 1_799_000_000_001 }).messages.map(item => item.messageId), ['m2'])

      const page = store.search({ query: '梦', limit: 1, offset: 0 })
      assert.equal(page.total, 2)
      assert.equal(page.hasMore, true)
      assert.deepEqual(page.messages.map(item => item.messageId), ['m2'])
      const next = store.search({ query: '梦', limit: 1, offset: 1 })
      assert.equal(next.hasMore, false)
      assert.deepEqual(next.messages.map(item => item.messageId), ['m1'])
    } finally {
      store.close()
    }

    store = new QQHistoryStore(file)
    try {
      assert.equal(store.search({ query: '被梦吓醒' }).total, 1)
      assert.equal(store.search({ chat: 'group:900' }).total, 3)
    } finally {
      store.close()
    }
  })
})

test('history time and argument validation accepts ISO, local dates and epoch milliseconds', () => {
  assert.equal(parseHistoryTime(1_700_000_000_000), 1_700_000_000_000)
  assert.equal(parseHistoryTime('1700000000000'), 1_700_000_000_000)
  assert.equal(parseHistoryTime('2026-12-23'), new Date(2026, 11, 23).getTime())
  assert.equal(parseHistoryTime('2026-12-23T00:00:00+08:00'), Date.parse('2026-12-23T00:00:00+08:00'))
  assert.throws(() => parseHistoryTime('2026-02-30'), /valid|invalid/i)
  assert.equal(normalizeHistorySender('@20001'), '20001')
  assert.equal(normalizeHistorySender(20001), '20001')
  assert.throws(() => normalizeHistorySender('not-a-qq'), /QQ number/)
  const search = normalizeHistorySearch({
    chat: 'group:900',
    query: '  梦  ',
    sender: 20001,
    after: '2026-12-23',
    before: '2026-12-24',
    limit: 5,
    offset: 2,
  })
  assert.equal(search.query, '梦')
  assert.equal(search.sender, '20001')
  assert.equal(search.limit, 5)
  assert.equal(search.offset, 2)
  assert.throws(() => normalizeHistorySearch({ after: 10, before: 10 }), /after must be earlier/)
  assert.throws(() => normalizeHistorySearch({ limit: 101 }), /limit/)
})

test('history search permissions follow the current QQ sender envelope', () => {
  assert.deepEqual(resolveHistoryScope(OWNER_ENVELOPE), {
    owner: true,
    senderId: OWNER,
    allowedChats: null,
  })
  const privateEnvelope = '<qq-message chat="private:20001" sender_id="20001" addressed="true">找自己</qq-message>'
  const privateScope = resolveHistoryScope(privateEnvelope)
  assert.equal(privateScope.owner, false)
  assert.deepEqual(privateScope.allowedChats, ['private:20001'])
  assert.doesNotThrow(() => authorizeHistoryChat(privateScope, 'private:20001'))
  assert.throws(() => authorizeHistoryChat(privateScope, undefined), error => error.code === 'HISTORY_FORBIDDEN')
  assert.throws(() => authorizeHistoryChat(privateScope, 'private:30002'), error => error.code === 'HISTORY_FORBIDDEN')

  const groupEnvelope = '<qq-message chat="group:900" sender_id="20001" addressed="true">翻群记录</qq-message>'
  const groupScope = resolveHistoryScope(groupEnvelope)
  assert.equal(groupScope.owner, false)
  assert.ok(groupScope.allowedChats.includes('group:900'))
  assert.ok(groupScope.allowedChats.includes('private:20001'))
  assert.doesNotThrow(() => authorizeHistoryChat(groupScope, 'group:900'))
  assert.throws(() => authorizeHistoryChat(groupScope, 'group:901'), error => error.code === 'HISTORY_FORBIDDEN')

  const mixedDigest = [
    `<qq-digest count="2"><qq-message chat="group:900" sender_id="${OWNER}">甲</qq-message>`,
    '<qq-message chat="group:900" sender_id="20001">乙</qq-message></qq-digest>',
  ].join('')
  assert.throws(() => resolveHistoryScope(mixedDigest), error => error.code === 'HISTORY_FORBIDDEN')
  assert.throws(() => resolveHistoryScope('<dsh-approval>非 QQ 通知</dsh-approval>'), error => error.code === 'HISTORY_FORBIDDEN')
})

test('runtime archives every accepted inbound event, resolves old replies and exposes search via qq_chat', async () => {
  await withTempDir(async dir => {
    const runtime = makeRuntime(dir)
    try {
      runtime.domain.table('meta').put('state', { seen: [] })
      runtime.domain.table('buffer').put('pending', { items: [] })
      runtime.domain.table('inbox').put('inbox', { items: [] })
      const oldText = '昨天我在群里说被梦吓醒了'
      await runtime.handleOneBotEvent({
        post_type: 'message',
        message_type: 'group',
        group_id: 900,
        group_name: '绘理聊天屋',
        user_id: 20001,
        message_id: 'old-1',
        time: 1_798_000_000,
        message: [
          { type: 'text', data: { text: oldText } },
          { type: 'image', data: { file: 'dream.jpg', file_id: 'raw-id', url: 'https://example.test/dream.jpg', file_size: 123 } },
        ],
        sender: { user_id: 20001, nickname: '小明' },
      })
      assert.equal((await runtime.domain.table('history').get('group:900')).items.length, 1)
      assert.equal((await runtime.domain.table('buffer').get('pending')).items.length, 1)

      // Simulate the old message having fallen out of the bounded ledger.
      await runtime.domain.table('history').put('group:900', { items: [], updatedAt: Date.now() })
      await runtime.handleOneBotEvent({
        post_type: 'message',
        message_type: 'group',
        group_id: 900,
        user_id: 30002,
        message_id: 'reply-1',
        time: 1_798_000_001,
        message: [
          { type: 'reply', data: { id: 'old-1' } },
          { type: 'text', data: { text: '是什么梦' } },
        ],
        sender: { user_id: 30002, nickname: '小红' },
      })
      await runtime.handleOneBotEvent({
        post_type: 'message',
        message_type: 'private',
        user_id: OWNER,
        message_id: 'pm-1',
        time: 1_798_000_002,
        message: '主人私聊也归档',
        sender: { user_id: OWNER, nickname: '主人' },
      })
      assert.equal(runtime.domain.table('inbox').get('inbox').items.length, 1, 'private event reaches inbox')

      const result = runtime.searchHistory({ query: '被梦吓醒' })
      assert.equal(result.source, 'archive')
      assert.equal(result.total, 1)
      assert.equal(result.messages[0].messageId, 'old-1')
      assert.equal(result.messages[0].text, `${oldText} [图片]`)
      assert.equal(result.messages[0].attachments[0].id.startsWith('att-'), true)
      assert.equal(result.messages[0].attachments[0].status, 'pending')
      assert.equal('url' in result.messages[0].attachments[0], false)

      const reply = runtime.searchHistory({ query: '什么梦' })
      assert.equal(reply.total, 1)
      assert.equal(reply.messages[0].replyTo, 'old-1')
      assert.equal(reply.messages[0].replyExcerpt, `${oldText} [图片]`)
      assert.equal(reply.messages[0].chatName, '绘理聊天屋')
      assert.ok(reply.messages[0].timeIso.endsWith('+08:00'))

      // Re-delivery is ignored by the seen set and cannot duplicate the row.
      await runtime.handleOneBotEvent({
        post_type: 'message',
        message_type: 'group',
        group_id: 900,
        group_name: '绘理聊天屋',
        user_id: 20001,
        message_id: 'old-1',
        time: 1_798_000_000,
        message: oldText,
        sender: { user_id: 20001, nickname: '小明' },
      })
      assert.equal(runtime.searchHistory({ query: '被梦吓醒' }).total, 1)

      runtime.currentInboundText = '<qq-message chat="group:900" sender_id="20001" addressed="true">找旧消息</qq-message>'
      const groupResult = runtime.searchHistory({ chat: 'group:900', query: '梦' })
      assert.equal(groupResult.total, 2)
      assert.throws(() => runtime.searchHistory({ chat: 'private:30002' }), error => error.code === 'HISTORY_FORBIDDEN')
      assert.throws(() => runtime.searchHistory({}), error => error.code === 'HISTORY_FORBIDDEN')

      runtime.currentInboundText = OWNER_ENVELOPE
      const tool = buildTools(runtime).find(candidate => candidate.name === 'qq_chat')
      const value = await tool.execute(
        { action: 'search', chat: `private:${OWNER}`, limit: 5 },
        { agent: { id: 'supervisor-test' }, signal: new AbortController().signal, callId: 'call-1' },
      )
      assert.equal(value.source, 'archive')
      assert.ok(value.messages.some(item => item.messageId === 'pm-1'))
      assert.equal(value.limit, 5)
      assert.equal(typeof value.hasMore, 'boolean')
      await assert.rejects(
        tool.execute({ action: 'search', chat: 'group:900', sender: 'bad' }, { agent: { id: 'supervisor-test' } }),
        /QQ number/,
      )
      await assert.rejects(
        tool.execute({ action: 'search', limit: 101 }, { agent: { id: 'supervisor-test' } }),
        /limit/,
      )
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('history archive path is stable under DSH_HOME and configurable', () => {
  const previous = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = path.join(os.tmpdir(), 'dsh-home-history-test')
    const defaulted = resolveConfig({})
    assert.equal(defaulted.historyFile, path.join(process.env.DSH_HOME, 'qq-supervisor', 'history.sqlite'))
    const relative = resolveConfig({ historyFile: 'custom/chat.sqlite' })
    assert.equal(relative.historyFile, path.resolve(process.env.DSH_HOME, 'custom/chat.sqlite'))
    const absolute = resolveConfig({ historyFile: path.join(os.tmpdir(), 'abs-history.sqlite') })
    assert.equal(absolute.historyFile, path.join(os.tmpdir(), 'abs-history.sqlite'))
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('optional startup backfill archives recent OneBot history including self but excluding denied users', async () => {
  await withTempDir(async dir => {
    const runtime = makeRuntime(dir)
    try {
      runtime.config = resolveConfig({
        cwd: dir,
        historyFile: runtime.config.historyFile,
        historyBackfill: true,
        denyUsers: ['30003'],
      })
      const calls = []
      const message = (id, seq, seconds, userId, nickname, text) => ({
        message_id: id,
        message_seq: seq,
        time: seconds,
        sender: { user_id: userId, nickname },
        message: text,
      })
      runtime.client = {
        ready: true,
        selfId: '10000',
        async call(action, params) {
          calls.push([action, params])
          if (params.group_id === 900) {
            if (params.message_seq === '10') {
              return {
                messages: [
                  message(100, 5, 1_798_000_010, 30003, '被拒绝', '不该归档'),
                  message(99, 4, 1_798_000_009, 20001, '小明', '更早一句'),
                ],
              }
            }
            return {
              messages: [
                message(103, 30, 1_798_000_030, 30002, '小红', '第三句'),
                message(102, 20, 1_798_000_020, 10000, '我', '我自己发的'),
                message(101, 10, 1_798_000_010, 20001, '小明', '第一句'),
              ],
            }
          }
          throw new Error('server history unavailable')
        },
      }
      await runtime.domain.table('chats').put('group:900', {
        key: 'group:900', kind: 'group', id: '900', name: '绘理聊天屋', updatedAt: 2,
      })
      await runtime.domain.table('chats').put('group:901', {
        key: 'group:901', kind: 'group', id: '901', name: '没有缓存的群', updatedAt: 1,
      })

      await runtime.backfillRecentHistory()
      assert.deepEqual(calls.map(([action, params]) => [action, params.group_id, params.message_seq]), [
        ['get_group_msg_history', 900, undefined],
        ['get_group_msg_history', 900, '10'],
        ['get_group_msg_history', 901, undefined],
      ])
      const archived = runtime.searchHistory({ chat: 'group:900' })
      assert.equal(archived.total, 4)
      assert.deepEqual(archived.messages.map(item => item.messageId), ['103', '102', '101', '99'])
      const own = archived.messages.find(item => item.messageId === '102')
      assert.equal(own.senderId, '10000')
      assert.equal(own.isSelf, true)
      assert.equal(archived.messages.find(item => item.messageId === '103').isSelf, false)
      assert.equal(archived.messages.some(item => item.senderId === '30003'), false)

      runtime.config = resolveConfig({
        cwd: dir,
        historyFile: runtime.config.historyFile,
        historyBackfill: false,
      })
      const before = calls.length
      await runtime.backfillRecentHistory()
      assert.equal(calls.length, before, 'disabled backfill makes no OneBot calls')
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('startup import preserves the existing bounded ledger without duplicating it', async () => {
  await withTempDir(async dir => {
    const runtime = makeRuntime(dir)
    try {
      await runtime.domain.table('history').put('group:900', {
        items: [record({ messageId: 'ledger-1', text: '升级前本地台账里的消息' })],
        updatedAt: Date.now(),
      })
      runtime.importLedgerIntoHistory()
      assert.equal(runtime.searchHistory({ query: '升级前' }).total, 1)
      runtime.importLedgerIntoHistory()
      assert.equal(runtime.searchHistory({ query: '升级前' }).total, 1)
      assert.equal(runtime.getHistory('group:900', 20)[0].timeIso.endsWith('+08:00'), true)
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('successful outgoing text and stickers enter the archive as self without receipt duplicates', async () => {
  await withTempDir(async dir => {
    const runtime = makeRuntime(dir)
    try {
      await runtime.domain.table('chats').put('group:900', {
        key: 'group:900', kind: 'group', id: '900', name: '绘理聊天屋', updatedAt: 1,
      })
      const calls = []
      runtime.client = {
        ready: true,
        selfId: '10000',
        selfName: '铃',
        async call(action, params) {
          const lastText = params.message?.find(segment => segment.type === 'text')?.data?.text
          if (lastText === '发送失败') throw new Error('simulated send failure')
          calls.push({ action, params })
          return { message_id: `out-${calls.length}` }
        },
      }

      const sent = await runtime.sendQQ({ chat: 'group:900', text: '成功发出的第一句', callId: 'send-text-1' })
      assert.equal(sent.status, 'confirmed')
      const own = runtime.searchHistory({ query: '成功发出的第一句' })
      assert.equal(own.total, 1)
      assert.equal(own.messages[0].messageId, 'out-1')
      assert.equal(own.messages[0].senderId, '10000')
      assert.equal(own.messages[0].senderName, '铃')
      assert.equal(own.messages[0].isSelf, true)
      assert.equal(own.messages[0].chatName, '绘理聊天屋')
      assert.equal(own.messages[0].addressed, false)
      assert.ok(typeof own.messages[0].time === 'number' && own.messages[0].time > 0)
      assert.ok(own.messages[0].timeIso.endsWith('+08:00'))

      const replay = await runtime.sendQQ({ chat: 'group:900', text: '成功发出的第一句', callId: 'send-text-1' })
      assert.equal(replay.cached, true)
      assert.equal(calls.length, 1, 'cached receipt does not resend')
      assert.equal(runtime.searchHistory({ query: '成功发出的第一句' }).total, 1, 'cached receipt does not duplicate the archive row')

      runtime.config.maxMessageChars = 100
      const splitText = '甲'.repeat(250)
      const split = await runtime.sendQQ({ chat: 'group:900', text: splitText, allowLong: true, callId: 'send-split-1' })
      assert.equal(split.status, 'confirmed')
      const parts = runtime.searchHistory({ query: '甲' })
      assert.equal(parts.total, 3)
      assert.deepEqual(parts.messages.map(item => item.text.length), [50, 100, 100])
      assert.ok(parts.messages.every(item => item.isSelf === true))

      const failed = await runtime.sendQQ({ chat: 'group:900', text: '发送失败', callId: 'send-fail-1' })
      assert.equal(failed.status, 'failed')
      assert.equal(runtime.searchHistory({ query: '发送失败' }).total, 0)

      await fs.mkdir(path.join(dir, '.qq-stickers'), { recursive: true })
      await fs.writeFile(path.join(dir, '.qq-stickers', 'cat.png'), PNG)
      const sticker = await runtime.sendQQ({ chat: 'private:20001', text: '', sticker: 'cat', callId: 'send-sticker-1' })
      assert.equal(sticker.status, 'confirmed')
      const stickerResult = runtime.searchHistory({ chat: 'private:20001', query: '表情包' })
      assert.equal(stickerResult.total, 1)
      assert.equal(stickerResult.messages[0].isSelf, true)
      assert.equal(stickerResult.messages[0].text, '[表情包: cat]')
      assert.equal(stickerResult.messages[0].attachments.length, 1)
      assert.equal(stickerResult.messages[0].attachments[0].kind, 'image')
      assert.equal(stickerResult.messages[0].attachments[0].name, 'cat.png')
      assert.equal(stickerResult.messages[0].attachments[0].status, 'downloaded')
      assert.equal('url' in stickerResult.messages[0].attachments[0], false)

      const caption = await runtime.sendQQ({ chat: 'private:20001', text: '哈哈', sticker: 'cat', callId: 'send-caption-1' })
      assert.equal(caption.status, 'confirmed')
      const captionResult = runtime.searchHistory({ chat: 'private:20001', query: '哈哈' })
      assert.equal(captionResult.total, 1)
      assert.equal(captionResult.messages[0].text, '哈哈 [表情包: cat]')
      assert.equal(captionResult.messages[0].attachments[0].name, 'cat.png')

      runtime.historyStore.insert(record({ chatKey: 'group:900', messageId: 'older-archived', text: '归档里的旧消息' }))
      const reply = await runtime.sendQQ({
        chat: 'group:900', text: '引用旧消息', replyTo: 'older-archived', callId: 'send-reply-1',
      })
      assert.equal(reply.status, 'confirmed')
      const replyResult = runtime.searchHistory({ query: '引用旧消息' })
      assert.equal(replyResult.messages[0].isSelf, true)
      assert.equal(replyResult.messages[0].replyTo, 'older-archived')
      assert.equal(replyResult.messages[0].replyExcerpt, '归档里的旧消息')

      // A later server-history backfill of the same own message cannot duplicate it.
      runtime.historyStore.insert({
        chatKey: 'group:900', messageId: 'out-1', senderId: '10000', senderName: '铃',
        timeMs: own.messages[0].time, text: '成功发出的第一句', addressed: false, isSelf: true,
      })
      assert.equal(runtime.searchHistory({ query: '成功发出的第一句' }).total, 1)
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('existing history databases gain the is_self column without losing old rows', async () => {
  await withTempDir(async dir => {
    const file = path.join(dir, 'old-history.sqlite')
    const old = new DatabaseSync(file)
    old.exec(`
      CREATE TABLE messages (
        chat_key TEXT NOT NULL,
        message_id TEXT NOT NULL,
        chat_name TEXT,
        sender_id TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        time_ms INTEGER NOT NULL,
        text TEXT NOT NULL,
        addressed INTEGER NOT NULL DEFAULT 0,
        reply_to TEXT,
        reply_excerpt TEXT,
        attachments_json TEXT,
        recorded_at INTEGER NOT NULL,
        PRIMARY KEY (chat_key, message_id)
      );
      INSERT INTO messages
        (chat_key, message_id, sender_id, sender_name, time_ms, text, addressed, recorded_at)
      VALUES ('group:900', 'legacy-1', '20001', '小明', 1798000000000, '迁移前的入站消息', 0, 1798000000000);
    `)
    old.close()
    const store = new QQHistoryStore(file).open()
    try {
      const legacy = store.findMessage('group:900', 'legacy-1')
      assert.equal(legacy.text, '迁移前的入站消息')
      assert.equal(legacy.isSelf, false)
      assert.equal(store.insert(record({
        messageId: 'out-new', senderId: '10000', senderName: '铃', text: '新的出站消息', isSelf: true,
      })), true)
      assert.equal(store.findMessage('group:900', 'out-new').isSelf, true)
    } finally {
      store.close()
    }
  })
})
