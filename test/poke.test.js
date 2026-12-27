import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { QQHistoryStore, resolveHistoryScope } from '../src/history.js'
import { avatarSenderIds } from '../src/avatars.js'
import { extractPokeActionText, normalizeMessageEvent, normalizePokeEvent } from '../src/onebot/records.js'
import { OWNER_QQ } from '../src/owner.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { BUFFER_KEY, INBOX_KEY, META_KEY } from '../src/state.js'
import { buildTools } from '../src/tools/index.js'

const SELF = '2723978730'
const OTHER = '20001'
const DENIED = '30003'
const BASE = 1_700_000_000_000

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-poke-'))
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

function makeRuntime(dir, { denyUsers = [], pokeDebounceMs = 3_000, call } = {}) {
  const runtime = new QQSupervisorRuntime(
    { logger: { info() {}, warn() {}, error() {} } },
    {
      cwd: dir,
      historyFile: path.join(dir, 'history.sqlite'),
      mediaDownload: false,
      historyMaxMessages: 10,
      pokeDebounceMs,
      denyUsers,
      // Poke tests use the owner's real chat key; never let the test process
      // touch the live meme gallery from the inbound hook.
      memeGalleryEnabled: false,
      autoMemeRecallEnabled: false,
    },
  )
  runtime.started = true
  runtime.stopping = false
  runtime.sessionId = 'supervisor-poke-test'
  runtime.domain = fakeDomain()
  runtime.client = {
    selfId: SELF,
    stop: async () => {},
    ...(call === undefined ? {} : { call }),
  }
  runtime.pumpCalls = 0
  runtime.schedulePump = () => { runtime.pumpCalls++ }
  runtime.historyStore = new QQHistoryStore(runtime.config.historyFile).open()
  return runtime
}

async function seed(runtime) {
  await runtime.domain.table('meta').put(META_KEY, { seen: [] })
  await runtime.domain.table('buffer').put(BUFFER_KEY, { items: [] })
  await runtime.domain.table('inbox').put(INBOX_KEY, { items: [] })
}

function pokeEvent(overrides = {}) {
  return {
    post_type: 'notice',
    notice_type: 'notify',
    sub_type: 'poke',
    time: 1_798_000_000,
    self_id: Number(SELF),
    target_id: Number(SELF),
    group_id: 0,
    user_id: Number(OWNER_QQ),
    ...overrides,
  }
}

function inboxOf(runtime) {
  return runtime.domain.table('inbox').get(INBOX_KEY)?.items ?? []
}

function ledgerOf(runtime, chatKey) {
  return runtime.domain.table('history').get(chatKey)?.items ?? []
}

