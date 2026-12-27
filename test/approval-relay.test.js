import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'

import { ApprovalRelay } from '../src/approval-relay.js'

function fakeRuntime() {
  return {
    sessionId: 'supervisor-session',
    notices: [],
    async notifySupervisor(text, kind) {
      this.notices.push({ text, kind })
    },
  }
}

function harness() {
  const handlers = new Map()
  const ctx = {
    on(name, handler) {
      handlers.set(name, handler)
      return () => {
        if (handlers.get(name) === handler) handlers.delete(name)
      }
    },
  }
  const runtime = fakeRuntime()
  const relay = new ApprovalRelay({ ctx, runtime })
  relay.install()
  return {
    relay,
    runtime,
    handlers,
    approval: (request, next = async () => 'unavailable') => handlers.get('approval/request')(request, next),
    question: (request, next = async () => { throw Object.assign(new Error('no provider'), { code: 'NO_PROVIDER' }) }) =>
      handlers.get('user-questions/request')(request, next),
  }
}

const agent = { id: 'other-session' }
const selfAgent = { id: 'supervisor-session' }

test('an approval is parked, announced and resolved by relay.decide', async () => {
  const h = harness()
  const pending = h.approval({ agent, toolName: 'pwsh', callId: 'c1', reason: 'run a command' })
  await delay(0)
  assert.equal(h.runtime.notices.length, 1)
  assert.match(h.runtime.notices[0].text, /<dsh-approval id="ap-1"/)
  const listed = h.relay.list()
  assert.equal(listed.length, 1)
  assert.equal(listed[0].toolName, 'pwsh')
  assert.equal(listed[0].reason, 'run a command')
  const result = h.relay.decide('ap-1', 'approve')
  assert.equal(result.outcome, 'allowed-once')
  assert.equal(await pending, 'allowed-once')
  assert.equal(h.relay.list().length, 0)
})

test('a downstream decision wins when it arrives first', async () => {
  const h = harness()
  let release
  const downstream = new Promise(resolve => { release = resolve })
  const pending = h.approval({ agent, toolName: 'fs' }, () => downstream)
  await delay(0)
  release('rejected')
  assert.equal(await pending, 'rejected')
  assert.equal(h.relay.list().length, 0)
  assert.throws(() => h.relay.decide('ap-1', 'approve'), /no pending approval/)
})

test('unavailable downstream keeps the QQ relay waiting; abort resolves cancelled', async () => {
  const h = harness()
  const controller = new AbortController()
  const pending = h.approval({ agent, toolName: 'fs', signal: controller.signal })
  await delay(0)
  assert.equal(h.relay.list().length, 1)
  controller.abort()
  assert.equal(await pending, 'cancelled')
  assert.equal(h.relay.list().length, 0)
})

test('the supervisor’s own requests bypass the relay', async () => {
  const h = harness()
  let called = 0
  const result = await h.approval({ agent: selfAgent, toolName: 'pwsh' }, async () => { called += 1; return 'allowed-once' })
  assert.equal(result, 'allowed-once')
  assert.equal(called, 1)
  assert.equal(h.relay.list().length, 0)
  assert.equal(h.runtime.notices.length, 0)
})

test('question relay validates answers and resolves with the expected shape', async () => {
  const h = harness()
  const questions = [
    { id: 'q1', question: 'Pick one', options: [{ label: 'A' }, { label: 'B' }] },
    { id: 'q2', question: 'More', options: [{ label: 'X' }, { label: 'Y' }], multiSelect: true },
    { id: 'q3', question: 'Why?' },
  ]
  const pending = h.question({ agent, questions })
  await delay(0)
  assert.equal(h.runtime.notices.length, 1)
  assert.match(h.runtime.notices[0].text, /<dsh-question id="qu-1"/)
  const listed = h.relay.list()
  assert.equal(listed[0].questions[0].options[0].label, 'A')
  assert.throws(() => h.relay.answer('qu-1', [{ id: 'q1', selected: ['A'] }]), /missing answer for question id: q2/)
  assert.throws(() => h.relay.answer('qu-1', [
    { id: 'q1', selected: ['C'] }, { id: 'q2', selected: ['X'] }, { id: 'q3', selected: [] },
  ]), /not one of the option labels/)
  assert.throws(() => h.relay.answer('qu-1', [
    { id: 'q1', selected: ['A', 'B'] }, { id: 'q2', selected: ['X'] }, { id: 'q3', selected: [] },
  ]), /at most one option/)
  const result = h.relay.answer('qu-1', [
    { id: 'q1', selected: ['B'] },
    { id: 'q2', selected: ['X', 'Y'] },
    { id: 'q3', selected: [], custom: 'because' },
  ])
  assert.deepEqual(result, { ok: true, id: 'qu-1' })
  assert.deepEqual(await pending, { answers: [
    { id: 'q1', selected: ['B'] },
    { id: 'q2', selected: ['X', 'Y'] },
    { id: 'q3', selected: [], custom: 'because' },
  ] })
  assert.equal(h.relay.list().length, 0)
})

test('a question can be answered with selected: [] to skip it', async () => {
  const h = harness()
  const pending = h.question({ agent, questions: [{ id: 'only', question: 'Well?', options: [{ label: 'Yes' }] }] })
  await delay(0)
  h.relay.answer('qu-1', [{ id: 'only', selected: [] }])
  assert.deepEqual(await pending, { answers: [{ id: 'only', selected: [] }] })
})

test('aborting a question rejects with the signal reason and removes it', async () => {
  const h = harness()
  const controller = new AbortController()
  const pending = h.question({ agent, questions: [{ id: 'q', question: '?' }], signal: controller.signal })
  await delay(0)
  const reason = new Error('timed out')
  controller.abort(reason)
  await assert.rejects(pending, error => error === reason)
  assert.equal(h.relay.list().length, 0)
})

test('dispose settles parked approvals as unavailable and clears state', async () => {
  const h = harness()
  const pending = h.approval({ agent, toolName: 'fs' })
  await delay(0)
  h.relay.dispose()
  assert.equal(await pending, 'unavailable')
  assert.equal(h.relay.pending.size, 0)
  // After disposal the waterfall listeners are gone entirely.
  assert.equal(h.handlers.has('approval/request'), false)
  assert.equal(h.handlers.has('user-questions/request'), false)
})
