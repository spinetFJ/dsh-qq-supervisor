import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'

import { QQSupervisorRuntime } from '../src/runtime.js'
import { buildTools } from '../src/tools/index.js'
import {
  buildInterruptedOutboundContent,
  isAbortedQqChatOutbound,
} from '../src/interrupted-send.js'

function installFakeDomain(runtime) {
  const tables = new Map()
  runtime.domain = {
    table(name) {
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
          },
        })
      }
      return tables.get(name).api
    },
  }
  return { table: name => tables.get(name)?.map }
}

function abortedResult() {
  return {
    isError: true,
    content: [{ type: 'text', text: 'Error: tool call aborted' }],
    error: { message: 'tool call aborted', info: { name: 'AbortError', code: 'ABORTED' } },
  }
}

test('interrupted content reports durable delivery and never advises resending confirmed parts', () => {
  const exec = { name: 'qq_chat', callId: 'call-1', arguments: { action: 'send', chat: 'private:10001' } }
  const confirmed = buildInterruptedOutboundContent(exec, {
    status: 'confirmed',
    result: {
      status: 'confirmed',
      chat: 'private:10001',
      parts: [{ index: 0, ok: true, messageId: '1601798314' }],
      messageIds: ['1601798314'],
    },
  })
  assert.equal(confirmed.status, 'interrupted')
  assert.equal(confirmed.delivery, 'confirmed')
  assert.deepEqual(confirmed.messageIds, ['1601798314'])
  assert.equal(confirmed.retryAdvice, 'do_not_resend')
  assert.match(confirmed.notice, /不要重发/)
  assert.match(confirmed.notice, /不代表发送失败/)

  const partial = buildInterruptedOutboundContent(exec, {
    status: 'partial',
    error: 'cancelled before part 2',
    parts: [{ index: 0, ok: true, messageId: 'm1' }, { index: 1, ok: false, error: 'cancelled before part 2' }],
  })
  assert.equal(partial.delivery, 'partial')
  assert.deepEqual(partial.messageIds, ['m1'])
  assert.equal(partial.parts.length, 2)
  assert.equal(partial.retryAdvice, 'do_not_resend_confirmed_parts')
  assert.match(partial.notice, /不要重发整条/)

  const uncertain = buildInterruptedOutboundContent(exec, {
    status: 'uncertain',
    error: 'timed out',
    parts: [{ index: 0, ok: false, uncertain: true, error: 'timed out' }],
  })
  assert.equal(uncertain.delivery, 'uncertain')
  assert.equal(uncertain.retryAdvice, 'verify_archive_before_retry')
  assert.match(uncertain.notice, /先用 qq_chat search/)

  const failed = buildInterruptedOutboundContent(exec, { status: 'failed', error: 'protocol error' })
  assert.equal(failed.delivery, 'not_confirmed')
  assert.equal(failed.retryAdvice, 'verify_archive_before_retry')

  const missing = buildInterruptedOutboundContent(exec, undefined)
  assert.equal(missing.delivery, 'unknown')
  assert.equal(missing.chat, 'private:10001')
  assert.equal(missing.retryAdvice, 'verify_archive_before_retry')
  assert.match(missing.notice, /结果未知/)
})

test('send_file and send_poke use the same interrupted receipt semantics', () => {
  const file = buildInterruptedOutboundContent(
    { name: 'qq_chat', callId: 'call-file', arguments: { action: 'send_file', chat: 'private:10001' } },
    {
      status: 'confirmed',
      result: { action: 'send_file', status: 'confirmed', chat: 'private:10001', messageId: 'file-msg-1', file: { name: 'a.zip', size: 3 } },
    },
  )
  assert.equal(file.action, 'send_file')
  assert.equal(file.delivery, 'confirmed')
  assert.deepEqual(file.messageIds, ['file-msg-1'])
  assert.deepEqual(file.file, { name: 'a.zip', size: 3 })
  assert.equal(file.retryAdvice, 'do_not_resend')
  assert.match(file.notice, /不要重复上传/)

  const poke = buildInterruptedOutboundContent(
    { name: 'qq_chat', callId: 'call-poke', arguments: { action: 'send_poke', chat: 'group:900' } },
    undefined,
  )
  assert.equal(poke.action, 'send_poke')
  assert.equal(poke.delivery, 'unknown')
  assert.equal(poke.retryAdvice, 'verify_archive_before_retry')
  assert.match(poke.notice, /连续重戳/)
})

