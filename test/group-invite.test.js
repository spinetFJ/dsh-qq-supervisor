import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  describeGroupInviteAutoResult,
  parseGroupInviteCard,
  parseGroupInviteUrl,
} from '../src/group-invite.js'
import { QQHistoryStore } from '../src/history.js'
import { OWNER_QQ } from '../src/owner.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { BUFFER_KEY, INBOX_KEY, META_KEY } from '../src/state.js'
import { buildTools } from '../src/tools/index.js'

const SELF = '2723978730'
const OTHER = '20001'
const GROUP = '934084340'
const GROUP_NAME = '测试邀请群'
const FLAG = '1798108717541013'
const JUMP_URL = `mqqapi://group/invite_join?groupcode=${GROUP}&msgseq=${FLAG}&groupname=${encodeURIComponent(GROUP_NAME)}&senderuin=${OWNER_QQ}&receiveruin=${SELF}`
const OWNER_ENVELOPE = `<qq-message chat="private:${OWNER_QQ}" sender_id="${OWNER_QQ}" addressed="true">请接受群邀请</qq-message>`
const OTHER_ENVELOPE = `<qq-message chat="private:${OTHER}" sender_id="${OTHER}" addressed="true">我也要进群</qq-message>`
const MIXED_DIGEST = '<qq-digest count="2">'
  + `<qq-message chat="group:900" sender_id="${OWNER_QQ}" addressed="true">@总控 看这张卡片</qq-message>`
  + `<qq-message chat="group:900" sender_id="${OTHER}" addressed="false">路过</qq-message>`
  + '</qq-digest>'
const OWNER_ONLY_DIGEST = '<qq-digest count="1">'
  + `<qq-message chat="group:900" sender_id="${OWNER_QQ}" addressed="false">主人没 @ 总控的摘要</qq-message>`
  + '</qq-digest>'
const NON_QQ_NOTICE = '<dsh-session-completions count="1">系统通知</dsh-session-completions>'

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-group-invite-'))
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

function groupRow() {
  return { group_id: Number(GROUP), group_name: GROUP_NAME, member_count: 282, max_member_count: 500 }
}

function otherGroupRow() {
  return { group_id: 900, group_name: '别的群', member_count: 10, max_member_count: 500 }
}

