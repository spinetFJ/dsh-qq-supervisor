import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { QQHistoryStore } from '../src/history.js'
import { OWNER_QQ } from '../src/owner.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { buildTools } from '../src/tools/index.js'
import { buildQqTools } from '../src/tools/qq.js'

const BOT = '2723978730'
const PEER = '20002'
const GROUP_ID = '1104554062'
const OTHER = '20001'
const OWNER_PRIVATE = `<qq-message chat="private:${OWNER_QQ}" sender_id="${OWNER_QQ}" addressed="true">撤回消息</qq-message>`
const OWNER_GROUP_AT = `<qq-message chat="group:${GROUP_ID}" sender_id="${OWNER_QQ}" addressed="true">@总控 撤回消息</qq-message>`
const OTHER_PRIVATE = `<qq-message chat="private:${OTHER}" sender_id="${OTHER}" addressed="true">撤回消息</qq-message>`
const MIXED_DIGEST = '<qq-digest count="2">'
  + `<qq-message chat="group:${GROUP_ID}" sender_id="${OWNER_QQ}" addressed="false">甲</qq-message>`
  + `<qq-message chat="group:${GROUP_ID}" sender_id="${OTHER}" addressed="false">乙</qq-message>`
  + '</qq-digest>'
const OWNER_ONLY_DIGEST = '<qq-digest count="1">'
  + `<qq-message chat="group:${GROUP_ID}" sender_id="${OWNER_QQ}" addressed="false">甲</qq-message>`
  + '</qq-digest>'
const NON_QQ_NOTICE = '<dsh-session-completions count="1">系统通知</dsh-session-completions>'

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-chat-recall-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

function makeRuntime(dir, call) {
  const runtime = new QQSupervisorRuntime(
    { logger: { info() {}, warn() {}, error() {} } },
    {
      cwd: dir,
      historyFile: path.join(dir, 'history.sqlite'),
      mediaDownload: false,
      actionTimeoutMs: 15_000,
    },
  )
  runtime.started = true
  runtime.stopping = false
  runtime.sessionId = 'supervisor-chat-recall-test'
  runtime.currentInboundText = OWNER_PRIVATE
  runtime.client = {
    selfId: BOT,
    selfName: '铃',
    ready: true,
    stop: async () => {},
    call,
  }
  runtime.historyStore = new QQHistoryStore(runtime.config.historyFile).open()
  return runtime
}

function chatTool(runtime) {
  const tool = buildTools(runtime).find(candidate => candidate.name === 'qq_chat')
  assert.ok(tool)
  return tool
}

function runChat(runtime, args) {
  return chatTool(runtime).execute(args, {
    agent: { id: runtime.sessionId },
    callId: 'chat-recall-call',
    signal: new AbortController().signal,
  })
}

function botMember(role = 'member') {
  return {
    group_id: Number(GROUP_ID),
    user_id: Number(BOT),
    nickname: '铃',
    card: '',
    role,
    level: '5',
    title: '',
  }
}

