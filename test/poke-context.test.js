import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'

import { fakeDomain, withTempDir } from './helpers/harness.js'
import { resolveConfig } from '../src/config.js'
import { QQHistoryStore, resolveHistoryScope } from '../src/history.js'
import { isOwnerDirectQqRequest } from '../src/group-invite.js'
import { OWNER_QQ } from '../src/owner.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { BUFFER_KEY, DEFAULT_META, INBOX_KEY, META_KEY } from '../src/state.js'

const BASE = 1_700_000_000_000
const SELF = '200002'
const OTHER = '20001'
const THIRD = '20002'
const GROUP = 'group:900001'
const OTHER_GROUP = 'group:900002'
const POKE_TEXT = '[戳一戳] 对方戳了戳你'

/** Shape of cordis' Volatile<T> handed to apply() as a Config field. */
function volatile(initial) {
  let value = initial
  return { get: () => value, set: next => { value = next } }
}

/**
 * Assemble (not start) a runtime like the other poke tests do. `historyStore`
 * is optional: only tests that assert on the durable archive open it, because
 * the runtime itself opens it in start().
 */
function makeRuntime(dir, { pokeDebounceMs = 3_000 } = {}) {
  const runtime = new QQSupervisorRuntime(
    { logger: { info() {}, warn() {}, error() {} } },
    resolveConfig({
      cwd: dir,
      historyFile: path.join(dir, 'history.sqlite'),
      mediaDownload: false,
      historyMaxMessages: 10,
      pokeDebounceMs,
      // Never let the test process touch the live meme gallery from the
      // inbound hook; keep the other background services idle.
      memeGalleryEnabled: false,
      autoMemeRecallEnabled: false,
      stickerEmbeddingEnabled: false,
      historySemanticEnabled: false,
      historyBackfill: false,
      autoHistoryRecallEnabled: false,
    }),
  )
  runtime.started = true
  runtime.stopping = false
  runtime.sessionId = 'supervisor-poke-context-test'
  runtime.domain = fakeDomain()
  runtime.client = {
    selfId: SELF,
    selfName: '铃',
    ready: false,
    stop: async () => {},
    call: async () => { throw new Error('OneBot should not be called by the poke-context test') },
  }
  runtime.pumpCalls = 0
  runtime.schedulePump = () => { runtime.pumpCalls++ }
  return runtime
}

/** Open a durable history store for tests that assert the archive/replay. */
function openHistoryStore(runtime) {
  runtime.historyStore = new QQHistoryStore(runtime.config.historyFile).open()
  return runtime
}

async function seed(runtime) {
  await runtime.domain.table('meta').put(META_KEY, { ...DEFAULT_META, seen: [] })
  await runtime.domain.table('buffer').put(BUFFER_KEY, { items: [] })
  await runtime.domain.table('inbox').put(INBOX_KEY, { items: [] })
}

