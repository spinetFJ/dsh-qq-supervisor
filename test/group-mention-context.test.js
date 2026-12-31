import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'

import {
  GROUP_MENTION_CONTEXT_LIMIT,
  GROUP_MENTION_CONTEXT_MAX_AGE_MS,
  buildGroupMentionBody,
  takeGroupMentionContext,
} from '../src/group-mention-context.js'
import { resolveConfig } from '../src/config.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { BUFFER_KEY, DEFAULT_META, INBOX_KEY, META_KEY } from '../src/state.js'

const GROUP = 'group:100'
const OTHER_GROUP = 'group:200'
const SELF = '10000'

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

function makeRuntime() {
  const runtime = new QQSupervisorRuntime(
    { logger: { info() {}, warn() {}, error() {} } },
    resolveConfig({
      cwd: process.cwd(),
      historyFile: path.join(os.tmpdir(), 'qq-mention-context-test', 'history.sqlite'),
      mediaDownload: false,
    }),
  )
  runtime.started = true
  runtime.stopping = false
  runtime.sessionId = 'supervisor-mention-test'
  runtime.domain = fakeDomain()
  runtime.client = {
    selfId: SELF,
    selfName: '铃',
    ready: true,
    stop: async () => {},
    call: async () => { throw new Error('OneBot should not be called by the mention-context test') },
  }
  runtime.schedulePump = () => {}
  return runtime
}

function groupMessage({
  groupId = 100,
  groupName = '测试群',
  userId,
  nickname,
  messageId,
  text,
  atSelf = false,
  timeMs = Date.now(),
}) {
  return {
    post_type: 'message',
    message_type: 'group',
    group_id: groupId,
    group_name: groupName,
    user_id: Number(userId),
    message_id: messageId,
    time: Math.floor(timeMs / 1000),
    sender: { user_id: Number(userId), nickname },
    message: atSelf
      ? [{ type: 'at', data: { qq: SELF } }, { type: 'text', data: { text: ` ${text}` } }]
      : [{ type: 'text', data: { text } }],
  }
}

async function seed(runtime) {
  await runtime.domain.table('meta').put(META_KEY, { ...DEFAULT_META, seen: [] })
  await runtime.domain.table('buffer').put(BUFFER_KEY, { items: [] })
  await runtime.domain.table('inbox').put(INBOX_KEY, { items: [] })
}

function inbox(runtime) {
  return runtime.domain.table('inbox').get(INBOX_KEY)?.items ?? []
}

function buffer(runtime) {
  return runtime.domain.table('buffer').get(BUFFER_KEY)?.items ?? []
}

test('group mention context takes only recent unaddressed same-group buffer items, newest-limited', () => {
  const now = 1_800_000_000_000
  const items = [
    { chatKey: GROUP, senderName: '太老', messageId: 'old', addressed: false, timeMs: now - GROUP_MENTION_CONTEXT_MAX_AGE_MS - 1, text: '太老' },
    ...Array.from({ length: GROUP_MENTION_CONTEXT_LIMIT + 2 }, (_, index) => ({
      chatKey: GROUP,
      senderName: `群友${index}`,
      messageId: `g${index}`,
      addressed: false,
      timeMs: now - 60_000 + index * 100,
      text: `群消息${index}`,
    })),
    { chatKey: GROUP, senderName: '有人', messageId: 'addressed', addressed: true, timeMs: now - 30_000, text: '已经单独唤醒过' },
    { chatKey: OTHER_GROUP, senderName: '别群', messageId: 'other', addressed: false, timeMs: now - 30_000, text: '别群消息' },
    { chatKey: GROUP, senderName: '当前', messageId: 'current', addressed: false, timeMs: now - 1_000, text: '当前@消息本身' },
  ]
  const before = structuredClone(items)
  const result = takeGroupMentionContext(items, {
    chatKey: GROUP,
    referenceMs: now,
    excludeMessageId: 'current',
  })
  assert.deepEqual(result.preceding.map(item => item.messageId), ['g2', 'g3', 'g4', 'g5', 'g6'])
  assert.deepEqual(result.preceding.map(item => item.text), ['群消息2', '群消息3', '群消息4', '群消息5', '群消息6'])
  assert.deepEqual(items, before, 'the input array is not mutated')
  assert.deepEqual(
    result.remaining.map(item => item.messageId),
    ['old', 'g0', 'g1', 'addressed', 'other', 'current'],
    'unselected, addressed, current, other-group and stale items stay put',
  )
})