test('qq_chat finalizeContent replaces the canonical abort with the confirmed receipt after a cancelled send', async () => {
  const dir = os.tmpdir()
  const runtime = new QQSupervisorRuntime(
    { logger: { info() {}, warn() {}, error() {} }, get() { return undefined } },
    {
      cwd: dir,
      historyFile: path.join(os.tmpdir(), 'qq-interrupted-send-test', 'history.sqlite'),
    },
  )
  runtime.sessionId = 'supervisor-test'
  const domain = installFakeDomain(runtime)
  const controller = new AbortController()
  let calls = 0
  runtime.client = {
    selfId: '999999',
    selfName: 'bot',
    async call(action, params) {
      calls += 1
      assert.equal(action, 'send_private_msg')
      assert.equal(params.user_id, 10001)
      // Simulate the new incoming QQ message cancelling the turn while the
      // OneBot action is in flight: it still resolves with a confirmed id.
      controller.abort(new Error('new QQ message'))
      return { message_id: '1601798314' }
    },
  }

  const sent = await runtime.sendQQ({
    chat: 'private:10001',
    text: 'hello',
    callId: 'call_00_test',
    signal: controller.signal,
  })
  assert.equal(sent.status, 'confirmed')
  assert.deepEqual(sent.messageIds, ['1601798314'])
  assert.equal(calls, 1)
  assert.equal(domain.table('receipts').get('supervisor-test:call_00_test').status, 'confirmed')

  const tool = buildTools(runtime).find(candidate => candidate.name === 'qq_chat')
  assert.equal(typeof tool.finalizeContent, 'function')
  const exec = {
    name: 'qq_chat',
    callId: 'call_00_test',
    agent: { id: 'supervisor-test' },
    arguments: { action: 'send', chat: 'private:10001', text: 'hello' },
  }
  const result = abortedResult()
  const content = tool.finalizeContent(exec, result)
  assert.equal(Array.isArray(content), true)
  assert.equal(content.length, 1)
  assert.equal(content[0].type, 'text')
  const parsed = JSON.parse(content[0].text)
  assert.equal(parsed.status, 'interrupted')
  assert.equal(parsed.delivery, 'confirmed')
  assert.deepEqual(parsed.messageIds, ['1601798314'])
  assert.equal(parsed.retryAdvice, 'do_not_resend')
  assert.equal(parsed.callId, 'call_00_test')
  assert.match(parsed.notice, /已确认送达/)
  assert.equal(calls, 1, 'finalizing the aborted result never sends again')

  assert.equal(tool.finalizeContent({ ...exec, agent: { id: 'other-session' } }, result), undefined)
  assert.equal(tool.finalizeContent(exec, { isError: false, value: { status: 'confirmed' }, content: [] }), undefined)
  assert.equal(tool.finalizeContent({ ...exec, arguments: { action: 'chats' } }, result), undefined)
  assert.equal(tool.finalizeContent(exec, { ...result, error: { info: { code: 'ABORTED_BEFORE_DISPATCH' } } }), undefined)
})

test('a started action aborted before the receipt existed is reported as unknown, not confirmed', () => {
  const exec = { name: 'qq_chat', callId: 'call_2', agent: { id: 's' }, arguments: { action: 'send', chat: 'private:10001' } }
  const result = abortedResult()
  const runtime = new QQSupervisorRuntime(
    { logger: { info() {}, warn() {}, error() {} }, get() { return undefined } },
    {
      cwd: os.tmpdir(),
      historyFile: path.join(os.tmpdir(), 'qq-interrupted-send-test', 'history.sqlite'),
    },
  )
  runtime.sessionId = 's'
  installFakeDomain(runtime)
  const content = runtime.finalizeQqChatToolContent(exec, result)
  const parsed = JSON.parse(content[0].text)
  assert.equal(parsed.status, 'interrupted')
  assert.equal(parsed.delivery, 'unknown')
  assert.equal(parsed.retryAdvice, 'verify_archive_before_retry')
  assert.equal(isAbortedQqChatOutbound(exec, result), true)
  assert.equal(isAbortedQqChatOutbound(exec, { ...result, error: { info: { code: 'ABORTED_BEFORE_DISPATCH' } } }), false)
  assert.equal(isAbortedQqChatOutbound(exec, { ...result, isError: false }), false)
  assert.equal(isAbortedQqChatOutbound({ ...exec, name: 'qq_forward' }, result), false)
})
