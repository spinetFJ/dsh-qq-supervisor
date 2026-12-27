import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { authorizeFileSendTarget } from '../src/file-send.js'
import { QQHistoryStore } from '../src/history.js'
import { OWNER_QQ } from '../src/owner.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { BUFFER_KEY, INBOX_KEY, META_KEY } from '../src/state.js'
import { buildTools } from '../src/tools/index.js'

const SELF = '2723978730'
const OTHER = '20001'
const OWNER_ENVELOPE = `<qq-message chat="private:${OWNER_QQ}" sender_id="${OWNER_QQ}" addressed="true">主人要求发文件</qq-message>`
const OTHER_ENVELOPE = `<qq-message chat="private:${OTHER}" sender_id="${OTHER}" addressed="true">发个文件给我</qq-message>`
const MIXED_DIGEST = '<qq-digest count="2">'
  + `<qq-message chat="group:900" sender_id="${OWNER_QQ}" addressed="false">主人说话</qq-message>`
  + `<qq-message chat="group:900" sender_id="${OTHER}" addressed="false">别人说话</qq-message>`
  + '</qq-digest>'
const NON_QQ_NOTICE = '<dsh-session-completions count="1">系统通知</dsh-session-completions>'

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-file-send-'))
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

function makeRuntime(dir, { call } = {}) {
  const runtime = new QQSupervisorRuntime(
    { logger: { info() {}, warn() {}, error() {} } },
    {
      cwd: dir,
      historyFile: path.join(dir, 'history.sqlite'),
      mediaDownload: false,
      historyMaxMessages: 10,
      fileSendMaxBytes: 1_024 * 1_024,
      fileSendTimeoutMs: 60_000,
    },
  )
  runtime.started = true
  runtime.stopping = false
  runtime.sessionId = 'supervisor-file-test'
  runtime.domain = fakeDomain()
  runtime.client = {
    selfId: SELF,
    selfName: '铃',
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

function toolOf(runtime) {
  const tool = buildTools(runtime).find(candidate => candidate.name === 'qq_chat')
  assert.ok(tool)
  return tool
}

function sendFileTool(runtime, args, callId) {
  return toolOf(runtime).execute(args, {
    agent: { id: runtime.sessionId },
    callId,
    signal: new AbortController().signal,
  })
}

function inboundFileEvent({ fileId, name, size, messageId, time = 1_798_000_000, userId = OWNER_QQ }) {
  return {
    post_type: 'message',
    message_type: 'private',
    self_id: Number(SELF),
    user_id: Number(userId),
    message_id: messageId,
    time,
    message: [{
      type: 'file',
      data: {
        file: `remote-${fileId}`,
        file_id: fileId,
        name,
        file_size: size,
      },
    }],
    sender: { user_id: Number(userId), nickname: '主人' },
  }
}

test('send_file authorization requires an owner envelope unless the target is the owner private chat', () => {
  assert.deepEqual(authorizeFileSendTarget(OWNER_ENVELOPE, 'group:900'), { authorizedBy: 'owner-requester' })
  assert.deepEqual(authorizeFileSendTarget(OTHER_ENVELOPE, `private:${OWNER_QQ}`), { authorizedBy: 'owner-target' })
  assert.deepEqual(authorizeFileSendTarget(NON_QQ_NOTICE, `private:${OWNER_QQ}`), { authorizedBy: 'owner-target' })
  for (const requestText of [OTHER_ENVELOPE, MIXED_DIGEST, NON_QQ_NOTICE, '']) {
    assert.throws(
      () => authorizeFileSendTarget(requestText, 'group:900'),
      error => error.code === 'FILE_FORBIDDEN',
    )
  }
  assert.throws(
    () => authorizeFileSendTarget(OTHER_ENVELOPE, 'private:20002'),
    error => error.code === 'FILE_FORBIDDEN',
  )
})

test('empty private and group message events are never archived or woken for', async () => {
  await withTempDir(async dir => {
    const runtime = makeRuntime(dir)
    try {
      await seed(runtime)
      await runtime.handleOneBotEvent({
        post_type: 'message',
        message_type: 'private',
        self_id: Number(SELF),
        user_id: Number(OWNER_QQ),
        message_id: 1983214087,
        time: 1798086818000,
        message: [],
        sender: { user_id: Number(OWNER_QQ), nickname: '主人' },
      })
      await runtime.handleOneBotEvent({
        post_type: 'message',
        message_type: 'group',
        group_id: 900,
        self_id: Number(SELF),
        user_id: Number(OTHER),
        message_id: 1983214088,
        time: 1798086819,
        message: [{ type: 'text', data: { text: '   \n' } }],
      })
      assert.equal(inboxOf(runtime).length, 0)
      assert.equal(runtime.pumpCalls, 0)
      assert.equal(runtime.domain.table('buffer').get(BUFFER_KEY).items.length, 0)
      assert.equal(runtime.domain.table('history').get(`private:${OWNER_QQ}`), undefined)
      assert.equal(runtime.domain.table('history').get('group:900'), undefined)
      assert.equal(runtime.historyStore.findMessage(`private:${OWNER_QQ}`, '1983214087'), undefined)
      assert.equal(runtime.historyStore.findMessage('group:900', '1983214088'), undefined)
      assert.deepEqual(runtime.domain.table('meta').get(META_KEY).seen, [])
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('qq_chat send_file uploads, archives confirmed private/group files as isSelf and replays receipts', async () => {
  await withTempDir(async dir => {
    const calls = []
    const runtime = makeRuntime(dir, {
      call: async (action, params, options) => {
        calls.push({ action, params, options })
        if (action === 'upload_group_file') return { file_id: 'group-file-1' }
        return { file_id: 'private-file-1', message_id: 'file-message-1' }
      },
    })
    try {
      await seed(runtime)
      await fs.writeFile(path.join(dir, 'doc-send-test.txt'), '这是一份测试文档')
      runtime.currentInboundText = OWNER_ENVELOPE
      await runtime.domain.table('chats').put('group:900', {
        key: 'group:900', kind: 'group', id: '900', name: '测试群', updatedAt: 1,
      })
      await runtime.domain.table('chats').put(`private:${OWNER_QQ}`, {
        key: `private:${OWNER_QQ}`, kind: 'private', id: OWNER_QQ, name: '主人', updatedAt: 1,
      })

      const args = { action: 'send_file', chat: `private:${OWNER_QQ}`, file: 'doc-send-test.txt' }
      const privateResult = await sendFileTool(runtime, args, 'file-call-1')
      assert.equal(privateResult.status, 'confirmed')
      assert.equal(privateResult.action, 'send_file')
      assert.equal(privateResult.chat, `private:${OWNER_QQ}`)
      assert.deepEqual(privateResult.file, { name: 'doc-send-test.txt', size: Buffer.byteLength('这是一份测试文档') })
      assert.equal(privateResult.fileId, 'private-file-1')
      assert.equal(privateResult.messageId, 'file-message-1')
      assert.equal(calls.length, 1)
      assert.equal(calls[0].action, 'upload_private_file')
      assert.deepEqual(calls[0].params, {
        user_id: Number(OWNER_QQ),
        file: path.join(dir, 'doc-send-test.txt'),
        name: 'doc-send-test.txt',
      })
      assert.deepEqual(calls[0].options, { timeoutMs: 60_000 })

      let archived = runtime.historyStore.search({ query: 'doc-send-test' })
      assert.equal(archived.total, 1)
      const out = archived.messages[0]
      assert.equal(out.isSelf, true)
      assert.equal(out.senderId, SELF)
      assert.equal(out.senderName, '铃')
      assert.equal(out.chatKey, `private:${OWNER_QQ}`)
      assert.equal(out.chatName, '主人')
      assert.equal(out.text, '[文件: doc-send-test.txt]')
      assert.equal(out.messageId, 'file-message-1')
      assert.equal(out.attachments.length, 1)
      assert.equal(out.attachments[0].kind, 'file')
      assert.equal(out.attachments[0].name, 'doc-send-test.txt')
      assert.equal(out.attachments[0].path, path.join(dir, 'doc-send-test.txt'))
      assert.equal(out.attachments[0].size, Buffer.byteLength('这是一份测试文档'))
      assert.equal(out.attachments[0].status, 'downloaded')
      assert.equal(out.addressed, false)
      assert.equal(inboxOf(runtime).length, 0)
      assert.equal(runtime.pumpCalls, 0)

      const replay = await sendFileTool(runtime, args, 'file-call-1')
      assert.equal(replay.cached, true)
      assert.equal(replay.status, 'confirmed')
      assert.equal(calls.length, 1, 'the stable call id must not upload twice')
      assert.equal(runtime.historyStore.search({ query: 'doc-send-test' }).total, 1)

      const groupResult = await sendFileTool(
        runtime,
        { action: 'send_file', chat: 'group:900', file: path.join(dir, 'doc-send-test.txt'), name: '群文档.txt' },
        'file-group-1',
      )
      assert.equal(groupResult.status, 'confirmed')
      assert.equal(groupResult.fileId, 'group-file-1')
      assert.equal(calls.length, 2)
      assert.equal(calls[1].action, 'upload_group_file')
      assert.deepEqual(calls[1].params, {
        group_id: 900,
        file: path.join(dir, 'doc-send-test.txt'),
        name: '群文档.txt',
      })
      const groupArchived = runtime.historyStore.search({ chat: 'group:900', query: '群文档' })
      assert.equal(groupArchived.total, 1)
      assert.equal(groupArchived.messages[0].isSelf, true)
      assert.equal(groupArchived.messages[0].chatName, '测试群')
      assert.equal(groupArchived.messages[0].text, '[文件: 群文档.txt]')
      assert.equal(groupArchived.messages[0].attachments[0].name, '群文档.txt')
      assert.equal(groupArchived.messages[0].attachments[0].path, path.join(dir, 'doc-send-test.txt'))

      await assert.rejects(
        sendFileTool(
          runtime,
          { action: 'send_file', chat: 'group:900', file: path.join(dir, 'doc-send-test.txt'), name: 'bad/name.txt' },
          'file-group-2',
        ),
        /name must be a file name/,
      )
      await assert.rejects(
        sendFileTool(runtime, { action: 'send_file', chat: 'group:900', file: dir }, 'file-dir-1'),
        /not a regular file/,
      )
      await assert.rejects(
        sendFileTool(runtime, { action: 'send_file', chat: 'group:900', file: 'missing-file.txt' }, 'file-missing-1'),
        /not accessible/,
      )
      assert.equal(calls.length, 2)
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('send_file enforces authorization before touching the path and keeps receipts idempotent', async () => {
  await withTempDir(async dir => {
    const calls = []
    const runtime = makeRuntime(dir, {
      call: async (action, params, options) => {
        calls.push({ action, params, options })
        return action === 'upload_private_file'
          ? { file_id: 'own-file-id' }
          : { file_id: 'group-file-id' }
      },
    })
    try {
      await seed(runtime)
      await fs.writeFile(path.join(dir, 'only-owner.txt'), 'ok')

      runtime.currentInboundText = OTHER_ENVELOPE
      await assert.rejects(
        sendFileTool(runtime, { action: 'send_file', chat: `private:${OWNER_QQ}`, file: 'only-owner.txt' }, 'owner-target-1')
          .then(async () => {
            runtime.currentInboundText = OTHER_ENVELOPE
            return sendFileTool(runtime, { action: 'send_file', chat: 'private:20002', file: 'does-not-exist.txt' }, 'forbidden-1')
          }),
        error => error.code === 'FILE_FORBIDDEN' && /permission denied/.test(error.message),
      )
      assert.equal(calls.length, 1, 'the owner-target upload is allowed; the forbidden target is rejected before fs access')

      runtime.currentInboundText = MIXED_DIGEST
      await assert.rejects(
        sendFileTool(runtime, { action: 'send_file', chat: 'group:900', file: 'only-owner.txt' }, 'mixed-1'),
        error => error.code === 'FILE_FORBIDDEN',
      )
      runtime.currentInboundText = NON_QQ_NOTICE
      await assert.rejects(
        sendFileTool(runtime, { action: 'send_file', chat: 'group:900', file: 'only-owner.txt' }, 'notice-1'),
        error => error.code === 'FILE_FORBIDDEN',
      )
      assert.equal(calls.length, 1)

      runtime.currentInboundText = OWNER_ENVELOPE
      await assert.rejects(
        sendFileTool(runtime, { action: 'send_file', chat: `private:${OWNER_QQ}`, file: 'only-owner.txt' }, 'owner-target-1')
          .then(() => sendFileTool(runtime, { action: 'send_file', chat: 'group:900', file: 'only-owner.txt' }, 'owner-target-1')),
        /already used with different arguments/,
      )
      assert.equal(calls.length, 1)
    } finally {
      runtime.historyStore?.close()
    }
  })
})

test('file-send echoes are ignored while a real different file still wakes, and empty upload echoes are dropped', async () => {
  await withTempDir(async dir => {
    let mode = 'ok'
    const runtime = makeRuntime(dir, {
      call: async (action) => {
        if (mode === 'timeout') {
          const error = new Error('OneBot action upload_private_file timed out')
          error.code = 'ONEBOT_TIMEOUT'
          throw error
        }
        if (mode === 'fail') {
          const error = new Error('group file upload is not allowed')
          error.code = 'ONEBOT_ACTION_FAILED'
          throw error
        }
        return action === 'upload_private_file' ? { file_id: 'echo-file-1' } : { file_id: 'group-file-1' }
      },
    })
    try {
      await seed(runtime)
      const text = '回显测试文件内容'
      const file = path.join(dir, 'echo-doc.txt')
      await fs.writeFile(file, text)
      const size = Buffer.byteLength(text)
      runtime.currentInboundText = OWNER_ENVELOPE
      const sent = await sendFileTool(
        runtime,
        { action: 'send_file', chat: `private:${OWNER_QQ}`, file: 'echo-doc.txt' },
        'echo-call-1',
      )
      assert.equal(sent.status, 'confirmed')
      assert.equal(runtime.historyStore.search({ query: 'echo-doc' }).total, 1)

      await runtime.handleOneBotEvent(inboundFileEvent({
        fileId: 'echo-file-1',
        name: 'echo-doc.txt',
        size,
        messageId: 'echo-message-1',
      }))
      assert.equal(inboxOf(runtime).length, 0, 'the uploaded file echo must not wake the supervisor')
      assert.equal(runtime.pumpCalls, 0)
      assert.equal(runtime.domain.table('history').get(`private:${OWNER_QQ}`), undefined)
      assert.equal(runtime.historyStore.findMessage(`private:${OWNER_QQ}`, 'echo-message-1'), undefined)
      assert.equal(runtime.historyStore.search({ query: 'echo-doc' }).total, 1)
      assert.ok(runtime.domain.table('meta').get(META_KEY).seen.includes(`${SELF}:echo-message-1`))

      await runtime.handleOneBotEvent({
        post_type: 'message',
        message_type: 'private',
        self_id: Number(SELF),
        user_id: Number(OWNER_QQ),
        message_id: 1983214087,
        time: 1798086818000,
        message: [],
        sender: { user_id: Number(OWNER_QQ), nickname: '主人' },
      })
      assert.equal(inboxOf(runtime).length, 0)
      assert.equal(runtime.historyStore.findMessage(`private:${OWNER_QQ}`, '1983214087'), undefined)

      await runtime.handleOneBotEvent(inboundFileEvent({
        fileId: 'real-file-999',
        name: 'real-other.txt',
        size: 23,
        messageId: 'real-file-message',
        time: 1_798_000_100,
      }))
      assert.equal(inboxOf(runtime).length, 1, 'a different real incoming file still wakes')
      assert.equal(runtime.pumpCalls, 1)
      const accepted = runtime.historyStore.findMessage(`private:${OWNER_QQ}`, 'real-file-message')
      assert.ok(accepted)
      assert.equal(accepted.isSelf, false)

      mode = 'timeout'
      const uncertain = await sendFileTool(
        runtime,
        { action: 'send_file', chat: `private:${OWNER_QQ}`, file: 'echo-doc.txt', name: '慢上传.txt' },
        'timeout-call-1',
      )
      assert.equal(uncertain.status, 'uncertain')
      assert.match(uncertain.error, /timed out/)
      assert.equal(runtime.historyStore.search({ query: '慢上传' }).total, 0)
      const inboxBefore = inboxOf(runtime).length
      await runtime.handleOneBotEvent(inboundFileEvent({
        fileId: 'unknown-echo-id',
        name: '慢上传.txt',
        size,
        messageId: 'uncertain-echo-message',
        time: 1_798_000_200,
      }))
      assert.equal(inboxOf(runtime).length, inboxBefore, 'an uncertain upload echo is suppressed by name/size within the window')

      mode = 'fail'
      const failed = await sendFileTool(
        runtime,
        { action: 'send_file', chat: `private:${OWNER_QQ}`, file: 'echo-doc.txt', name: '失败上传.txt' },
        'failed-call-1',
      )
      assert.equal(failed.status, 'failed')
      assert.match(failed.error, /not allowed/)
      assert.equal(runtime.historyStore.search({ query: '失败上传' }).total, 0)
    } finally {
      runtime.historyStore?.close()
    }
  })
})