test('group mention body follows the 有人@你 / name：text / @铃：text format and removes the raw self mention', () => {
  const body = buildGroupMentionBody(
    { senderId: '30003', senderName: '阿三', text: `@${SELF} 在吗，看看这个` },
    [
      { senderId: '20001', senderName: '小明', text: '第一句' },
      { senderId: '20002', senderName: '', text: '第二句' },
    ],
    { selfId: SELF, selfName: '铃' },
  )
  assert.equal(body, [
    '有人@你',
    '小明：第一句',
    '20002：第二句',
    '@铃：在吗，看看这个',
  ].join('\n'))

  const noPrior = buildGroupMentionBody(
    { senderId: '30003', senderName: '阿三', text: '@铃 只@一下' },
    [],
    { selfId: SELF, selfName: '铃' },
  )
  assert.equal(noPrior, '有人@你\n@铃：只@一下')
})

test('group poke body uses the poke wording, keeps the current [戳一戳] line verbatim, and keeps mention as the default', () => {
  const preceding = [
    { senderId: '20001', senderName: '小明', text: '第一句' },
    { senderId: '20002', senderName: '', text: '第二句' },
  ]
  const poke = buildGroupMentionBody(
    { senderId: '30003', senderName: '阿三', text: '[戳一戳] 对方戳了戳你' },
    preceding,
    { selfId: SELF, selfName: '铃', trigger: 'poke' },
  )
  assert.equal(poke, [
    '有人戳了戳你',
    '小明：第一句',
    '20002：第二句',
    '[戳一戳] 对方戳了戳你',
  ].join('\n'))
  assert.ok(!poke.includes('有人@你'))
  assert.ok(!poke.includes(`@${'铃'}：`), 'poke mode never adds an @ prefix')
  assert.ok(!poke.includes(`@${SELF}：`), 'poke mode never adds an @ prefix')

  const noPriorPoke = buildGroupMentionBody(
    { senderId: '30003', senderName: '阿三', text: '[戳一戳] 对方戳了戳你' },
    [],
    { selfId: SELF, selfName: '铃', trigger: 'poke' },
  )
  assert.equal(noPriorPoke, '有人戳了戳你\n[戳一戳] 对方戳了戳你')

  const customPoke = buildGroupMentionBody(
    { senderId: '30003', senderName: '阿三', text: '[戳一戳] 揉了揉铃的尾巴' },
    [],
    { selfId: SELF, selfName: '铃', trigger: 'poke' },
  )
  assert.equal(customPoke, '有人戳了戳你\n[戳一戳] 揉了揉铃的尾巴')

  // Poke mode keeps a leading @ in the current text verbatim: no stripping.
  const atTextPoke = buildGroupMentionBody(
    { senderId: '30003', senderName: '阿三', text: `@铃 在吗` },
    [],
    { selfId: SELF, selfName: '铃', trigger: 'poke' },
  )
  assert.equal(atTextPoke, '有人戳了戳你\n@铃 在吗')

  const defaultTrigger = buildGroupMentionBody(
    { senderId: '30003', senderName: '阿三', text: `@${SELF} 在吗，看看这个` },
    preceding,
    { selfId: SELF, selfName: '铃' },
  )
  assert.equal(defaultTrigger, [
    '有人@你',
    '小明：第一句',
    '20002：第二句',
    '@铃：在吗，看看这个',
  ].join('\n'))
  assert.equal(
    buildGroupMentionBody(
      { senderId: '30003', senderName: '阿三', text: `@${SELF} 在吗，看看这个` },
      preceding,
      { selfId: SELF, selfName: '铃', trigger: 'mention' },
    ),
    defaultTrigger,
    'explicit trigger:mention is identical to the default',
  )
})

