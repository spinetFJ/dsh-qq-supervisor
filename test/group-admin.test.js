import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { QQHistoryStore } from '../src/history.js'
import { OWNER_QQ } from '../src/owner.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { buildTools, SUPERVISOR_TOOL_NAMES } from '../src/tools/index.js'

const BOT = '2723978730'
const GROUP_ID = '1104554062'
const OTHER = '20001'
const OWNER_PRIVATE = `<qq-message chat="private:${OWNER_QQ}" sender_id="${OWNER_QQ}" addressed="true">群管理</qq-message>`
const OWNER_GROUP_AT = `<qq-message chat="group:${GROUP_ID}" sender_id="${OWNER_QQ}" addressed="true">@总控 群管理</qq-message>`
const OTHER_PRIVATE = `<qq-message chat="private:${OTHER}" sender_id="${OTHER}" addressed="true">群管理</qq-message>`
const MIXED_DIGEST = '<qq-digest count="2">'
  + `<qq-message chat="group:${GROUP_ID}" sender_id="${OWNER_QQ}" addressed="false">甲</qq-message>`
  + `<qq-message chat="group:${GROUP_ID}" sender_id="${OTHER}" addressed="false">乙</qq-message>`
  + '</qq-digest>'
const OWNER_ONLY_DIGEST = '<qq-digest count="1">'
  + `<qq-message chat="group:${GROUP_ID}" sender_id="${OWNER_QQ}" addressed="false">甲</qq-message>`
  + '</qq-digest>'
const NON_QQ_NOTICE = '<dsh-session-completions count="1">系统通知</dsh-session-completions>'

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-group-admin-'))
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
  runtime.sessionId = 'supervisor-group-admin-test'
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

function adminTool(runtime) {
  const tool = buildTools(runtime).find(candidate => candidate.name === 'qq_group_admin')
  assert.ok(tool)
  return tool
}

function runAdmin(runtime, args) {
  return adminTool(runtime).execute(args, {
    agent: { id: runtime.sessionId },
    callId: 'group-admin-call',
    signal: new AbortController().signal,
  })
}

function botMember(overrides = {}) {
  return {
    group_id: Number(GROUP_ID),
    user_id: Number(BOT),
    nickname: '铃',
    card: '',
    role: 'admin',
    level: '5',
    title: '',
    ...overrides,
  }
}

function targetMember(overrides = {}) {
  return {
    group_id: Number(GROUP_ID),
    user_id: Number(OTHER),
    nickname: '小明',
    card: '旧名片',
    role: 'member',
    level: '2',
    title: '',
    ...overrides,
  }
}