test('notify/poke normalizes to an addressed message and handles NapCat private shapes', () => {
  const standard = normalizeMessageEvent(
    pokeEvent({ sender: { nickname: '主人' } }),
    { selfId: SELF, now: BASE },
  )
  assert.ok(standard)
  assert.equal(standard.chatKey, `private:${OWNER_QQ}`)
  assert.equal(standard.senderId, OWNER_QQ)
  assert.equal(standard.senderName, '主人')
  assert.equal(standard.addressed, true)
  assert.equal(standard.timeMs, 1_798_000_000_000)
  assert.equal(standard.text, '[戳一戳] 对方戳了戳你')
  assert.match(standard.messageId, /^poke-[a-f0-9]{20}$/)
  assert.equal(
    normalizePokeEvent(pokeEvent(), { selfId: SELF, now: BASE }).messageId,
    standard.messageId,
    'a redelivery without a store message id gets the same synthetic id',
  )

  // NapCat private poke: user_id is the conversation peer, sender_id is the
  // actual initiator. A self-initiated echo points at the peer and is ignored.
  const napcatPrivate = normalizePokeEvent(
    pokeEvent({ user_id: Number(OTHER), sender_id: 20002, sender: { card: '群名片', nickname: '昵称' } }),
    { selfId: SELF, now: BASE },
  )
  assert.ok(napcatPrivate)
  assert.equal(napcatPrivate.chatKey, `private:${OTHER}`)
  assert.equal(napcatPrivate.senderId, '20002')
  assert.equal(napcatPrivate.senderName, '群名片')
  assert.equal(normalizePokeEvent(
    pokeEvent({ user_id: Number(OTHER), sender_id: Number(SELF), target_id: Number(OTHER) }),
    { selfId: SELF, now: BASE },
  ), null)

  const group = normalizePokeEvent(
    pokeEvent({
      group_id: 900,
      group_name: '测试群',
      user_id: Number(OTHER),
      sender: { nickname: '小明', card: '群里的小明' },
    }),
    { selfId: SELF, now: BASE },
  )
  assert.ok(group)
  assert.equal(group.chatKey, 'group:900')
  assert.equal(group.chatName, '测试群')
  assert.equal(group.senderId, OTHER)
  assert.equal(group.senderName, '群里的小明')
  assert.equal(group.addressed, true)

  assert.equal(normalizePokeEvent(pokeEvent({ notice_type: 'poke' }), { selfId: SELF }), null)
  assert.equal(normalizePokeEvent(pokeEvent({ sub_type: 'input_status' }), { selfId: SELF }), null)
  assert.equal(normalizePokeEvent(pokeEvent({ target_id: 99999 }), { selfId: SELF }), null)
  assert.equal(normalizePokeEvent(pokeEvent({ user_id: Number(SELF) }), { selfId: SELF }), null)
})

test('poke raw_info supplies custom action wording without retaining raw metadata', () => {
  const rawInfo = [
    { type: 'qq', uid: 'u_actor' },
    { type: 'img', src: 'http://example.test/action.jpg' },
    { type: 'nor', txt: '揉了揉' },
    { type: 'qq', uid: 'u_target' },
    { type: 'nor', txt: '的尾巴' },
  ]
  const standard = normalizePokeEvent(pokeEvent({ sender: { nickname: '主人' } }), { selfId: SELF, now: BASE })
  const custom = normalizePokeEvent(
    pokeEvent({ sender: { nickname: '主人' }, raw_info: rawInfo }),
    { selfId: SELF, now: BASE, selfName: '铃' },
  )
  assert.ok(custom)
  assert.equal(custom.text, '[戳一戳] 揉了揉铃的尾巴')
  assert.equal(custom.messageId, standard.messageId, 'raw_info does not change the stable poke id')
  assert.equal('raw_info' in custom, false, 'raw_info is not retained on the inbound record')
  assert.doesNotMatch(custom.text, /u_actor|u_target|example\.test/)

  assert.equal(
    normalizePokeEvent(pokeEvent({ raw_info: JSON.stringify(rawInfo) }), { selfId: SELF, now: BASE, selfName: '铃' }).text,
    '[戳一戳] 揉了揉铃的尾巴',
  )
  assert.equal(
    normalizePokeEvent(pokeEvent({
      raw_info: [
        { jp: 'http://example.test/action.jpg', type: 'img' },
        { txt: '捏了捏', type: 'nor' },
        { col: '1', type: 'qq', uid: 'u_target' },
        { txt: '的说好可爱好喜欢', type: 'nor' },
      ],
    }), { selfId: SELF, now: BASE, selfName: '铃' }).text,
    '[戳一戳] 捏了捏铃的说好可爱好喜欢',
  )
  assert.equal(
    normalizePokeEvent(pokeEvent({
      raw_info: [
        { txt: '揉了揉', type: 'nor' },
        { col: '1', nm: '铃', tp: '0', type: 'qq', uid: 'u_target' },
        { txt: '的尾巴', type: 'nor' },
      ],
    }), { selfId: SELF, now: BASE }).text,
    '[戳一戳] 揉了揉铃的尾巴',
    'a non-empty raw_info nm field supplies the nickname',
  )
  assert.equal(
    normalizePokeEvent(pokeEvent({
      raw_info: [{ txt: '揉了揉' }, { type: 'qq', uid: 'u_target' }, { txt: '的尾巴' }],
    }), { selfId: SELF, now: BASE }).text,
    '[戳一戳] 揉了揉你的尾巴',
    'the target placeholder falls back to 你 when client selfName is unavailable',
  )
  assert.equal(
    normalizePokeEvent(pokeEvent({ raw_info: { action: '揉了揉', suffix: '铃的尾巴' } }), { selfId: SELF, now: BASE }).text,
    '[戳一戳] 揉了揉铃的尾巴',
  )
  assert.equal(
    normalizePokeEvent(pokeEvent({ raw_info: { items: [{ txt: '揉了揉' }, { txt: '铃的尾巴' }] } }), { selfId: SELF, now: BASE }).text,
    '[戳一戳] 揉了揉铃的尾巴',
  )
  assert.equal(extractPokeActionText('揉了揉铃的尾巴'), '揉了揉铃的尾巴')
  assert.equal(extractPokeActionText([{ txt: '揉了揉\n铃的尾巴' }]), '揉了揉 铃的尾巴')
  assert.equal(extractPokeActionText([{ txt: '戳了戳' }]), undefined, 'generic default wording falls back')
  assert.equal(extractPokeActionText([{ txt: '戳了戳' }, { txt: '你' }]), undefined)
  assert.equal(extractPokeActionText([{ txt: '戳了戳' }, { type: 'qq', uid: 'u_target' }], { selfName: '铃' }), undefined)
  assert.equal(extractPokeActionText([{ txt: '长'.repeat(200) }]).length, 121, 'custom wording is capped with an ellipsis')
  for (const raw of [undefined, null, '', '[]', '{bad json', [{ type: 'img' }], '<gtip/>']) {
    assert.equal(extractPokeActionText(raw), undefined)
    assert.equal(normalizePokeEvent(pokeEvent({ raw_info: raw }), { selfId: SELF, now: BASE }).text, '[戳一戳] 对方戳了戳你')
  }
})

