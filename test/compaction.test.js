import test from 'node:test'
import assert from 'node:assert/strict'

import { QQSupervisorRuntime } from '../src/runtime.js'
import { buildSessionsTool } from '../src/tools/sessions.js'

function makeRuntime({ agent, commands, compaction, onRequest } = {}) {
  const services = {}
  if (agent !== undefined) services.agents = { get: id => id === agent.id ? agent : undefined }
  if (commands !== undefined) services.commands = commands
  if (compaction !== undefined) services.compaction = compaction
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get(name) {
      if (name === 'agents' && agent !== undefined) return services.agents
      if (name === 'commands' && commands !== undefined) return commands
      if (name === 'compaction' && compaction !== undefined) return compaction
      return undefined
    },
    on() { return () => {} },
  }
  // DSH 0.4 behaviour: reading an uninjected service as a ctx property throws.
  Object.defineProperty(ctx, 'compaction', {
    get() { throw new Error('cannot get property "compaction" without inject') },
  })
  const runtime = new QQSupervisorRuntime(ctx, { cwd: process.cwd(), sessionCompletionNotify: false })
  runtime.started = true
  runtime.stopping = false
  runtime.abort = new AbortController()
  runtime.sessionId = 'session-self'
  if (onRequest !== undefined) runtime.requestSelfCompaction = onRequest
  return runtime
}

function makeAgent() {
  return {
    id: 'session-self',
    status: 'running',
    ctx: { get() { return undefined } },
    session: { id: 'session-self', header: { id: 'session-self' } },
  }
}

test('dsh_sessions compact schedules self-compaction and runs native /compact only after idle', async () => {
  const agent = makeAgent()
  const calls = []
  const commands = {
    find(_agent, name) { return name === 'compact' ? { name: 'compact' } : undefined },
    async execute(...args) {
      calls.push(args)
      return {
        commandId: 'cmd-42',
        result: { kind: 'success', text: 'Compacted 12 history items (~3456 tokens).', sourceEventSeq: 123 },
      }
    },
  }
  const runtime = makeRuntime({ agent, commands })

  const scheduled = runtime.requestSelfCompaction()
  assert.equal(scheduled.status, 'scheduled')
  assert.equal(scheduled.sessionId, 'session-self')
  assert.equal(scheduled.when, 'after_current_turn')
  assert.equal(runtime.selfCompactionPending, true)
  assert.equal(calls.length, 0, 'the tool call must not attempt manual compaction during the active turn')
  assert.equal(runtime.requestSelfCompaction().status, 'already_scheduled')

  agent.status = 'idle'
  runtime.observeAgentStatus(agent, 'idle')
  assert.ok(runtime.selfCompactionTask)
  await runtime.selfCompactionTask

  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], agent)
  assert.equal(calls[0][1], '/compact')
  assert.deepEqual(calls[0][2], [])
  assert.ok(calls[0][3] instanceof AbortSignal)
  assert.equal(runtime.selfCompactionPending, false)
  assert.equal(runtime.selfCompactionTask, undefined)
  assert.equal(runtime.lastSelfCompaction.status, 'compacted')
  assert.equal(runtime.lastSelfCompaction.commandId, 'cmd-42')
  assert.equal(runtime.lastSelfCompaction.sourceEventSeq, 123)
  assert.match(runtime.lastSelfCompaction.text, /Compacted 12 history items/)
})

test('a busy /compact result keeps the request pending and retries at the next idle moment', async () => {
  const agent = makeAgent()
  let call = 0
  const commands = {
    find: () => ({ name: 'compact' }),
    async execute() {
      call += 1
      return call === 1
        ? { commandId: 'cmd-busy', result: { kind: 'error', text: 'Compaction is unavailable because this process has an active compaction, or the agent is not idle.' } }
        : { commandId: 'cmd-ok', result: { kind: 'success', text: 'Compacted 3 history items (~99 tokens).' } }
    },
  }
  const runtime = makeRuntime({ agent, commands })
  assert.equal(runtime.requestSelfCompaction().status, 'scheduled')
  agent.status = 'idle'
  runtime.observeAgentStatus(agent, 'idle')
  await runtime.selfCompactionTask
  assert.equal(call, 1)
  assert.equal(runtime.selfCompactionPending, true)
  assert.equal(runtime.lastSelfCompaction.status, 'busy')

  runtime.observeAgentStatus(agent, 'idle')
  assert.ok(runtime.selfCompactionTask)
  await runtime.selfCompactionTask
  assert.equal(call, 2)
  assert.equal(runtime.selfCompactionPending, false)
  assert.equal(runtime.lastSelfCompaction.status, 'compacted')
})

