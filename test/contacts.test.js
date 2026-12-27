import test from 'node:test'
import assert from 'node:assert/strict'

import { QQSupervisorRuntime } from '../src/runtime.js'
import { buildTools } from '../src/tools/index.js'

function makeRuntime(client) {
  const ctx = { logger: { info() {}, warn() {}, error() {} } }
  const runtime = new QQSupervisorRuntime(ctx, { cwd: process.cwd() })
  runtime.sessionId = 'supervisor-test'
  runtime.client = client
  return runtime
}

function fakeClient(responses, calls = []) {
  return {
    ready: true,
    selfId: '2723978730',
    calls,
    async call(action, params, options) {
      calls.push({ action, params, options })
      const handler = responses[action]
      if (typeof handler === 'function') return await handler(params)
      if (handler !== undefined) return handler
      throw new Error(`unexpected OneBot action ${action}`)
    },
  }
}

test('friend lookup filters, paginates and strips sensitive profile fields', async () => {
  const calls = []
  const client = fakeClient({
    get_friend_list: [
      { user_id: 10001, nickname: 'Alice', remark: '老板', phone_num: '13800000000', email: 'a@example.test', birthday_year: 1990 },
      { user_id: 10002, nickname: 'Bob', remark: '' },
      { user_id: '10003', nickname: '查理', remark: 'Alice 的朋友', phone_num: '13900000000' },
      { user_id: '', nickname: 'invalid row' },
    ],
  }, calls)
  const runtime = makeRuntime(client)
  const result = await runtime.fetchContacts('friends', { query: 'alice', limit: 1, offset: 0 })
  assert.equal(result.action, 'friends')
  assert.equal(result.query, 'alice')
  assert.equal(result.total, 2)
  assert.equal(result.limit, 1)
  assert.equal(result.offset, 0)
  assert.equal(result.hasMore, true)
  assert.equal(result.friends.length, 1)
  assert.deepEqual(result.friends[0], { userId: '10001', nickname: 'Alice', remark: '老板' })
  assert.equal(JSON.stringify(result).includes('13800000000'), false)
  assert.equal(JSON.stringify(result).includes('birthday'), false)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].action, 'get_friend_list')
  assert.deepEqual(calls[0].params, {})
  assert.ok(calls[0].options.timeoutMs >= 30_000)

  const page = await runtime.fetchContacts('friends', { query: 'alice', limit: 1, offset: 1 })
  assert.equal(page.friends[0].userId, '10003')
  assert.equal(page.hasMore, false)
})

test('group lookup filters, normalizes and paginates group rows', async () => {
  const calls = []
  const client = fakeClient({
    get_group_list: [
      { group_id: 1026597174, group_name: '绘理聊天屋', group_remark: '', member_count: 5, max_member_count: 500, group_all_shut: 0 },
      { group_id: 907416249, group_name: 'Phir集线器', group_remark: '技术群', member_count: 233, max_member_count: 2000 },
      { group_id: 123, group_name: '其它群', group_remark: '', member_count: 10, max_member_count: 200 },
    ],
  }, calls)
  const runtime = makeRuntime(client)
  const result = await runtime.fetchContacts('groups', { query: '技术', limit: 10 })
  assert.equal(result.action, 'groups')
  assert.equal(result.total, 1)
  assert.equal(result.hasMore, false)
  assert.deepEqual(result.groups, [{
    groupId: '907416249',
    groupName: 'Phir集线器',
    groupRemark: '技术群',
    memberCount: 233,
    maxMemberCount: 2000,
  }])
  assert.equal(JSON.stringify(result).includes('group_all_shut'), false)

  const page = await runtime.fetchContacts('groups', { limit: 2, offset: 1 })
  assert.equal(page.total, 3)
  assert.equal(page.hasMore, false)
  assert.equal(page.groups.length, 2)
  assert.equal(page.groups[0].groupId, '907416249')
})