test('custom poke wording reaches the wake envelope and history ledger but raw_info does not', async () => {
  await withTempDir(async dir => {
    const runtime = makeRuntime(dir)
    try {
      await seed(runtime)
      runtime.client.selfName = '铃'
      await runtime.handleOneBotEvent(pokeEvent({
        time: 1_798_000_010,
        sender: { nickname: '主人' },
        raw_info: [
          { type: 'qq', uid: 'u_actor' },
          { type: 'img', src: 'http://example.test/action.jpg' },
          { type: 'nor', txt: '揉了揉' },
          { type: 'qq', uid: 'u_target' },
          { type: 'nor', txt: '的尾巴' },
        ],
      }))
      const inbox = inboxOf(runtime)
      assert.equal(inbox.length, 1)
      assert.match(inbox[0].text, /\[戳一戳\] 揉了揉铃的尾巴\n<\/qq-message>/)
      assert.doesNotMatch(inbox[0].text, /raw_info|u_actor|example\.test/)
      const ledger = ledgerOf(runtime, `private:${OWNER_QQ}`)
      assert.equal(ledger[0].text, '[戳一戳] 揉了揉铃的尾巴')
      assert.equal(runtime.historyStore.search({ query: '揉了揉铃的尾巴' }).total, 1)
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('pokes from accepted senders enter the ledger and wake immediately with QQ envelope permissions', async () => {
  await withTempDir(async dir => {
    const runtime = makeRuntime(dir, { denyUsers: [DENIED] })
    try {
      await seed(runtime)

      const privatePoke = pokeEvent({ sender: { nickname: '主人' } })
      await runtime.handleOneBotEvent(privatePoke)
      let inbox = inboxOf(runtime)
      assert.equal(inbox.length, 1)
      assert.equal(inbox[0].kind, 'immediate')
      assert.equal(inbox[0].interrupt, true)
      const ownerEnvelope = inbox[0].text
      assert.match(ownerEnvelope, /^<qq-message /)
      assert.match(ownerEnvelope, new RegExp(`chat="private:${OWNER_QQ}"`))
      assert.match(ownerEnvelope, new RegExp(`sender_id="${OWNER_QQ}"`))
      assert.match(ownerEnvelope, /sender_name="主人"/)
      assert.match(ownerEnvelope, /addressed="true"/)
      assert.match(ownerEnvelope, /\[戳一戳\] 对方戳了戳你/)
      assert.match(ownerEnvelope, /time="[^"]+\+08:00"/)
      assert.deepEqual(avatarSenderIds(ownerEnvelope), [OWNER_QQ])
      assert.equal(resolveHistoryScope(ownerEnvelope).owner, true)

      const ledger = ledgerOf(runtime, `private:${OWNER_QQ}`)
      assert.equal(ledger.length, 1)
      assert.equal(ledger[0].senderId, OWNER_QQ)
      assert.equal(ledger[0].addressed, true)
      assert.equal(ledger[0].text, '[戳一戳] 对方戳了戳你')
      const archived = runtime.historyStore.search({ query: '戳一戳' })
      assert.equal(archived.total, 1)
      assert.equal(archived.messages[0].senderId, OWNER_QQ)
      assert.equal(archived.messages[0].isSelf, false)
      assert.equal(runtime.pumpCalls, 1)

      await runtime.handleOneBotEvent(privatePoke)
      assert.equal(inboxOf(runtime).length, 1, 'a redelivered notice is deduplicated')
      assert.equal(runtime.pumpCalls, 1)

      await runtime.handleOneBotEvent(pokeEvent({
        group_id: 900,
        group_name: '测试群',
        user_id: Number(DENIED),
        target_id: Number(SELF),
        time: 1_798_000_001,
      }))
      assert.equal(inboxOf(runtime).length, 1, 'group access rules reject this poker')
      assert.equal(ledgerOf(runtime, 'group:900').length, 0)

      await runtime.handleOneBotEvent(pokeEvent({
        group_id: 900,
        group_name: '测试群',
        user_id: Number(OTHER),
        sender: { card: '群友甲', nickname: '甲' },
        time: 1_798_000_002,
      }))
      inbox = inboxOf(runtime)
      assert.equal(inbox.length, 2)
      assert.equal(inbox[1].kind, 'immediate')
      const groupEnvelope = inbox[1].text
      assert.match(groupEnvelope, /chat="group:900"/)
      assert.match(groupEnvelope, new RegExp(`sender_id="${OTHER}"`))
      assert.match(groupEnvelope, /sender_name="群友甲"/)
      assert.match(groupEnvelope, /addressed="true"/)
      const groupScope = resolveHistoryScope(groupEnvelope)
      assert.equal(groupScope.owner, false)
      assert.equal(groupScope.allowedChats.includes('group:900'), true)
      assert.equal(groupScope.allowedChats.includes(`private:${OWNER_QQ}`), false)
      assert.equal(ledgerOf(runtime, 'group:900').length, 1)
      assert.equal(runtime.domain.table('buffer').get(BUFFER_KEY).items.length, 0, 'a poke is immediate, not a group digest')
      assert.equal(runtime.historyStore.search({ query: '戳一戳' }).total, 2)

      await runtime.handleOneBotEvent(pokeEvent({
        group_id: 901,
        group_name: '主人也在的群',
        user_id: Number(OWNER_QQ),
        sender: { nickname: '主人' },
        time: 1_798_000_003,
      }))
      inbox = inboxOf(runtime)
      assert.equal(inbox.length, 3)
      assert.equal(resolveHistoryScope(inbox[2].text).owner, true, 'an owner-only QQ envelope follows existing sender rules')
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('rapid repeated pokes from one sender in one chat are debounced and never delivered late', async () => {
  await withTempDir(async dir => {
    mock.timers.enable({ apis: ['Date'], now: BASE })
    const runtime = makeRuntime(dir, { pokeDebounceMs: 3_000 })
    try {
      await seed(runtime)
      const first = pokeEvent({ time: 1_700_000_000 })
      await runtime.handleOneBotEvent(first)
      assert.equal(inboxOf(runtime).length, 1)

      const rapid = pokeEvent({ time: 1_700_000_001 })
      await runtime.handleOneBotEvent(rapid)
      assert.equal(inboxOf(runtime).length, 1)
      assert.equal(ledgerOf(runtime, `private:${OWNER_QQ}`).length, 1)
      assert.equal(runtime.pumpCalls, 1)

      mock.timers.tick(3_000)
      await runtime.handleOneBotEvent(rapid)
      assert.equal(inboxOf(runtime).length, 1, 'the suppressed synthetic message id stays in seen')
      await runtime.handleOneBotEvent(pokeEvent({ time: 1_700_000_004 }))
      assert.equal(inboxOf(runtime).length, 2, 'a new poke after the debounce window is accepted')
      assert.equal(runtime.pumpCalls, 2)
    } finally {
      runtime.historyStore?.close()
      mock.timers.reset()
    }
  })
})

test('qq_chat send_poke sends private/group NapCat pokes and reports uncertain timeouts', async () => {
  await withTempDir(async dir => {
    const calls = []
    let mode = 'ok'
    const runtime = makeRuntime(dir, {
      call: async (action, params) => {
        calls.push({ action, params })
        if (mode === 'timeout') {
          const error = new Error('OneBot action send_poke timed out')
          error.code = 'ONEBOT_TIMEOUT'
          throw error
        }
        if (mode === 'unsupported') {
          const error = new Error('unsupported action send_poke')
          error.code = 'ONEBOT_ACTION_FAILED'
          throw error
        }
        return null
      },
    })
    try {
      const tool = buildTools(runtime).find(candidate => candidate.name === 'qq_chat')
      assert.ok(tool)
      assert.ok(tool.parameters.properties.action.enum.includes('send_poke'))
      const exec = { agent: { id: runtime.sessionId } }

      const group = await tool.execute(
        { action: 'send_poke', chat: 'group:900', user_id: '20001' },
        exec,
      )
      assert.deepEqual(group, { status: 'confirmed', chat: 'group:900', user_id: '20001', stickerCombo: 0 })
      const priv = await tool.execute(
        { action: 'send_poke', chat: 'private:20001' },
        exec,
      )
      assert.deepEqual(priv, { status: 'confirmed', chat: 'private:20001', user_id: '20001', stickerCombo: 0 })
      assert.deepEqual(calls, [
        { action: 'send_poke', params: { user_id: 20001, group_id: 900 } },
        { action: 'send_poke', params: { user_id: 20001 } },
      ])

      await assert.rejects(
        tool.execute({ action: 'send_poke', chat: 'group:900' }, exec),
        /group poke requires user_id/,
      )
      await assert.rejects(
        tool.execute({ action: 'send_poke', chat: 'private:20001', user_id: '30002' }, exec),
        /private poke targets the chat peer/,
      )
      await assert.rejects(
        tool.execute({ action: 'send_poke', chat: 'group:900', user_id: 'not-a-qq' }, exec),
        /QQ number/,
      )

      mode = 'timeout'
      const uncertain = await tool.execute(
        { action: 'send_poke', chat: 'group:900', user_id: '20001' },
        exec,
      )
      assert.equal(uncertain.status, 'uncertain')
      assert.equal(uncertain.chat, 'group:900')
      assert.equal(uncertain.user_id, '20001')
      assert.match(uncertain.error, /timed out/)

      mode = 'unsupported'
      await assert.rejects(
        tool.execute({ action: 'send_poke', chat: 'group:900', user_id: '20001' }, exec),
        /send_poke failed: unsupported action send_poke/,
      )
      assert.equal(calls.length, 4)
    } finally {
      runtime.historyStore?.close()
    }
  })
})
