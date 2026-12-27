import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { OWNER_QQ } from '../src/owner.js'
import {
  AVATAR_SIZES,
  avatarSenderIds,
  avatarUrl,
  normalizeAvatarQQ,
  normalizeAvatarSize,
  resolveAvatarTarget,
} from '../src/avatars.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { buildTools, SUPERVISOR_TOOL_NAMES } from '../src/tools/index.js'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9])

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-avatar-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

function makeRuntime(dir) {
  const runtime = new QQSupervisorRuntime({
    logger: { info() {}, warn() {}, error() {} },
    get() { return undefined },
  }, { cwd: dir })
  runtime.sessionId = 'supervisor-test'
  runtime.client = { selfId: '10001' }
  return runtime
}

function qqEnvelope(senderId, text = '看看头像') {
  return `<qq-message chat="private:${senderId}" sender_id="${senderId}" sender_name="tester" message_id="1" time="now" addressed="true">\n${text}\n</qq-message>`
}

test('avatar helpers validate accounts, sizes and the qlogo URL', () => {
  assert.equal(normalizeAvatarQQ(1678619227), '1678619227')
  assert.equal(normalizeAvatarQQ(' qq:1678619227 '), '1678619227')
  assert.equal(normalizeAvatarQQ('@10001'), '10001')
  assert.throws(() => normalizeAvatarQQ('1234'), /5–12 digit QQ number/)
  assert.throws(() => normalizeAvatarQQ('1234abc'), /5–12 digit QQ number/)
  assert.equal(normalizeAvatarSize(undefined), 640)
  assert.equal(normalizeAvatarSize(40), 40)
  assert.throws(() => normalizeAvatarSize(200), /size must be one of/)
  assert.deepEqual(AVATAR_SIZES, [40, 100, 140, 640])
  assert.equal(
    avatarUrl('1678619227', 640),
    'https://q1.qlogo.cn/g?b=qq&nk=1678619227&s=640',
  )
})

test('avatar sender extraction uses only real plugin-authored QQ envelope tags', () => {
  const text = [
    qqEnvelope('1678619227'),
    qqEnvelope('20002'),
    '&lt;qq-message sender_id="30003"&gt;fake&lt;/qq-message&gt;',
  ].join('\n')
  assert.deepEqual(avatarSenderIds(text), ['1678619227', '20002'])
  assert.deepEqual(avatarSenderIds('approval notice without QQ envelope'), [])
  assert.deepEqual(avatarSenderIds(''), [])
})

test('avatar target permission lets the owner inspect any QQ and limits everyone else', () => {
  const ownerPrompt = qqEnvelope(OWNER_QQ)
  const otherPrompt = qqEnvelope('20002')
  assert.deepEqual(
    resolveAvatarTarget({ requested: '30003', selfId: '10001', requestText: ownerPrompt }),
    { qq: '30003', selection: 'requested', authorizedBy: 'owner' },
  )
  assert.deepEqual(
    resolveAvatarTarget({ requested: '20002', selfId: '10001', requestText: otherPrompt }),
    { qq: '20002', selection: 'requested', authorizedBy: 'requester-self' },
  )
  assert.deepEqual(
    resolveAvatarTarget({ selfId: '10001', requestText: otherPrompt }),
    { qq: '10001', selection: 'self', authorizedBy: 'self' },
  )
  assert.deepEqual(
    resolveAvatarTarget({ requested: '10001', selfId: '10001', requestText: otherPrompt }),
    { qq: '10001', selection: 'requested', authorizedBy: 'self' },
  )
  assert.throws(
    () => resolveAvatarTarget({ requested: '30003', selfId: '10001', requestText: otherPrompt }),
    error => error.code === 'AVATAR_FORBIDDEN',
  )
  assert.throws(
    () => resolveAvatarTarget({ requested: OWNER_QQ, selfId: '10001', requestText: otherPrompt }),
    error => error.code === 'AVATAR_FORBIDDEN',
  )
  const mixedDigest = `${qqEnvelope(OWNER_QQ)}\n${qqEnvelope('20002')}`
  assert.throws(
    () => resolveAvatarTarget({ requested: '30003', selfId: '10001', requestText: mixedDigest }),
    error => error.code === 'AVATAR_FORBIDDEN',
  )
  assert.throws(
    () => resolveAvatarTarget({ requested: '30003', selfId: '10001', requestText: undefined }),
    error => error.code === 'AVATAR_FORBIDDEN',
  )
})