function makeRuntime(dir, { call, autoAcceptGroupInvites } = {}) {
  const runtime = new QQSupervisorRuntime(
    { logger: { info() {}, warn() {}, error() {} } },
    {
      cwd: dir,
      historyFile: path.join(dir, 'history.sqlite'),
      mediaDownload: false,
      ...(autoAcceptGroupInvites === undefined ? {} : { autoAcceptGroupInvites }),
      autoAcceptGroupInvites: autoAcceptGroupInvites ?? true,
    },
  )
  runtime.started = true
  runtime.stopping = false
  runtime.sessionId = 'supervisor-invite-test'
  runtime.domain = fakeDomain()
  runtime.client = {
    selfId: SELF,
    selfName: '铃',
    ready: true,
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

function inboxOf(runtime) {
  return runtime.domain.table('inbox').get(INBOX_KEY)?.items ?? []
}

function cardObject(overrides = {}) {
  return {
    app: 'com.tencent.tuwen.lua',
    bizsrc: 'qun.invite',
    prompt: '邀请你加入群聊',
    jumpUrl: JUMP_URL,
    ...overrides,
  }
}

function inviteMessage(overrides = {}) {
  return {
    post_type: 'message',
    message_type: 'private',
    self_id: Number(SELF),
    user_id: Number(OWNER_QQ),
    message_id: 'invite-card-1',
    time: 1_798_108_717,
    message: [{ type: 'json', data: { data: JSON.stringify(cardObject()) } }],
    sender: { user_id: Number(OWNER_QQ), nickname: '主人' },
    ...overrides,
  }
}

function toolOf(runtime) {
  const tool = buildTools(runtime).find(candidate => candidate.name === 'qq_chat')
  assert.ok(tool)
  return tool
}

function inviteTool(runtime, args) {
  return toolOf(runtime).execute(args, {
    agent: { id: runtime.sessionId },
    callId: 'group-invite-call',
    signal: new AbortController().signal,
  })
}

test('qun.invite json/xml cards yield groupcode, msgseq flag and groupname; plain text is ignored', () => {
  const parsed = parseGroupInviteCard({
    post_type: 'message',
    message: [{ type: 'json', data: { data: JSON.stringify(cardObject()) } }],
  })
  assert.deepEqual(parsed, {
    groupId: GROUP,
    flag: FLAG,
    groupName: GROUP_NAME,
    jumpUrl: JUMP_URL,
  })

  const nested = parseGroupInviteCard({
    post_type: 'message',
    message: [{
      type: 'json',
      data: {
        data: JSON.stringify({
          app: 'com.tencent.tuwen.lua',
          meta: { detail_1: { bizsrc: 'qun.invite', jumpUrl: JUMP_URL.replaceAll('&', '&amp;') } },
        }),
      },
    }],
  })
  assert.equal(nested.groupId, GROUP)
  assert.equal(nested.flag, FLAG)
  assert.equal(nested.groupName, GROUP_NAME)

  const xml = parseGroupInviteCard({
    post_type: 'message',
    message: [{
      type: 'xml',
      data: {
        data: `<msg app="com.tencent.tuwen.lua" bizsrc="qun.invite" url="${JUMP_URL.replaceAll('&', '&amp;')}">邀请你加入群聊</msg>`,
      },
    }],
  })
  assert.equal(xml.groupId, GROUP)
  assert.equal(xml.flag, FLAG)
  assert.equal(xml.groupName, GROUP_NAME)

  assert.equal(parseGroupInviteCard({
    post_type: 'message',
    message: [{ type: 'text', data: { text: `邀请你加入群聊 ${JUMP_URL}` } }],
  }), null)
  assert.equal(parseGroupInviteCard({
    post_type: 'message',
    message: [{ type: 'json', data: { data: JSON.stringify({ app: 'other.app', jumpUrl: 'mqqapi://group/other?groupcode=1&msgseq=2' }) } }],
  }), null)
  assert.equal(parseGroupInviteUrl(JUMP_URL.replace(`&msgseq=${FLAG}`, '')), null)
  assert.equal(parseGroupInviteUrl(JUMP_URL.replace('mqqapi://group/invite_join', 'mqqapi://group/other')), null)

  const successText = describeGroupInviteAutoResult(parsed, {
    status: 'confirmed',
    joined: true,
    group: { groupId: GROUP, groupName: GROUP_NAME },
  })
  assert.match(successText, /已自动接受群「测试邀请群」\(934084340\)的邀请并加入该群/)
  const alreadyText = describeGroupInviteAutoResult(parsed, {
    status: 'confirmed',
    alreadyMember: true,
    joined: true,
    group: { groupId: GROUP, groupName: GROUP_NAME },
  })
  assert.match(alreadyText, /已经在群「测试邀请群」\(934084340\)中/)
})

test('an owner private invite card auto-accepts, enriches the message and is deduplicated by message id', async () => {
  await withTempDir(async dir => {
    let joined = false
    const calls = []
    const runtime = makeRuntime(dir, {
      call: async (action, params) => {
        calls.push({ action, params })
        if (action === 'get_group_list') return joined ? [otherGroupRow(), groupRow()] : [otherGroupRow()]
        if (action === 'set_group_add_request') {
          joined = true
          return null
        }
        throw new Error(`unexpected action ${action}`)
      },
    })
    try {
      await seed(runtime)
      await runtime.handleOneBotEvent(inviteMessage())
      assert.deepEqual(calls.map(call => call.action), ['get_group_list', 'set_group_add_request', 'get_group_list'])
      assert.deepEqual(calls[1].params, { flag: FLAG, sub_type: 'invite', approve: true })
      const inbox = inboxOf(runtime)
      assert.equal(inbox.length, 1)
      assert.equal(inbox[0].kind, 'immediate')
      assert.equal(inbox[0].interrupt, true)
      assert.match(inbox[0].text, /\[卡片\]/)
      assert.match(inbox[0].text, /\[群邀请卡片\] 群「测试邀请群」\(934084340\)；msgseq\/flag=1798108717541013。/)
      assert.match(inbox[0].text, /\[群邀请自动处理\] 已自动接受群「测试邀请群」\(934084340\)的邀请并加入该群/)
      assert.equal(runtime.pumpCalls, 1)

      const archived = runtime.historyStore.search({ query: '群邀请自动处理' })
      assert.equal(archived.total, 1)
      assert.equal(archived.messages[0].isSelf, false)
      assert.match(archived.messages[0].text, /已自动接受群「测试邀请群」/)

      await runtime.handleOneBotEvent(inviteMessage())
      assert.equal(inboxOf(runtime).length, 1)
      assert.equal(calls.length, 3, 'redelivery is dropped by the seen message id before auto-accept')
      assert.equal(runtime.pumpCalls, 1)
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('auto-accept is limited to owner private or owner addressed cards and can be disabled', async () => {
  await withTempDir(async dir => {
    let joined = false
    const calls = []
    const call = async (action, params) => {
      calls.push({ action, params })
      if (action === 'get_group_list') return joined ? [otherGroupRow(), groupRow()] : [otherGroupRow()]
      if (action === 'set_group_add_request') {
        joined = true
        return null
      }
      throw new Error(`unexpected action ${action}`)
    }
    const runtime = makeRuntime(dir, { call })
    try {
      await seed(runtime)
      await runtime.handleOneBotEvent(inviteMessage({
        user_id: Number(OTHER),
        message_id: 'non-owner-card',
        sender: { user_id: Number(OTHER), nickname: '别人' },
      }))
      assert.equal(calls.length, 0)
      assert.equal(inboxOf(runtime).length, 1)
      assert.match(inboxOf(runtime)[0].text, /^<qq-message chat="private:20001".* sender_id="20001".* addressed="true">\n\[卡片\]\n<\/qq-message>$/)

      const ownerGroupNoAt = inviteMessage({
        message_type: 'group',
        group_id: 900,
        group_name: '转发卡片所在的群',
        message_id: 'owner-group-no-at',
        message: [{ type: 'json', data: { data: JSON.stringify(cardObject()) } }],
      })
      await runtime.handleOneBotEvent(ownerGroupNoAt)
      assert.equal(calls.length, 0, 'an unaddressed group card is only buffered, not auto-accepted')
      assert.equal(inboxOf(runtime).length, 1)

      const ownerGroupAt = inviteMessage({
        message_type: 'group',
        group_id: 900,
        group_name: '转发卡片所在的群',
        message_id: 'owner-group-at',
        message: [
          { type: 'at', data: { qq: SELF } },
          { type: 'json', data: { data: JSON.stringify(cardObject()) } },
        ],
      })
      await runtime.handleOneBotEvent(ownerGroupAt)
      assert.equal(calls.length, 3, 'owner @ card is accepted after a before/after group-list check')
      assert.equal(inboxOf(runtime).length, 2)
      assert.match(inboxOf(runtime)[1].text, /已自动接受群「测试邀请群」/)
    } finally {
      runtime.historyStore?.close()
    }

    const disabledCalls = []
    const disabledDir = path.join(dir, 'disabled')
    await fs.mkdir(disabledDir)
    const disabled = makeRuntime(disabledDir, {
      autoAcceptGroupInvites: false,
      call: async (action, params) => {
        disabledCalls.push({ action, params })
        if (action === 'get_group_list') return [otherGroupRow()]
        if (action === 'set_group_add_request') return null
        throw new Error(`unexpected action ${action}`)
      },
    })
    try {
      await seed(disabled)
      await disabled.handleOneBotEvent(inviteMessage())
      assert.equal(disabledCalls.length, 0)
      assert.equal(inboxOf(disabled).length, 1)
      assert.doesNotMatch(inboxOf(disabled)[0].text, /群邀请自动处理/)
      assert.equal(disabled.historyStore.search({ query: '群邀请自动处理' }).total, 0)
    } finally {
      disabled.historyStore?.close()
    }
  })
})

test('owner-only qq_chat accept_group_invite accepts, reports the group, skips duplicate joins and rejects non-owners', async () => {
  await withTempDir(async dir => {
    let joined = false
    const calls = []
    const runtime = makeRuntime(dir, {
      call: async (action, params) => {
        calls.push({ action, params })
        if (action === 'get_group_list') return joined ? [otherGroupRow(), groupRow()] : [otherGroupRow()]
        if (action === 'set_group_add_request') {
          joined = true
          return null
        }
        throw new Error(`unexpected action ${action}`)
      },
    })
    try {
      await seed(runtime)
      const tool = toolOf(runtime)
      assert.ok(tool.parameters.properties.action.enum.includes('accept_group_invite'))
      assert.ok(tool.parameters.properties.flag)
      assert.ok(tool.parameters.properties.group_id)
      const forbiddenBefore = calls.length
      for (const envelope of [OTHER_ENVELOPE, MIXED_DIGEST, OWNER_ONLY_DIGEST, NON_QQ_NOTICE, '']) {
        runtime.currentInboundText = envelope
        await assert.rejects(
          inviteTool(runtime, { action: 'accept_group_invite', flag: FLAG, group_id: GROUP }),
          error => error.code === 'GROUP_INVITE_FORBIDDEN',
        )
      }
      assert.equal(calls.length, forbiddenBefore, 'permission is checked before any OneBot action')

      runtime.currentInboundText = OWNER_ENVELOPE
      const accepted = await inviteTool(runtime, { action: 'accept_group_invite', flag: FLAG, group_id: GROUP })
      assert.equal(accepted.status, 'confirmed')
      assert.equal(accepted.accepted, true)
      assert.equal(accepted.alreadyMember, false)
      assert.equal(accepted.joined, true)
      assert.equal(accepted.group.groupId, GROUP)
      assert.equal(accepted.group.groupName, GROUP_NAME)
      assert.equal(accepted.group.memberCount, 282)
      assert.deepEqual(calls.map(call => call.action), ['get_group_list', 'set_group_add_request', 'get_group_list'])
      assert.deepEqual(calls[1].params, { flag: FLAG, sub_type: 'invite', approve: true })

      const beforeSecond = calls.length
      const again = await inviteTool(runtime, { action: 'accept_group_invite', flag: FLAG, group_id: GROUP })
      assert.equal(again.status, 'confirmed')
      assert.equal(again.accepted, false)
      assert.equal(again.alreadyMember, true)
      assert.equal(again.joined, true)
      assert.equal(again.group.groupId, GROUP)
      assert.deepEqual(calls.slice(beforeSecond).map(call => call.action), ['get_group_list'])

      await assert.rejects(
        inviteTool(runtime, { action: 'accept_group_invite' }),
        /flag is required/,
      )
      runtime.currentInboundText = `<qq-message chat="group:900" sender_id="${OWNER_QQ}" addressed="true">@总控 接受</qq-message>`
      const groupOwner = await inviteTool(runtime, { action: 'accept_group_invite', flag: 'flag-owner-group', group_id: GROUP })
      assert.equal(groupOwner.status, 'confirmed')
      assert.equal(groupOwner.alreadyMember, true)
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('accept_group_invite supports flag-only calls, verifies newly added groups and reports failed/timeout results', async () => {
  await withTempDir(async dir => {
    let joined = false
    let mode = 'ok'
    const runtime = makeRuntime(dir, {
      call: async (action) => {
        if (action === 'get_group_list') return joined ? [otherGroupRow(), groupRow()] : [otherGroupRow()]
        if (action === 'set_group_add_request') {
          if (mode === 'fail') {
            const error = new Error('the invitation has expired')
            error.code = 'ONEBOT_ACTION_FAILED'
            throw error
          }
          if (mode === 'timeout') {
            const error = new Error('OneBot action set_group_add_request timed out')
            error.code = 'ONEBOT_TIMEOUT'
            throw error
          }
          joined = true
          return null
        }
        throw new Error(`unexpected action ${action}`)
      },
    })
    try {
      await seed(runtime)
      runtime.currentInboundText = OWNER_ENVELOPE

      mode = 'fail'
      const failed = await inviteTool(runtime, { action: 'accept_group_invite', flag: 'expired-flag', group_id: GROUP })
      assert.equal(failed.status, 'failed')
      assert.equal(failed.accepted, false)
      assert.equal(failed.alreadyMember, false)
      assert.match(failed.error, /expired/)
      assert.equal(failed.group.groupId, GROUP)

      mode = 'ok'
      const flagOnly = await inviteTool(runtime, { action: 'accept_group_invite', flag: FLAG })
      assert.equal(flagOnly.status, 'confirmed')
      assert.equal(flagOnly.accepted, true)
      assert.equal(flagOnly.joined, true)
      assert.equal(flagOnly.group.groupId, GROUP, 'a flag-only call identifies the newly joined group from the before/after diff')
      assert.equal(flagOnly.group.groupName, GROUP_NAME)

      joined = false
      mode = 'timeout'
      const uncertain = await inviteTool(runtime, { action: 'accept_group_invite', flag: 'timeout-flag', group_id: GROUP })
      assert.equal(uncertain.status, 'uncertain')
      assert.equal('accepted' in uncertain, false)
      assert.equal(uncertain.joined, false)
      assert.match(uncertain.error, /timed out/)
    } finally {
      runtime.historyStore?.close()
    }
  })
})