test('self-compaction falls back to the scoped compaction service and reports noop/failure states', async () => {
  const agent = makeAgent()
  let result = { shadowedSeqs: [1, 2, 3], shadowedTokenCount: 456, summarySeq: 77, compactionId: 'cid-1' }
  let calls = 0
  agent.ctx = {
    get(name) {
      return name === 'compaction'
        ? { async compactNow(seenAgent, signal) { calls++; assert.equal(seenAgent, agent); assert.ok(signal instanceof AbortSignal); return result } }
        : undefined
    },
  }
  const runtime = makeRuntime({ agent })
  assert.equal(runtime.requestSelfCompaction().status, 'scheduled')
  agent.status = 'idle'
  runtime.observeAgentStatus(agent, 'idle')
  await runtime.selfCompactionTask
  assert.equal(calls, 1)
  assert.equal(runtime.lastSelfCompaction.status, 'compacted')
  assert.equal(runtime.lastSelfCompaction.historyItems, 3)
  assert.equal(runtime.lastSelfCompaction.shadowedTokens, 456)
  assert.equal(runtime.lastSelfCompaction.summarySeq, 77)

  result = null
  assert.equal(runtime.requestSelfCompaction().status, 'scheduled')
  runtime.observeAgentStatus(agent, 'idle')
  await runtime.selfCompactionTask
  assert.equal(runtime.lastSelfCompaction.status, 'noop')
  assert.equal(runtime.selfCompactionPending, false)

  const failedRuntime = makeRuntime({
    agent,
    commands: {
      find: () => ({ name: 'compact' }),
      async execute() { return { commandId: 'cmd-fail', result: { kind: 'error', text: 'Compaction could not produce a useful summary.' } } },
    },
  })
  failedRuntime.abort = new AbortController()
  assert.equal(failedRuntime.requestSelfCompaction().status, 'scheduled')
  failedRuntime.observeAgentStatus(agent, 'idle')
  await failedRuntime.selfCompactionTask
  assert.equal(failedRuntime.lastSelfCompaction.status, 'failed')
  assert.equal(failedRuntime.selfCompactionPending, false)
  assert.match(failedRuntime.lastSelfCompaction.text, /could not produce a useful summary/)
})

test('0.4: compaction never reads ctx.compaction as a property (isolated service stays behind ctx.get)', async () => {
  // Simulate a DSH 0.4 agent context where the preset's isolated compaction
  // service is not reachable through ctx.get and the property read would throw
  // "cannot get property compaction without inject". The /compact command on
  // the global commands service is the supported route.
  const agent = makeAgent()
  let propertyReads = 0
  agent.ctx = {
    get() { return undefined },
  }
  Object.defineProperty(agent.ctx, 'compaction', {
    get() { propertyReads += 1; throw new Error('cannot get property "compaction" without inject') },
  })
  const calls = []
  const commands = {
    find(_agent, name) { return name === 'compact' ? { name: 'compact' } : undefined },
    async execute(...args) {
      calls.push(args)
      return { commandId: 'cmd-04', result: { kind: 'success', text: 'Compacted 4 history items (~100 tokens).' } }
    },
  }
  const runtime = makeRuntime({ agent, commands })

  const scheduled = runtime.requestSelfCompaction()
  assert.equal(scheduled.status, 'scheduled')
  assert.equal(scheduled.when, 'after_current_turn')
  assert.equal(propertyReads, 0, 'the throwing compaction property must never be read')

  agent.status = 'idle'
  runtime.observeAgentStatus(agent, 'idle')
  await runtime.selfCompactionTask
  assert.equal(propertyReads, 0)
  assert.equal(calls.length, 1, 'the native /compact command runs after the turn becomes idle')
  assert.equal(runtime.lastSelfCompaction.status, 'compacted')
})

test('compact rejects other sessions, unavailable compaction, and the tool action forwards only the supervisor id', async () => {
  const agent = makeAgent()
  const noService = makeRuntime({ agent })
  assert.throws(
    () => noService.requestSelfCompaction(),
    error => error.code === 'COMPACTION_UNAVAILABLE',
  )
  assert.throws(
    () => noService.requestSelfCompaction('another-session'),
    /only for the supervisor/,
  )

  const tool = buildSessionsTool({ sessionId: 's1', ctx: {}, requestSelfCompaction: sessionId => ({ status: 'scheduled', sessionId: sessionId ?? 'self' }) })
  assert.ok(tool.parameters.properties.action.enum.includes('compact'))
  const exec = { agent: { id: 's1' }, signal: new AbortController().signal }
  assert.deepEqual(await tool.execute({ action: 'compact' }, exec), { status: 'scheduled', sessionId: 'self' })
  assert.deepEqual(await tool.execute({ action: 'compact', session_id: 's1' }, exec), { status: 'scheduled', sessionId: 's1' })
})