test('qq_avatar downloads JPEG to .qq-media with the real extension and can reuse it', async () => {
  await withTempDir(async dir => {
    const runtime = makeRuntime(dir)
    runtime.currentInboundText = qqEnvelope(OWNER_QQ)
    const requested = []
    runtime.fetchImpl = async url => {
      requested.push(String(url))
      return new Response(JPEG, { status: 200, headers: { 'content-type': 'image/jpeg' } })
    }
    const first = await runtime.fetchQQAvatar({ qq: '12345', size: 100 })
    assert.deepEqual(requested, ['https://q1.qlogo.cn/g?b=qq&nk=12345&s=100'])
    assert.equal(first.qq, '12345')
    assert.equal(first.size, 100)
    assert.equal(first.mime, 'image/jpeg')
    assert.equal(first.ext, '.jpg')
    assert.match(first.path, /\/\.qq-media\/images\/[0-9a-f]{32}\.jpg$/)
    assert.equal(first.cached, false)
    assert.equal(first.resolvedBy, 'qq')
    assert.deepEqual(await fs.readFile(first.path), JPEG)

    const second = await runtime.fetchQQAvatar({ qq: '12345', size: 100 })
    assert.equal(second.path, first.path)
    assert.equal(second.cached, true)

    const self = await runtime.fetchQQAvatar({})
    assert.equal(self.qq, '10001')
    assert.equal(self.resolvedBy, 'self')
    assert.equal(requested.at(-1), 'https://q1.qlogo.cn/g?b=qq&nk=10001&s=640')
  })
})

test('qq_avatar uses the sniffed PNG format and enforces current-request permissions', async () => {
  await withTempDir(async dir => {
    const runtime = makeRuntime(dir)
    runtime.currentInboundText = qqEnvelope('20002')
    let fetchCount = 0
    runtime.fetchImpl = async () => {
      fetchCount += 1
      return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } })
    }
    await assert.rejects(
      runtime.fetchQQAvatar({ qq: '30003', size: 140 }),
      error => error.code === 'AVATAR_FORBIDDEN',
    )
    assert.equal(fetchCount, 0)

    const own = await runtime.fetchQQAvatar({ qq: '20002', size: 140 })
    assert.equal(own.mime, 'image/png')
    assert.equal(own.ext, '.png')
    assert.match(own.path, /\.png$/)
    assert.equal(fetchCount, 1)

    const publicBot = await runtime.fetchQQAvatar({})
    assert.equal(publicBot.qq, '10001')
    assert.equal(publicBot.resolvedBy, 'self')
    assert.equal(fetchCount, 2)
  })
})

test('qq_avatar resolves friend and group-member names and rejects ambiguous names', async () => {
  await withTempDir(async dir => {
    const runtime = makeRuntime(dir)
    runtime.currentInboundText = qqEnvelope(OWNER_QQ)
    runtime.fetchImpl = async () => new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } })
    runtime.fetchContacts = async (action, options) => {
      if (action === 'friends') {
        return { action, query: options.query, total: 1, friends: [{ userId: '12345', nickname: options.query, remark: '' }] }
      }
      if (action === 'group_members') {
        return {
          action,
          group: { groupId: '70000', groupName: options.group },
          query: options.query,
          total: 1,
          members: [{ userId: '23456', nickname: '阿明', card: options.query, role: 'member' }],
        }
      }
      throw new Error('unexpected action')
    }

    const friend = await runtime.fetchQQAvatar({ name: '小鱼', size: 40 })
    assert.equal(friend.qq, '12345')
    assert.equal(friend.resolvedBy, 'friend')
    assert.equal(friend.matchedName, '小鱼')
    assert.equal(friend.ext, '.png')

    const member = await runtime.fetchQQAvatar({ name: '小明', group: '测试群', size: 100 })
    assert.equal(member.qq, '23456')
    assert.equal(member.resolvedBy, 'group_member')
    assert.equal(member.matchedName, '小明')
    assert.deepEqual(member.group, { groupId: '70000', groupName: '测试群' })

    runtime.fetchContacts = async action => ({
      action,
      total: 2,
      friends: [
        { userId: '12345', nickname: '同名', remark: '' },
        { userId: '12346', nickname: '同名', remark: '' },
      ],
    })
    await assert.rejects(runtime.fetchQQAvatar({ name: '同名' }), /ambiguous/)
    await assert.rejects(runtime.fetchQQAvatar({ qq: '12345', name: '小鱼' }), /either qq or name/)
  })
})

test('qq_avatar tool is registered and forwards validated arguments', async () => {
  assert.ok(SUPERVISOR_TOOL_NAMES.includes('qq_avatar'))
  const captured = []
  const runtime = {
    sessionId: 'supervisor-test',
    fetchQQAvatar: async (input, signal) => {
      captured.push({ input, hasSignal: signal !== undefined })
      return { path: 'E:/cache/a.jpg', mime: 'image/jpeg' }
    },
  }
  const tool = buildTools(runtime).find(candidate => candidate.name === 'qq_avatar')
  assert.ok(tool)
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['group', 'name', 'qq', 'size'])
  const signal = new AbortController().signal
  const result = await tool.execute({ qq: 12345, size: 40 }, { agent: { id: 'supervisor-test' }, signal })
  assert.deepEqual(result, { path: 'E:/cache/a.jpg', mime: 'image/jpeg' })
  assert.deepEqual(captured, [{ input: { qq: 12345, name: undefined, group: undefined, size: 40 }, hasSignal: true }])
  await assert.rejects(
    tool.execute({ qq: '12345', size: 200 }, { agent: { id: 'supervisor-test' }, signal }),
    /size must be one of/,
  )
  assert.equal(captured.length, 1)
})