function groupMessage({
  groupId = 900001,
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

function privateMessage({ userId, nickname, messageId, text, timeMs = Date.now() }) {
  return {
    post_type: 'message',
    message_type: 'private',
    user_id: Number(userId),
    message_id: messageId,
    time: Math.floor(timeMs / 1000),
    sender: { user_id: Number(userId), nickname },
    message: [{ type: 'text', data: { text } }],
  }
}

function groupPoke({ groupId = 900001, groupName = '测试群', userId, nickname, timeMs = Date.now() }) {
  return {
    post_type: 'notice',
    notice_type: 'notify',
    sub_type: 'poke',
    time: Math.floor(timeMs / 1000),
    self_id: Number(SELF),
    target_id: Number(SELF),
    group_id: groupId,
    group_name: groupName,
    user_id: Number(userId),
    sender: { nickname },
  }
}

function privatePoke({ userId, nickname, timeMs = Date.now() }) {
  return {
    post_type: 'notice',
    notice_type: 'notify',
    sub_type: 'poke',
    time: Math.floor(timeMs / 1000),
    self_id: Number(SELF),
    target_id: Number(SELF),
    group_id: 0,
    user_id: Number(userId),
    sender: { nickname },
  }
}

function inbox(runtime) {
  return runtime.domain.table('inbox').get(INBOX_KEY)?.items ?? []
}

function buffer(runtime) {
  return runtime.domain.table('buffer').get(BUFFER_KEY)?.items ?? []
}

function ledger(runtime, chatKey) {
  return runtime.domain.table('history').get(chatKey)?.items ?? []
}

async function seedGroupUnread(runtime, now) {
  await runtime.handleOneBotEvent(groupMessage({ userId: OTHER, nickname: '小明', messageId: 'before-1', text: '第一句', timeMs: now - 40_000 }))
  await runtime.handleOneBotEvent(groupMessage({ userId: THIRD, nickname: '小红', messageId: 'before-2', text: '第二句', timeMs: now - 30_000 }))
  await runtime.handleOneBotEvent(groupMessage({ groupId: 900002, groupName: '别的群', userId: '20003', nickname: '别群的人', messageId: 'other-group-1', text: '别的群消息', timeMs: now - 20_000 }))
}

test('a group poke folds same-group unread context into its immediate wake and removes it from the buffer', async () => {
  await withTempDir(async dir => {
    const runtime = openHistoryStore(makeRuntime(dir))
    try {
      await seed(runtime)
      const now = Date.now()
      await seedGroupUnread(runtime, now)
      assert.equal(inbox(runtime).length, 0, 'unaddressed group messages only wait in the buffer')
      assert.deepEqual(buffer(runtime).map(item => item.messageId), ['before-1', 'before-2', 'other-group-1'])

      await runtime.handleOneBotEvent(groupPoke({ userId: OTHER, nickname: '小明', timeMs: now }))
      const wakes = inbox(runtime)
      assert.equal(wakes.length, 1)
      assert.equal(wakes[0].kind, 'immediate')
      assert.equal(wakes[0].interrupt, true)
      const text = wakes[0].text
      assert.ok(text.startsWith(`<qq-message chat="${GROUP}" chat_name="测试群" sender_id="${OTHER}" sender_name="小明" `), 'the current envelope metadata is kept')
      assert.ok(text.includes('addressed="true"'))
      assert.ok(
        text.includes(`\n有人戳了戳你\n小明：第一句\n小红：第二句\n${POKE_TEXT}\n</qq-message>`),
        'poke header, group-only preceding lines in time order, then the verbatim [戳一戳] line',
      )
      assert.ok(!text.includes('有人@你'), 'poke wakes never use the @ wording')
      assert.ok(!text.includes('@铃：'), 'poke wakes never add the @ prefix')
      assert.ok(!text.includes('别的群消息'), 'another group is never included')

      assert.deepEqual(buffer(runtime).map(item => item.messageId), ['other-group-1'], 'only the unrelated-group pending message remains')
      const groupHistory = ledger(runtime, GROUP)
      assert.equal(groupHistory.at(-1).text, POKE_TEXT, 'the archive keeps the bare poke text, not the wake transcript')
      assert.equal(groupHistory.at(-1).addressed, true)
      assert.equal(runtime.historyStore.search({ query: '戳一戳' }).total, 1)
      assert.equal(runtime.pumpCalls, 1)
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('a group poke with no preceding unread still uses the poke wording and never adds an @ prefix', async () => {
  await withTempDir(async dir => {
    const runtime = makeRuntime(dir)
    try {
      await seed(runtime)
      const now = Date.now()
      await runtime.handleOneBotEvent(groupPoke({ userId: OTHER, nickname: '小明', timeMs: now }))
      const wakes = inbox(runtime)
      assert.equal(wakes.length, 1)
      assert.equal(wakes[0].kind, 'immediate')
      assert.ok(wakes[0].text.includes(`\n有人戳了戳你\n${POKE_TEXT}\n</qq-message>`))
      assert.ok(!wakes[0].text.includes('有人@你'))
      assert.ok(!wakes[0].text.includes('@铃：'))
      assert.deepEqual(buffer(runtime), [])
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('a private poke does not consume pending group unread context', async () => {
  await withTempDir(async dir => {
    const runtime = makeRuntime(dir)
    try {
      await seed(runtime)
      const now = Date.now()
      await seedGroupUnread(runtime, now)
      const before = structuredClone(buffer(runtime))

      await runtime.handleOneBotEvent(privatePoke({ userId: OWNER_QQ, nickname: '主人', timeMs: now }))
      const wakes = inbox(runtime)
      assert.equal(wakes.length, 1)
      assert.equal(wakes[0].kind, 'immediate')
      assert.equal(wakes[0].interrupt, true)
      assert.ok(wakes[0].text.includes(`chat="private:${OWNER_QQ}"`))
      assert.ok(wakes[0].text.includes(`\n${POKE_TEXT}\n</qq-message>`), 'a private poke keeps the bare poke text')
      assert.ok(!wakes[0].text.includes('第一句'))
      assert.deepEqual(buffer(runtime), before, 'pending group messages are untouched')
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('folding unread context never changes who the wake envelope is from', async () => {
  await withTempDir(async dir => {
    const runtime = makeRuntime(dir)
    try {
      await seed(runtime)
      const now = Date.now()
      // The owner waits in the buffer as unread, then a non-owner pokes.
      await runtime.handleOneBotEvent(groupMessage({ userId: OTHER, nickname: '小明', messageId: 'owner-read-1', text: '第一条', timeMs: now - 2_000 }))
      await runtime.handleOneBotEvent(groupMessage({ userId: OWNER_QQ, nickname: '主人', messageId: 'owner-read-2', text: '主人之前说的话', timeMs: now - 1_000 }))

      await runtime.handleOneBotEvent(groupPoke({ userId: OTHER, nickname: '小明', timeMs: now }))
      let wakes = inbox(runtime)
      assert.equal(wakes.length, 1)
      const nonOwner = wakes[0].text
      assert.ok(nonOwner.includes(`sender_id="${OTHER}"`))
      assert.ok(!nonOwner.includes(`sender_id="${OWNER_QQ}"`), 'the owner unread line is body text, never envelope metadata')
      assert.ok(nonOwner.includes('\n有人戳了戳你\n小明：第一条\n主人：主人之前说的话\n'))
      const nonOwnerScope = resolveHistoryScope(nonOwner)
      assert.equal(nonOwnerScope.owner, false)
      assert.equal(nonOwnerScope.senderId, OTHER)
      assert.equal(isOwnerDirectQqRequest(nonOwner), false, 'the owner unread line does not grant owner powers')
      assert.equal(resolveHistoryScope(nonOwner).allowedChats.includes(GROUP), true)
      assert.equal(resolveHistoryScope(nonOwner).allowedChats.includes(`private:${OWNER_QQ}`), false)

      await runtime.handleOneBotEvent(groupMessage({ userId: OTHER, nickname: '小明', messageId: 'other-read-1', text: '别人说的话', timeMs: now + 1_000 }))
      await runtime.handleOneBotEvent(groupPoke({ userId: OWNER_QQ, nickname: '主人', timeMs: now + 2_000 }))
      wakes = inbox(runtime)
      assert.equal(wakes.length, 2)
      const owner = wakes[1].text
      assert.ok(owner.includes(`sender_id="${OWNER_QQ}"`))
      assert.ok(owner.includes('\n有人戳了戳你\n小明：别人说的话\n'))
      const ownerScope = resolveHistoryScope(owner)
      assert.equal(ownerScope.owner, true)
      assert.equal(ownerScope.senderId, OWNER_QQ)
      assert.equal(isOwnerDirectQqRequest(owner), true)
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('a repeated group poke inside the debounce window neither wakes again nor takes more unread context', async () => {
  await withTempDir(async dir => {
    mock.timers.enable({ apis: ['Date'], now: BASE })
    const runtime = makeRuntime(dir, { pokeDebounceMs: 3_000 })
    try {
      await seed(runtime)
      await runtime.handleOneBotEvent(groupMessage({ userId: OTHER, nickname: '小明', messageId: 'before-1', text: '第一句', timeMs: BASE - 20_000 }))
      await runtime.handleOneBotEvent(groupMessage({ userId: THIRD, nickname: '小红', messageId: 'before-2', text: '第二句', timeMs: BASE - 10_000 }))

      const first = groupPoke({ userId: OTHER, nickname: '小明', timeMs: BASE })
      await runtime.handleOneBotEvent(first)
      assert.equal(inbox(runtime).length, 1)
      assert.ok(inbox(runtime)[0].text.includes('\n有人戳了戳你\n小明：第一句\n小红：第二句\n'))
      assert.deepEqual(buffer(runtime), [])

      // A brand-new unread arrives, then the same sender pokes again inside the window.
      await runtime.handleOneBotEvent(groupMessage({ userId: THIRD, nickname: '小红', messageId: 'after-1', text: '后来的一句', timeMs: BASE + 500 }))
      await runtime.handleOneBotEvent(groupPoke({ userId: OTHER, nickname: '小明', timeMs: BASE + 1_000 }))
      assert.equal(inbox(runtime).length, 1, 'the debounced poke is suppressed')
      assert.equal(runtime.pumpCalls, 1)
      assert.deepEqual(buffer(runtime).map(item => item.messageId), ['after-1'], 'the post-poke unread is still waiting')

      // Replaying the exact same poke notice after the window is deduplicated by message id.
      mock.timers.tick(3_000)
      await runtime.handleOneBotEvent(first)
      assert.equal(inbox(runtime).length, 1, 'a redelivered poke notice is suppressed by its stable id')
      assert.deepEqual(buffer(runtime).map(item => item.messageId), ['after-1'], 'a replayed poke never consumes more buffer')

      // A genuinely new poke is accepted and folds what is left.
      await runtime.handleOneBotEvent(groupPoke({ userId: OTHER, nickname: '小明', timeMs: BASE + 4_000 }))
      assert.equal(inbox(runtime).length, 2)
      assert.ok(inbox(runtime)[1].text.includes('\n有人戳了戳你\n小红：后来的一句\n'))
      assert.ok(!inbox(runtime)[1].text.includes('小明：第一句'), 'already-folded unread is not repeated')
      assert.deepEqual(buffer(runtime), [])
      assert.equal(runtime.pumpCalls, 2, 'one pump per delivered immediate wake')
    } finally {
      runtime.historyStore?.close()
      mock.timers.reset()
    }
  })
})

test('unread consumed by a poke fold is never repeated by a later digest or wake', async () => {
  await withTempDir(async dir => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: BASE })
    // Live holders mirror the real plugin config: the digest timer is armed by
    // start() / syncVolatileConfig(), never by an assembled test runtime.
    const digestIntervalMs = volatile(300_000)
    const holders = { digestIntervalMs }
    const runtime = new QQSupervisorRuntime(
      { logger: { info() {}, warn() {}, error() {} } },
      resolveConfig({
        cwd: dir,
        historyFile: path.join(dir, 'history.sqlite'),
        mediaDownload: false,
        historyMaxMessages: 10,
        pokeDebounceMs: 0,
        memeGalleryEnabled: false,
        autoMemeRecallEnabled: false,
        stickerEmbeddingEnabled: false,
        historySemanticEnabled: false,
        historyBackfill: false,
        autoHistoryRecallEnabled: false,
        sessionCompletionNotify: false,
        ...holders,
      }),
    )
    runtime.started = true
    runtime.stopping = false
    runtime.sessionId = 'supervisor-poke-context-test'
    runtime.domain = fakeDomain()
    runtime.client = {
      selfId: SELF,
      selfName: '铃',
      ready: false,
      stop: async () => {},
      call: async () => { throw new Error('OneBot should not be called by the poke-context test') },
    }
    runtime.pumpCalls = 0
    runtime.schedulePump = () => { runtime.pumpCalls++ }
    try {
      // Seed the volatile snapshot, then change the digest interval so
      // syncVolatileConfig() arms the one-shot digest timer (300s away).
      runtime.syncVolatileConfig()
      digestIntervalMs.set(60_000)
      runtime.syncVolatileConfig()
      assert.ok(runtime.digestTimer !== undefined, 'digest timer armed by the interval change')
      digestIntervalMs.set(300_000)
      runtime.syncVolatileConfig()
      await seed(runtime)
      await runtime.handleOneBotEvent(groupMessage({ userId: OTHER, nickname: '小明', messageId: 'before-1', text: '第一句', timeMs: BASE - 40_000 }))
      await runtime.handleOneBotEvent(groupMessage({ userId: THIRD, nickname: '小红', messageId: 'before-2', text: '第二句', timeMs: BASE - 30_000 }))

      await runtime.handleOneBotEvent(groupPoke({ userId: OTHER, nickname: '小明', timeMs: BASE }))
      assert.equal(inbox(runtime).length, 1)
      assert.ok(inbox(runtime)[0].text.includes('\n有人戳了戳你\n小明：第一句\n小红：第二句\n'))
      assert.deepEqual(buffer(runtime), [])

      // A later unread is digested on its own; the folded lines do not come back.
      await runtime.handleOneBotEvent(groupMessage({ userId: THIRD, nickname: '小红', messageId: 'digest-1', text: '后来又来一句', timeMs: BASE + 1_000 }))
      assert.deepEqual(buffer(runtime).map(item => item.messageId), ['digest-1'])
      mock.timers.tick(300_000)
      await new Promise(resolve => setImmediate(resolve))
      const digests = inbox(runtime).filter(item => item.kind === 'digest')
      assert.equal(digests.length, 1)
      assert.ok(digests[0].text.includes('后来又来一句'))
      assert.ok(!digests[0].text.includes('第一句'), 'the poke wake already delivered this line')
      assert.ok(!digests[0].text.includes('第二句'), 'the poke wake already delivered this line')

      // A later poke is likewise clean.
      await runtime.handleOneBotEvent(groupMessage({ userId: OTHER, nickname: '小明', messageId: 'after-1', text: '再来一句', timeMs: BASE + 301_000 }))
      await runtime.handleOneBotEvent(groupPoke({ userId: OTHER, nickname: '小明', timeMs: BASE + 302_000 }))
      const lastWake = inbox(runtime).at(-1).text
      assert.ok(lastWake.includes('\n有人戳了戳你\n小明：再来一句\n'))
      assert.ok(!lastWake.includes('后来又来一句'), 'digested unread is not repeated by the poke wake')
    } finally {
      if (runtime.digestTimer !== undefined) clearTimeout(runtime.digestTimer)
      runtime.digestTimer = undefined
      runtime.digestDueAt = undefined
      runtime.historyStore?.close()
      mock.timers.reset()
    }
  })
})

test('a group @ wake keeps its mention wording alongside the poke fold', async () => {
  await withTempDir(async dir => {
    const runtime = makeRuntime(dir)
    try {
      await seed(runtime)
      const now = Date.now()
      await runtime.handleOneBotEvent(groupMessage({ userId: OTHER, nickname: '小明', messageId: 'before-1', text: '第一句', timeMs: now - 20_000 }))
      await runtime.handleOneBotEvent(groupMessage({ userId: THIRD, nickname: '阿三', messageId: 'mention-1', text: '在吗', atSelf: true, timeMs: now }))
      const wakes = inbox(runtime)
      assert.equal(wakes.length, 1)
      assert.ok(wakes[0].text.includes('\n有人@你\n小明：第一句\n@铃：在吗\n</qq-message>'))
      assert.ok(!wakes[0].text.includes('有人戳了戳你'))
      assert.deepEqual(buffer(runtime), [])
    } finally {
      runtime.historyStore?.close()
    }
  })
})