test('qq_chat exposes recall with message_id in its schema and owner-only description', () => {
  const runtime = { config: {}, sessionId: 'schema-test' }
  const fullChat = buildQqTools(runtime).find(tool => tool.name === 'qq_chat')
  assert.ok(fullChat.parameters.properties.action.enum.includes('recall'))
  assert.ok(fullChat.parameters.properties.message_id !== undefined)
  assert.match(fullChat.description, /- recall: retract one QQ message in a group or private chat/)
  assert.match(fullChat.description, /Owner-only/)
  assert.match(fullChat.description, /Recalling the bot's own message needs no group-admin lookup/)
  assert.match(fullChat.description, /private chat only allows recalling the bot's own messages/)
  assert.match(fullChat.description, /qq_group_admin recall remains as a compatibility alias/)

  const tools = buildTools(runtime)
  const conciseChat = tools.find(tool => tool.name === 'qq_chat')
  assert.match(conciseChat.description, /其它动作：chats、recall/)
  assert.match(conciseChat.description, /群聊撤别人的消息仍要总控是管理员\/群主/)
  const groupAdmin = tools.find(tool => tool.name === 'qq_group_admin')
  assert.match(groupAdmin.description, /委托同一个撤回实现/)
})

test('qq_chat recall is owner-only and validates chat/message_id before any OneBot call', async () => {
  await withTempDir(async dir => {
    const calls = []
    const runtime = makeRuntime(dir, async (action, params) => {
      calls.push({ action, params })
      return null
    })
    try {
      for (const envelope of [OTHER_PRIVATE, MIXED_DIGEST, OWNER_ONLY_DIGEST, NON_QQ_NOTICE, '']) {
        runtime.currentInboundText = envelope
        await assert.rejects(
          runChat(runtime, { action: 'recall', chat: `private:${PEER}`, message_id: 'self-1' }),
          error => error.code === 'RECALL_FORBIDDEN' && /entirely from the owner/i.test(error.message),
        )
      }
      assert.equal(calls.length, 0, 'non-owner sources are rejected before any OneBot request')

      runtime.currentInboundText = OWNER_PRIVATE
      await assert.rejects(
        runChat(runtime, { action: 'recall', chat: 'channel:1', message_id: 'self-1' }),
        /chat must be private:<QQ number> or group:<group number> for recall/,
      )
      await assert.rejects(
        runChat(runtime, { action: 'recall', chat: `private:${PEER}` }),
        /message_id/,
      )
      await assert.rejects(
        runChat(runtime, { action: 'recall', chat: `private:${PEER}`, message_id: '   ' }),
        /message_id/,
      )
      assert.equal(calls.length, 0, 'invalid arguments never reach OneBot')
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('qq_chat recall retracts the bot own private archived message without an admin lookup', async () => {
  await withTempDir(async dir => {
    const calls = []
    const runtime = makeRuntime(dir, async (action, params) => {
      calls.push({ action, params })
      if (action === 'delete_msg') return null
      throw new Error(`unexpected ${action}`)
    })
    try {
      runtime.historyStore.insert({
        chatKey: `private:${PEER}`,
        messageId: 'self-private',
        chatName: '测试好友',
        senderId: BOT,
        senderName: '铃',
        timeMs: Date.now() - 5_000,
        text: '刚发给好友的消息',
        isSelf: true,
      })
      const recalled = await runChat(runtime, {
        action: 'recall',
        chat: `private:${PEER}`,
        message_id: 'self-private',
      })
      assert.equal(recalled.ok, true)
      assert.equal(recalled.status, 'confirmed')
      assert.equal(recalled.action, 'recall')
      assert.equal(recalled.chat, `private:${PEER}`)
      assert.equal(recalled.messageId, 'self-private')
      assert.equal(recalled.self, true)
      assert.equal(recalled.groupId, undefined)
      assert.deepEqual(calls, [{ action: 'delete_msg', params: { message_id: 'self-private' } }])
      const audit = await fs.readFile(path.join(dir, 'group-admin-audit.jsonl'), 'utf8')
      assert.match(audit, /"action":"recall"/)
      assert.match(audit, new RegExp(`"chat":"private:${PEER}"`))
      assert.match(audit, /"status":"confirmed"/)
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('private get_msg recall accepts self-authored message_sent and explicit-peer shapes', async () => {
  const shapes = [
    {
      label: 'message_sent private: user_id is the peer, sender is the bot',
      fields: {
        message_type: 'private',
        user_id: Number(PEER),
        sender: { user_id: Number(BOT) },
        post_type: 'message_sent',
        message_sent_type: 'self',
      },
    },
    {
      label: 'explicit peer id plus is_self flag',
      fields: {
        message_type: 'private',
        peer_id: Number(PEER),
        sender: { user_id: Number(BOT) },
        is_self: true,
      },
    },
  ]
  for (const shape of shapes) {
    await withTempDir(async dir => {
      const calls = []
      const runtime = makeRuntime(dir, async (action, params) => {
        calls.push({ action, params })
        if (action === 'get_msg') {
          return {
            message_id: 'self-from-onebot',
            time: Math.floor(Date.now() / 1000),
            ...shape.fields,
          }
        }
        if (action === 'delete_msg') return null
        throw new Error(`unexpected ${action}`)
      })
      try {
        const recalled = await runChat(runtime, {
          action: 'recall',
          chat: `private:${PEER}`,
          message_id: 'self-from-onebot',
        })
        assert.equal(recalled.status, 'confirmed', shape.label)
        assert.equal(recalled.self, true, shape.label)
        assert.deepEqual(calls.map(call => call.action), ['get_msg', 'delete_msg'], shape.label)
      } finally {
        runtime.historyStore?.close()
      }
    })
  }
})

test('private recall refuses another person message and never calls delete_msg', async () => {
  await withTempDir(async dir => {
    const calls = []
    const runtime = makeRuntime(dir, async (action, params) => {
      calls.push({ action, params })
      throw new Error(`unexpected ${action}`)
    })
    try {
      runtime.historyStore.insert({
        chatKey: `private:${PEER}`,
        messageId: 'other-private',
        chatName: '测试好友',
        senderId: PEER,
        senderName: '好友',
        timeMs: Date.now() - 5_000,
        text: '好友发的消息',
        isSelf: false,
      })
      await assert.rejects(
        runChat(runtime, { action: 'recall', chat: `private:${PEER}`, message_id: 'other-private' }),
        error => error.code === 'RECALL_FORBIDDEN'
          && error.details?.reason === 'private_message_not_self'
          && /only the bot's own messages can be recalled/i.test(error.message),
      )
      assert.equal(calls.length, 0)
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('private recall failure for an expired bot message keeps the recall_window_expired classification', async () => {
  await withTempDir(async dir => {
    const calls = []
    const wording = 'Timeout: NTEvent serviceAndMethod:NodeIKernelMsgService/recallMsg EventRet:{"result":7}'
    const runtime = makeRuntime(dir, async (action, params) => {
      calls.push({ action, params })
      if (action === 'delete_msg') {
        const error = new Error(wording)
        error.code = 'ONEBOT_ACTION_FAILED'
        error.details = { retcode: 1200, wording }
        throw error
      }
      throw new Error(`unexpected ${action}`)
    })
    try {
      runtime.historyStore.insert({
        chatKey: `private:${PEER}`,
        messageId: 'own-private-expired',
        chatName: '测试好友',
        senderId: BOT,
        senderName: '铃',
        timeMs: Date.now() - 180_000,
        text: '过期但自己发的私聊消息',
        isSelf: true,
      })
      const failed = await runChat(runtime, {
        action: 'recall',
        chat: `private:${PEER}`,
        message_id: 'own-private-expired',
      })
      assert.equal(failed.ok, false)
      assert.equal(failed.status, 'failed')
      assert.equal(failed.action, 'recall')
      assert.equal(failed.chat, `private:${PEER}`)
      assert.equal(failed.reason, 'recall_window_expired')
      assert.ok(failed.ageSec >= 179)
      assert.match(failed.message, /outside the normal 2-minute self-recall window/)
      assert.match(failed.message, /not an administrator-permission error/)
      assert.equal(failed.errorCode, 'ONEBOT_ACTION_FAILED')
      assert.equal(failed.retcode, 1200)
      assert.equal(failed.wording, wording)
      assert.deepEqual(calls.map(call => call.action), ['delete_msg'])
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('qq_chat group recall keeps the own-message/admin boundary and delegates the legacy group action', async () => {
  await withTempDir(async dir => {
    const calls = []
    const runtime = makeRuntime(dir, async (action, params) => {
      calls.push({ action, params })
      if (action === 'get_group_member_info') return botMember('member')
      if (action === 'delete_msg') return null
      throw new Error(`unexpected ${action}`)
    })
    try {
      runtime.historyStore.insert({
        chatKey: `group:${GROUP_ID}`,
        messageId: 'self-group',
        chatName: '测试群',
        senderId: BOT,
        senderName: '铃',
        timeMs: Date.now() - 5_000,
        text: '自己的群消息',
        isSelf: true,
      })
      const recalled = await runChat(runtime, {
        action: 'recall',
        chat: `group:${GROUP_ID}`,
        message_id: 'self-group',
      })
      assert.equal(recalled.status, 'confirmed')
      assert.equal(recalled.chat, `group:${GROUP_ID}`)
      assert.equal(recalled.groupId, GROUP_ID)
      assert.equal(recalled.self, true)
      assert.deepEqual(calls.map(call => call.action), ['delete_msg'], 'own group message needs no admin lookup')

      calls.length = 0
      runtime.historyStore.insert({
        chatKey: `group:${GROUP_ID}`,
        messageId: 'other-group',
        chatName: '测试群',
        senderId: OTHER,
        senderName: '群友',
        timeMs: Date.now() - 5_000,
        text: '别人的群消息',
        isSelf: false,
      })
      await assert.rejects(
        runChat(runtime, { action: 'recall', chat: `group:${GROUP_ID}`, message_id: 'other-group' }),
        error => error.code === 'GROUP_ADMIN_REQUIRED'
          && error.details?.reason === 'other_message_requires_admin',
      )
      assert.deepEqual(calls.map(call => call.action), ['get_group_member_info'])
    } finally {
      runtime.historyStore?.close()
    }
  })
})