test('qq_group_admin is registered, included in the preset allow list and requires a direct owner envelope', async () => {
  const preset = await fs.readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(preset, /^\s+- qq_group_admin$/m)
  assert.ok(SUPERVISOR_TOOL_NAMES.includes('qq_group_admin'))

  await withTempDir(async dir => {
    const calls = []
    const runtime = makeRuntime(dir, async (action, params) => {
      calls.push({ action, params })
      if (action === 'get_group_member_info') return botMember()
      if (action === 'get_group_info') return { group_id: Number(GROUP_ID), group_name: '喵喵喵', member_count: 281, max_member_count: 500, group_all_shut: 0 }
      if (action === 'get_group_at_all_remain') return { can_at_all: true, remain_at_all_count_for_group: 3, remain_at_all_count_for_uin: 7 }
      throw new Error(`unexpected ${action}`)
    })
    try {
      for (const envelope of [OTHER_PRIVATE, MIXED_DIGEST, OWNER_ONLY_DIGEST, NON_QQ_NOTICE, '']) {
        runtime.currentInboundText = envelope
        await assert.rejects(
          runAdmin(runtime, { action: 'status', group_id: GROUP_ID }),
          error => error.code === 'GROUP_ADMIN_FORBIDDEN',
        )
      }
      assert.equal(calls.length, 0, 'permissions are checked before any OneBot call')

      runtime.currentInboundText = OWNER_PRIVATE
      assert.equal((await runAdmin(runtime, { action: 'status', group_id: GROUP_ID })).canManage, true)
      runtime.currentInboundText = OWNER_GROUP_AT
      assert.equal((await runAdmin(runtime, { action: 'status', group_id: GROUP_ID })).bot.role, 'admin')
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('group-admin read actions return status, member details, mute list and notices', async () => {
  await withTempDir(async dir => {
    const calls = []
    const runtime = makeRuntime(dir, async (action, params) => {
      calls.push({ action, params })
      if (action === 'get_group_member_info') {
        return String(params.user_id) === BOT ? botMember({ title: '群宠' }) : targetMember({ role: 'admin', level: '9', title: '管理员头衔' })
      }
      if (action === 'get_group_info') return { group_id: Number(GROUP_ID), group_name: '喵喵喵', member_count: 282, max_member_count: 500, group_all_shut: 0 }
      if (action === 'get_group_at_all_remain') return { can_at_all: true, remain_at_all_count_for_group: 3, remain_at_all_count_for_uin: 7 }
      if (action === 'get_group_shut_list') return [{ user_id: Number(OTHER), nickname: '小明', shut_up_time: 1799000000 }]
      if (action === '_get_group_notice') return [{ notice_id: 'n1', sender_id: Number(OWNER_QQ), publish_time: 1799000000, message: { text: '请文明聊天' }, pinned: true }]
      throw new Error(`unexpected ${action}`)
    })
    try {
      const status = await runAdmin(runtime, { action: 'status', group_id: GROUP_ID })
      assert.equal(status.ok, true)
      assert.equal(status.group.groupId, GROUP_ID)
      assert.equal(status.group.groupName, '喵喵喵')
      assert.equal(status.group.memberCount, 282)
      assert.equal(status.bot.role, 'admin')
      assert.equal(status.bot.level, 5)
      assert.equal(status.bot.title, '群宠')
      assert.equal(status.canManage, true)
      assert.deepEqual(status.atAllRemain, { canAtAll: true, remainForGroup: 3, remainForUser: 7 })

      const info = await runAdmin(runtime, { action: 'member_info', group_id: GROUP_ID, user_id: OTHER })
      assert.equal(info.member.userId, OTHER)
      assert.equal(info.member.role, 'admin')
      assert.equal(info.member.level, 9)
      assert.equal(info.member.title, '管理员头衔')

      const shut = await runAdmin(runtime, { action: 'shut_list', group_id: GROUP_ID })
      assert.deepEqual(shut.members, [{ userId: OTHER, nickname: '小明', shutUpTime: 1799000000 }])

      const notices = await runAdmin(runtime, { action: 'notices', group_id: GROUP_ID })
      assert.equal(notices.notices.length, 1)
      assert.equal(notices.notices[0].noticeId, 'n1')
      assert.equal(notices.notices[0].text, '请文明聊天')
      assert.equal(notices.notices[0].pinned, true)
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('destructive kick and whole-ban require confirmation, non-admin bots are stopped and all mutations are audited', async () => {
  await withTempDir(async dir => {
    let botRole = 'admin'
    const calls = []
    const runtime = makeRuntime(dir, async (action, params) => {
      calls.push({ action, params })
      if (action === 'get_group_member_info') return botMember({ role: botRole })
      throw new Error(`unexpected ${action}`)
    })
    try {
      const kickPreview = await runAdmin(runtime, { action: 'kick', group_id: GROUP_ID, user_id: OTHER })
      assert.equal(kickPreview.status, 'confirmation_required')
      assert.equal(calls.length, 0, 'a destructive preview must not call OneBot')

      const banPreview = await runAdmin(runtime, { action: 'whole_ban', group_id: GROUP_ID, enable: true })
      assert.equal(banPreview.status, 'confirmation_required')
      assert.equal(calls.length, 0)

      botRole = 'member'
      await assert.rejects(
        runAdmin(runtime, { action: 'mute', group_id: GROUP_ID, user_id: OTHER, duration: 60 }),
        error => error.code === 'GROUP_ADMIN_REQUIRED' && /role=member/.test(error.message),
      )
      assert.deepEqual(calls.map(call => call.action), ['get_group_member_info'])
    } finally {
      runtime.historyStore?.close()
    }
    const audit = (await fs.readFile(path.join(dir, 'group-admin-audit.jsonl'), 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line))
    assert.ok(audit.some(entry => entry.action === 'kick' && entry.status === 'confirmation_required' && entry.userId === OTHER))
    assert.ok(audit.some(entry => entry.action === 'whole_ban' && entry.status === 'confirmation_required' && entry.enable === true))
  })
})

test('mute/unmute, kick, whole-ban, card, announcement and recall call the right APIs and verify state', async () => {
  await withTempDir(async dir => {
    const calls = []
    const state = {
      botRole: 'admin',
      muted: new Set(),
      wholeBan: false,
      target: targetMember(),
      kicked: false,
      deleted: false,
      notices: [],
    }
    const runtime = makeRuntime(dir, async (action, params) => {
      calls.push({ action, params })
      if (action === 'get_group_member_info') {
        if (String(params.user_id) === BOT) return botMember({ role: state.botRole })
        if (state.kicked) throw new Error('member not found')
        return { ...state.target }
      }
      if (action === 'set_group_ban') {
        if (params.duration === 0) state.muted.delete(String(params.user_id))
        else state.muted.add(String(params.user_id))
        return null
      }
      if (action === 'get_group_shut_list') {
        return [...state.muted].map(userId => ({ user_id: Number(userId), nickname: '小明', shut_up_time: 1799000000 }))
      }
      if (action === 'set_group_kick') {
        state.kicked = true
        return null
      }
      if (action === 'get_group_info') return { group_id: Number(GROUP_ID), group_name: '喵喵喵', member_count: 282, group_all_shut: state.wholeBan ? -1 : 0 }
      if (action === 'set_group_whole_ban') {
        state.wholeBan = params.enable !== false
        return null
      }
      if (action === 'set_group_card') {
        state.target.card = params.card
        return null
      }
      if (action === '_send_group_notice') {
        state.notices.push(params)
        return null
      }
      if (action === 'get_msg') return { message_id: params.message_id, message_type: 'group', group_id: Number(GROUP_ID), message: '要撤回的话' }
      if (action === 'delete_msg') {
        state.deleted = true
        return null
      }
      throw new Error(`unexpected ${action}`)
    })
    try {
      const muted = await runAdmin(runtime, { action: 'mute', group_id: GROUP_ID, user_id: OTHER, duration: 60 })
      assert.equal(muted.status, 'confirmed')
      assert.equal(muted.verified, true)
      const banCall = calls.find(call => call.action === 'set_group_ban')
      assert.deepEqual(banCall.params, { group_id: Number(GROUP_ID), user_id: Number(OTHER), duration: 60 })

      const unmuted = await runAdmin(runtime, { action: 'mute', group_id: GROUP_ID, user_id: OTHER, duration: 0 })
      assert.equal(unmuted.status, 'confirmed')
      assert.equal(unmuted.verified, true)

      const card = await runAdmin(runtime, { action: 'set_card', group_id: GROUP_ID, user_id: OTHER, card: '新名片' })
      assert.equal(card.status, 'confirmed')
      assert.equal(card.verified, true)
      assert.equal(card.observedCard, '新名片')

      const notice = await runAdmin(runtime, { action: 'announce', group_id: GROUP_ID, content: '请文明聊天', pinned: true })
      assert.equal(notice.status, 'confirmed')
      assert.equal(notice.pinned, true)
      const sentNotice = calls.find(call => call.action === '_send_group_notice')
      assert.equal(sentNotice.params.content, '请文明聊天')
      assert.equal(sentNotice.params.pinned, 1)
      assert.equal(sentNotice.params.confirm_required, 1)

      const recalled = await runAdmin(runtime, { action: 'recall', group_id: GROUP_ID, message_id: 123456 })
      assert.equal(recalled.status, 'confirmed')
      assert.equal(recalled.messageId, '123456')
      assert.equal(state.deleted, true)
      const getMsg = calls.find(call => call.action === 'get_msg')
      assert.deepEqual(getMsg.params, { message_id: '123456' })

      const kick = await runAdmin(runtime, { action: 'kick', group_id: GROUP_ID, user_id: OTHER, confirm: true, reject_add_request: true })
      assert.equal(kick.status, 'confirmed')
      const kickCall = calls.find(call => call.action === 'set_group_kick')
      assert.deepEqual(kickCall.params, { group_id: Number(GROUP_ID), user_id: Number(OTHER), reject_add_request: true })

      const banned = await runAdmin(runtime, { action: 'whole_ban', group_id: GROUP_ID, enable: true, confirm: true })
      assert.equal(banned.status, 'confirmed')
      assert.equal(banned.verified, true)
      const unbanned = await runAdmin(runtime, { action: 'whole_ban', group_id: GROUP_ID, enable: false })
      assert.equal(unbanned.status, 'confirmed')
      assert.equal(unbanned.verified, true)

      const audit = (await fs.readFile(path.join(dir, 'group-admin-audit.jsonl'), 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line))
      assert.ok(audit.some(entry => entry.action === 'kick' && entry.status === 'confirmed' && entry.userId === OTHER))
      assert.ok(audit.some(entry => entry.action === 'whole_ban' && entry.status === 'confirmed' && entry.enable === true))
      assert.ok(audit.some(entry => entry.action === 'announce' && entry.contentChars === 5))
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('set_title verifies via no-cache readback, reports unverified titles, and surfaces real NapCat errors', async () => {
  await withTempDir(async dir => {
    let applyTitle = true
    const calls = []
    const state = { title: '' }
    const runtime = makeRuntime(dir, async (action, params) => {
      calls.push({ action, params })
      if (action === 'get_group_member_info') {
        return String(params.user_id) === BOT ? botMember() : targetMember({ title: state.title })
      }
      if (action === 'set_group_special_title') {
        if (applyTitle) state.title = params.special_title
        return null
      }
      if (action === 'set_group_ban') {
        const error = new Error('cannot ban admin')
        error.code = 'ONEBOT_ACTION_FAILED'
        error.details = { retcode: 1200, wording: 'cannot ban admin' }
        throw error
      }
      throw new Error(`unexpected ${action}`)
    })
    try {
      const ok = await runAdmin(runtime, { action: 'set_title', group_id: GROUP_ID, user_id: OTHER, title: '喵喵队员' })
      assert.equal(ok.status, 'confirmed')
      assert.equal(ok.applied, true)
      assert.equal(ok.titleBefore, '')
      assert.equal(ok.titleAfter, '喵喵队员')
      assert.equal(ok.verified, true)
      const setCall = calls.find(call => call.action === 'set_group_special_title')
      assert.deepEqual(setCall.params, { group_id: Number(GROUP_ID), user_id: Number(OTHER), special_title: '喵喵队员' })

      applyTitle = false
      state.title = ''
      const unverified = await runAdmin(runtime, { action: 'set_title', group_id: GROUP_ID, user_id: OTHER, title: '不会生效' })
      assert.equal(unverified.ok, true)
      assert.equal(unverified.status, 'unverified')
      assert.equal(unverified.applied, false)
      assert.equal(unverified.verified, false)
      assert.equal(unverified.attempts, 3)
      assert.match(unverified.note, /NapCat returned success/)
      assert.match(unverified.note, /no_cache=true/)
      assert.match(unverified.note, /not proof of a QQNT-version limitation/)

      const failed = await runAdmin(runtime, { action: 'mute', group_id: GROUP_ID, user_id: OTHER, duration: 30 })
      assert.equal(failed.ok, false)
      assert.equal(failed.status, 'failed')
      assert.equal(failed.error, 'cannot ban admin')
      assert.equal(failed.errorCode, 'ONEBOT_ACTION_FAILED')
      assert.equal(failed.onebotAction, 'set_group_ban')
      assert.equal(failed.retcode, 1200)
      assert.equal(failed.wording, 'cannot ban admin')
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('recall of the bot own archived message works for an ordinary member without an admin lookup', async () => {
  await withTempDir(async dir => {
    const calls = []
    const runtime = makeRuntime(dir, async (action, params) => {
      calls.push({ action, params })
      if (action === 'delete_msg') return null
      throw new Error(`unexpected ${action}`)
    })
    try {
      runtime.historyStore.insert({
        chatKey: `group:${GROUP_ID}`,
        messageId: 'self-archived',
        chatName: '测试群',
        senderId: BOT,
        senderName: '铃',
        timeMs: Date.now() - 5_000,
        text: '自己发的测试消息',
        isSelf: true,
      })
      const recalled = await runAdmin(runtime, { action: 'recall', group_id: GROUP_ID, message_id: 'self-archived' })
      assert.equal(recalled.ok, true)
      assert.equal(recalled.status, 'confirmed')
      assert.equal(recalled.self, true)
      assert.deepEqual(calls.map(call => call.action), ['delete_msg'], 'ordinary own-message recall must not call get_group_member_info')
      assert.deepEqual(calls[0].params, { message_id: 'self-archived' })
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('recall of a bot message verified through get_msg also skips the admin requirement', async () => {
  await withTempDir(async dir => {
    const calls = []
    const runtime = makeRuntime(dir, async (action, params) => {
      calls.push({ action, params })
      if (action === 'get_msg') {
        return {
          message_id: 'self-from-onebot',
          message_type: 'group',
          group_id: Number(GROUP_ID),
          user_id: Number(BOT),
          self_id: Number(BOT),
          post_type: 'message_sent',
          message_sent_type: 'self',
          time: Math.floor(Date.now() / 1000),
          sender: { user_id: Number(BOT) },
        }
      }
      if (action === 'delete_msg') return null
      throw new Error(`unexpected ${action}`)
    })
    try {
      const recalled = await runAdmin(runtime, { action: 'recall', group_id: GROUP_ID, message_id: 'self-from-onebot' })
      assert.equal(recalled.status, 'confirmed')
      assert.equal(recalled.self, true)
      assert.deepEqual(calls.map(call => call.action), ['get_msg', 'delete_msg'])
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('recall of another member message still requires admin and has a clear permission error', async () => {
  await withTempDir(async dir => {
    const calls = []
    const runtime = makeRuntime(dir, async (action, params) => {
      calls.push({ action, params })
      if (action === 'get_group_member_info') return botMember({ role: 'member', level: '4' })
      throw new Error(`unexpected ${action}`)
    })
    try {
      runtime.historyStore.insert({
        chatKey: `group:${GROUP_ID}`,
        messageId: 'other-member-message',
        chatName: '测试群',
        senderId: OTHER,
        senderName: '群友',
        timeMs: Date.now() - 5_000,
        text: '别人的消息',
        isSelf: false,
      })
      await assert.rejects(
        runAdmin(runtime, { action: 'recall', group_id: GROUP_ID, message_id: 'other-member-message' }),
        error => error.code === 'GROUP_ADMIN_REQUIRED'
          && /recalling another member's message/i.test(error.message)
          && /Recalling the bot's own message does not require admin/i.test(error.message)
          && error.details?.reason === 'other_message_requires_admin',
      )
      assert.deepEqual(calls.map(call => call.action), ['get_group_member_info'], 'no delete_msg for another member message as a non-admin')
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('an unowned or unknown message fails closed and still requires admin', async () => {
  await withTempDir(async dir => {
    const calls = []
    const runtime = makeRuntime(dir, async (action, params) => {
      calls.push({ action, params })
      if (action === 'get_msg') return { message_id: 'unknown-owner', group_id: Number(GROUP_ID), message_type: 'group' }
      if (action === 'get_group_member_info') return botMember({ role: 'member', level: '4' })
      throw new Error(`unexpected ${action}`)
    })
    try {
      await assert.rejects(
        runAdmin(runtime, { action: 'recall', group_id: GROUP_ID, message_id: 'unknown-owner' }),
        error => error.code === 'GROUP_ADMIN_REQUIRED' && /not proven to be its own/i.test(error.message),
      )
      assert.deepEqual(calls.map(call => call.action), ['get_msg', 'get_group_member_info'])
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('recall of an expired bot own message reports the recall time window instead of an administrator error', async () => {
  await withTempDir(async dir => {
    const calls = []
    const wording = 'Timeout: NTEvent serviceAndMethod:NodeIKernelMsgService/recallMsg ListenerName:NodeIKernelMsgListener/onMsgInfoListUpdate EventRet:{"result":7}'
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
        chatKey: `group:${GROUP_ID}`,
        messageId: 'own-expired',
        chatName: '测试群',
        senderId: BOT,
        senderName: '铃',
        timeMs: Date.now() - 180_000,
        text: '过期但自己发的消息',
        isSelf: true,
      })
      const failed = await runAdmin(runtime, { action: 'recall', group_id: GROUP_ID, message_id: 'own-expired' })
      assert.equal(failed.ok, false)
      assert.equal(failed.status, 'failed')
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

test('a failed recall of a recent bot own message is not mislabeled as a permission problem', async () => {
  await withTempDir(async dir => {
    const runtime = makeRuntime(dir, async (action) => {
      if (action === 'delete_msg') {
        const error = new Error('Recall failed')
        error.code = 'ONEBOT_ACTION_FAILED'
        error.details = { retcode: 1200, wording: 'Recall failed' }
        throw error
      }
      throw new Error(`unexpected ${action}`)
    })
    try {
      runtime.historyStore.insert({
        chatKey: `group:${GROUP_ID}`,
        messageId: 'own-recent-failure',
        senderId: BOT,
        senderName: '铃',
        timeMs: Date.now() - 5_000,
        text: '近期自己发的消息',
        isSelf: true,
      })
      const failed = await runAdmin(runtime, { action: 'recall', group_id: GROUP_ID, message_id: 'own-recent-failure' })
      assert.equal(failed.ok, false)
      assert.equal(failed.reason, 'recall_failed')
      assert.match(failed.message, /not an administrator-permission error/)
      assert.equal(failed.retcode, 1200)
      assert.equal(failed.wording, 'Recall failed')
    } finally {
      runtime.historyStore?.close()
    }
  })
})