test('group member lookup resolves group names and ids, filters and strips profile details', async () => {
  const calls = []
  const groupRows = [
    { group_id: 1026597174, group_name: '绘理聊天屋', group_remark: '', member_count: 5, max_member_count: 500 },
    { group_id: 907416249, group_name: 'Phir集线器', group_remark: '技术群', member_count: 233, max_member_count: 2000 },
  ]
  const memberRows = [
    { group_id: 1026597174, user_id: 10001, nickname: 'Alice', card: '管理员Alice', role: 'admin', title: '管理', age: 20, phone_num: '13800000000' },
    { group_id: 1026597174, user_id: 10002, nickname: 'Bob', card: '', role: 'member', title: '' },
    { group_id: 1026597174, user_id: 10003, nickname: '查理', card: '小查', role: 'owner', title: '群主' },
  ]
  const client = fakeClient({
    get_group_list: groupRows,
    get_group_member_list: params => {
      assert.ok(params.group_id === 1026597174 || params.group_id === 907416249)
      return memberRows
    },
  }, calls)
  const runtime = makeRuntime(client)

  const byName = await runtime.fetchContacts('group_members', { group: '绘理聊天屋', query: '管理', limit: 2 })
  assert.equal(byName.action, 'group_members')
  assert.deepEqual(byName.group, { groupId: '1026597174', groupName: '绘理聊天屋' })
  assert.equal(byName.total, 1)
  assert.equal(byName.members[0].userId, '10001')
  assert.equal(byName.members[0].card, '管理员Alice')
  assert.equal(JSON.stringify(byName).includes('13800000000'), false)
  assert.equal(JSON.stringify(byName).includes('"age"'), false)
  assert.deepEqual(calls.map(call => call.action), ['get_group_list', 'get_group_member_list'])

  const byId = await runtime.fetchContacts('group_members', { group: 'group:1026597174', query: '小查' })
  assert.equal(byId.total, 1)
  assert.equal(byId.members[0].role, 'owner')
  assert.equal(byId.members[0].card, '小查')

  const partial = await runtime.fetchContacts('group_members', { group: 'Phir' })
  assert.equal(partial.group.groupId, '907416249')
  assert.equal(partial.total, 3)

  await assert.rejects(runtime.fetchContacts('group_members', { group: '不存在的群' }), /no QQ group matched/)
})

test('ambiguous group names and unavailable OneBot connections produce clear errors', async () => {
  const client = fakeClient({
    get_group_list: [
      { group_id: 1, group_name: '同名群', group_remark: '' },
      { group_id: 2, group_name: '同名群', group_remark: '' },
    ],
  })
  const runtime = makeRuntime(client)
  await assert.rejects(runtime.fetchContacts('group_members', { group: '同名群' }), /ambiguous/)
  await assert.rejects(runtime.fetchContacts('unknown'), /action must be/)
  await assert.rejects(runtime.fetchContacts('group_members', {}), /requires group/)
  runtime.client.ready = false
  await assert.rejects(runtime.fetchContacts('friends'), /not connected/)
})

test('qq_contacts tool validates limits/groups and forwards read-only requests', async () => {
  const calls = []
  const client = fakeClient({
    get_friend_list: [{ user_id: 10001, nickname: 'Alice', remark: '' }],
    get_group_list: [{ group_id: 1026597174, group_name: '绘理聊天屋', marker: true }],
    get_group_member_list: [{ group_id: 1026597174, user_id: 10001, nickname: 'Alice', role: 'member' }],
  }, calls)
  const runtime = makeRuntime(client)
  const tool = buildTools(runtime).find(candidate => candidate.name === 'qq_contacts')
  assert.ok(tool)
  const exec = { agent: { id: 'supervisor-test' }, signal: new AbortController().signal }

  const friends = await tool.execute({ action: 'friends', query: 'ali', limit: 5 }, exec)
  assert.equal(friends.total, 1)
  assert.equal(friends.friends[0].userId, '10001')

  const groups = await tool.execute({ action: 'groups' }, exec)
  assert.equal(groups.groups[0].groupId, '1026597174')
  assert.equal('marker' in groups.groups[0], false)

  const members = await tool.execute({ action: 'group_members', group: 1026597174 }, exec)
  assert.equal(members.action, 'group_members')
  assert.equal(members.group.groupName, '绘理聊天屋')
  assert.equal(members.members[0].userId, '10001')

  await assert.rejects(tool.execute({ action: 'group_members' }, exec), /group must be a string/)
  await assert.rejects(tool.execute({ action: 'friends', limit: 501 }, exec), /limit must be between 1 and 500/)
  await assert.rejects(tool.execute({ action: 'friends' }, { agent: { id: 'another-session' } }), /only to the QQ supervisor/)
})