test('a group @ wakes with recent same-group context, removes it from buffer, and never repeats already-woken messages', async () => {
  const runtime = makeRuntime()
  await seed(runtime)
  const now = Date.now()

  await runtime.handleOneBotEvent(groupMessage({ userId: 20001, nickname: '小明', messageId: 'before-1', text: '第一句', timeMs: now - 40_000 }))
  await runtime.handleOneBotEvent(groupMessage({ userId: 20002, nickname: '小红', messageId: 'before-2', text: '第二句', timeMs: now - 30_000 }))
  await runtime.handleOneBotEvent(groupMessage({ groupId: 200, groupName: '别的群', userId: 20003, nickname: '别群的人', messageId: 'other-group-1', text: '别的群消息', timeMs: now - 20_000 }))
  await runtime.handleOneBotEvent({
    post_type: 'message',
    message_type: 'private',
    user_id: 20004,
    message_id: 'private-1',
    time: Math.floor(now / 1000) - 10,
    sender: { user_id: 20004, nickname: '私聊人' },
    message: '私聊消息',
  })
  assert.equal(inbox(runtime).length, 1, 'the private message alone is immediate')
  await runtime.domain.table('inbox').put(INBOX_KEY, { items: [] })

  await runtime.handleOneBotEvent(groupMessage({ userId: 30003, nickname: '阿三', messageId: 'mention-1', text: '在吗', atSelf: true, timeMs: now }))
  const firstWake = inbox(runtime)
  assert.equal(firstWake.length, 1)
  assert.equal(firstWake[0].kind, 'immediate')
  const text = firstWake[0].text
  assert.ok(text.startsWith('<qq-message chat="group:100" chat_name="测试群" sender_id="30003" sender_name="阿三" message_id="mention-1"'), 'the current envelope metadata is kept')
  assert.ok(text.includes('addressed="true"'))
  assert.ok(text.includes('\n有人@你\n小明：第一句\n小红：第二句\n@铃：在吗\n</qq-message>'), 'owner-format header, group-only preceding lines, then the @ line')
  assert.ok(!text.includes('别的群消息'), 'another group is never included')
  assert.ok(!text.includes('私聊消息'), 'a private chat message is never included')

  assert.deepEqual(buffer(runtime).map(item => item.messageId), ['other-group-1'], 'included same-group context is removed so a later digest cannot repeat it')
  const groupHistory = runtime.domain.table('history').get('group:100')?.items ?? []
  assert.equal(groupHistory.at(-1).text, `@${SELF} 在吗`, 'the archive keeps the raw current message, not the wake transcript')

  await runtime.handleOneBotEvent(groupMessage({ userId: 20005, nickname: '小绿', messageId: 'after-1', text: '后来的一句', timeMs: now + 1_000 }))
  await runtime.handleOneBotEvent(groupMessage({ userId: 30003, nickname: '阿三', messageId: 'mention-2', text: '再来', atSelf: true, timeMs: now + 2_000 }))
  const secondWake = inbox(runtime).at(-1).text
  assert.ok(secondWake.includes('\n有人@你\n小绿：后来的一句\n@铃：再来\n</qq-message>'))
  assert.ok(!secondWake.includes('小明：第一句'), 'a message shown in the earlier mention wake is not repeated')
  assert.ok(!secondWake.includes('小红：第二句'), 'a message shown in the earlier mention wake is not repeated')
  assert.deepEqual(buffer(runtime).map(item => item.messageId), ['other-group-1'], 'only unrelated-group pending messages remain')
})

test('a message already delivered in a digest is absent from the later mention context', async () => {
  const runtime = makeRuntime()
  await seed(runtime)
  const now = Date.now()
  await runtime.handleOneBotEvent(groupMessage({ userId: 20001, nickname: '小明', messageId: 'digested-1', text: '已经摘要过的一句', timeMs: now - 20_000 }))
  assert.equal(buffer(runtime).length, 1)
  // A digest consumes the pending message; the inbox has delivered it already.
  await runtime.domain.table('buffer').put(BUFFER_KEY, { items: [] })
  await runtime.domain.table('inbox').put(INBOX_KEY, { items: [] })
  await runtime.handleOneBotEvent(groupMessage({ userId: 30003, nickname: '阿三', messageId: 'mention-after-digest', text: '在吗', atSelf: true, timeMs: now }))
  const text = inbox(runtime).at(-1).text
  assert.ok(text.includes('\n有人@你\n@铃：在吗\n</qq-message>'))
  assert.ok(!text.includes('已经摘要过的一句'))
})
