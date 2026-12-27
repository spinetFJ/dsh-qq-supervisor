import test from 'node:test'
import assert from 'node:assert/strict'

import {
  SessionCompletionNotifier,
  buildSessionCompletionNotice,
  completionFromEvents,
  isOrdinarySessionAgent,
  summarizeAssistantText,
} from '../src/session-notifications.js'
import { QQSupervisorRuntime } from '../src/runtime.js'

function agent(id, { origin, delegationDepth } = {}) {
  return {
    id,
    status: 'idle',
    session: { id, header: { origin, delegationDepth, cwd: 'C:/work/demo' } },
  }
}

function assistantEvent(seq, time, turn, content) {
  return {
    type: 'assistant/message',
    seq,
    time,
    data: { turn, step: 1, message: { role: 'assistant', content } },
  }
}

function endEvent(seq, time, turn, kind = 'completed') {
  return { type: 'turn/end', seq, time, data: { turn, reason: { kind } } }
}

function manualTimers() {
  const timers = new Map()
  let next = 0
  return {
    timers,
    setTimer(callback, ms) {
      const id = ++next
      timers.set(id, { callback, ms })
      return id
    },
    clearTimer(id) { timers.delete(id) },
    async fire() {
      const entry = timers.entries().next().value
      if (entry === undefined) throw new Error('no scheduled timer')
      const [id, timer] = entry
      timers.delete(id)
      return await timer.callback()
    },
  }
}

test('ordinary-session eligibility excludes the supervisor and subagents only', () => {
  const supervisor = 'supervisor-1'
  assert.equal(isOrdinarySessionAgent(agent('ordinary-1'), { supervisorSessionId: supervisor }), true)
  assert.equal(isOrdinarySessionAgent(agent('rewind-1', { origin: 'rewind' }), { supervisorSessionId: supervisor }), true)
  assert.equal(isOrdinarySessionAgent(agent('side-1', { origin: 'side' }), { supervisorSessionId: supervisor }), true)
  assert.equal(isOrdinarySessionAgent(agent('supervisor-1'), { supervisorSessionId: supervisor }), false)
  assert.equal(isOrdinarySessionAgent(agent('subagent-1', { origin: 'subagent' }), { supervisorSessionId: supervisor }), false)
  assert.equal(isOrdinarySessionAgent(agent('nested-1', { delegationDepth: 2 }), { supervisorSessionId: supervisor }), false)
  assert.equal(isOrdinarySessionAgent({ id: 'no-session' }, { supervisorSessionId: supervisor }), false)
})

test('completion extraction uses the last ended turn and visible assistant text only', () => {
  const events = [
    { type: 'session/title', seq: 1, time: 100, data: { title: '检查登录页' } },
    assistantEvent(2, 110, 1, [{ type: 'text', text: '旧回答' }]),
    endEvent(3, 120, 1),
    assistantEvent(4, 130, 2, [{ type: 'reasoning', text: 'hidden chain of thought' }]),
    assistantEvent(5, 140, 2, [
      { type: 'reasoning', text: 'more hidden reasoning' },
      { type: 'text', text: '  已修复  登录问题。\n请看截图。  ' },
      { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' },
    ]),
    endEvent(6, 150, 2, 'max-tokens'),
  ]
  const completion = completionFromEvents(events, { sessionId: 'ordinary-1', summaryMaxChars: 100 })
  assert.equal(completion.sessionId, 'ordinary-1')
  assert.equal(completion.title, '检查登录页')
  assert.equal(completion.endSeq, 6)
  assert.equal(completion.endedAt, 150)
  assert.equal(completion.turn, 2)
  assert.equal(completion.outcome, 'max-tokens')
  assert.equal(completion.summary, '已修复 登录问题。 请看截图。')
  assert.equal(completion.replySeq, 5)
  assert.equal(completion.summary.includes('hidden'), false)
  assert.equal(completionFromEvents(events, { sessionId: 'ordinary-1', summaryMaxChars: 5 }).summary, '已修复 登…')
  assert.equal(completionFromEvents([{ type: 'user/message', seq: 1, time: 1 }], { sessionId: 'x' }), undefined)
  assert.equal(completionFromEvents(events, { sessionId: 'ordinary-1', title: '显式标题' }).title, '显式标题')
  assert.equal(summarizeAssistantText('  多个\n\t空白   '), '多个 空白')
})

test('completion notice includes identity, title, time, outcome and escaped reply preview', () => {
  const notice = buildSessionCompletionNotice([
    {
      sessionId: 'session-1',
      title: '检查 <登录>&页',
      endedAt: Date.parse('2026-12-23T19:00:00+08:00'),
      turn: 4,
      outcome: 'completed',
      summary: '回答里有 <script>alert("x")</script> & 符号',
    },
    {
      sessionId: 'session-2',
      title: '',
      endedAt: Date.parse('2026-12-23T19:00:01+08:00'),
      outcome: 'error',
      summary: '',
    },
  ])
  assert.match(notice, /^<dsh-session-completions source="qq-supervisor" count="2">/)
  assert.match(notice, /不是主人新发的指令/)
  assert.match(notice, /session_id="session-1"/)
  assert.match(notice, /title="检查 &lt;登录&gt;&amp;页"/)
  assert.match(notice, /ended_at="2026-12-23T19:00:00\+08:00"/)
  assert.match(notice, /ended_ms="1798023600000"/)
  assert.match(notice, /turn="4"/)
  assert.match(notice, /outcome="completed"/)
  assert.match(notice, /回答里有 &lt;script&gt;alert\("x"\)&lt;\/script&gt; &amp; 符号/)
  assert.equal(notice.includes('<script>'), false)
  assert.match(notice, /session_id="session-2"[\s\S]*title="未命名会话"[\s\S]*outcome="error"[\s\S]*本轮没有可提取的助手文本回复/)
})

test('completion notifier batches idle sessions, debounces rapid restarts, and deduplicates by end sequence', async () => {
  const timers = manualTimers()
  const agents = new Map()
  const collected = []
  const notified = []
  const ends = new Map([['a', 10], ['b', 20]])
  const notifier = new SessionCompletionNotifier({
    quietMs: 10_000,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    getAgent: id => agents.get(id),
    collect: async current => {
      collected.push(current.id)
      return {
        sessionId: current.id,
        title: current.id,
        endSeq: ends.get(current.id),
        endedAt: ends.get(current.id),
        outcome: 'completed',
        summary: `reply ${current.id}`,
      }
    },
    notify: async batch => { notified.push(batch) },
  })
  const a = agent('a')
  const b = agent('b')
  a.status = 'idle'
  b.status = 'idle'
  agents.set('a', a)
  agents.set('b', b)

  notifier.observe(a, 'idle')
  notifier.observe(b, 'idle')
  assert.equal(timers.timers.size, 1)
  assert.equal([...timers.timers.values()][0].ms, 10_000)
  await timers.fire()
  assert.deepEqual(collected, ['a', 'b'])
  assert.equal(notified.length, 1)
  assert.deepEqual(notified[0].map(item => item.sessionId), ['a', 'b'])

  // The same idle facts cannot notify a second time.
  notifier.observe(a, 'idle')
  await timers.fire()
  assert.equal(notified.length, 1)

  // A quick follow-up cancel its own pending idle notification.
  ends.set('a', 11)
  notifier.observe(a, 'idle')
  notifier.observe(a, 'running')
  assert.equal(timers.timers.size, 0)
  // A current running agent is skipped even if its old idle timer fires.
  notifier.observe(a, 'idle')
  a.status = 'running'
  await timers.fire()
  assert.equal(notified.length, 1)

  // Once the new turn finishes, it is reported with the newer end sequence.
  a.status = 'idle'
  notifier.observe(a, 'idle')
  await timers.fire()
  assert.equal(notified.length, 2)
  assert.equal(notified[1][0].endSeq, 11)
})

test('completion notifier dispose cancels its timer and suppresses delivery', async () => {
  const timers = manualTimers()
  const a = agent('a')
  let notified = 0
  const notifier = new SessionCompletionNotifier({
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    getAgent: () => a,
    collect: async () => ({ sessionId: 'a', title: 'A', endSeq: 1, endedAt: 1, outcome: 'completed', summary: 'done' }),
    notify: async () => { notified++ },
  })
  notifier.observe(a, 'idle')
  assert.equal(timers.timers.size, 1)
  notifier.dispose()
  assert.equal(timers.timers.size, 0)
  await notifier.flush()
  assert.equal(notified, 0)
})

test('runtime observes ordinary agents only and applies the configured summary limit', async () => {
  const events = [
    { type: 'session/title', seq: 1, time: 100, data: { title: '兜底标题' } },
    assistantEvent(2, 110, 1, [{ type: 'text', text: '第一行\n第二行，提取摘要。' }]),
    endEvent(3, 120, 1),
  ]
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get(name) {
      if (name === 'sessionProjections') {
        return { getProjections: () => ({ values: { title: '修复登录页' } }) }
      }
      return undefined
    },
  }
  const runtime = new QQSupervisorRuntime(ctx, { sessionCompletionSummaryChars: 8 })
  runtime.sessionId = 'supervisor-1'
  const seen = []
  runtime.sessionCompletionNotifier = { observe: (a, status) => seen.push([a.id, status]) }
  runtime.observeAgentStatus(agent('ordinary-1'), 'idle')
  runtime.observeAgentStatus(agent('ordinary-1'), 'running')
  runtime.observeAgentStatus(agent('supervisor-1'), 'idle')
  runtime.observeAgentStatus(agent('subagent-1', { origin: 'subagent' }), 'idle')
  runtime.observeAgentStatus(agent('nested-1', { delegationDepth: 1 }), 'idle')
  assert.deepEqual(seen, [['ordinary-1', 'idle'], ['ordinary-1', 'running']])

  const session = {
    id: 'ordinary-1',
    header: { cwd: 'C:/work/demo' },
    seq: 3,
    async readEvents() { return events },
  }
  const completion = await runtime.collectSessionCompletion({ id: 'ordinary-1', session })
  assert.equal(completion.title, '修复登录页')
  assert.equal(completion.summary, '第一行 第二行，…')
  assert.equal(completion.outcome, 'completed')
  assert.equal(completion.endedAt, 120)
})

test('runtime completion collection uses a short tail, with full-log fallback for an older title or reply', async () => {
  const ctx = { logger: { info() {}, warn() {}, error() {} }, get() { return undefined } }
  const runtime = new QQSupervisorRuntime(ctx, { sessionCompletionSummaryChars: 100 })
  const tail = [endEvent(999, 1999, 30)]
  const full = [
    { type: 'session/title', seq: 1, time: 90, data: { title: '长会话标题' } },
    assistantEvent(40, 500, 10, [{ type: 'text', text: '最近一条可见助手回复' }]),
    ...tail,
  ]
  const reads = []
  const session = {
    id: 'ordinary-2',
    header: {},
    seq: 1000,
    async readEvents(from, to) {
      reads.push([from, to])
      return from === undefined ? full : tail
    },
  }
  const completion = await runtime.collectSessionCompletion({ id: 'ordinary-2', session })
  assert.deepEqual(reads, [[600, 1000], [undefined, undefined]])
  assert.equal(completion.title, '长会话标题')
  assert.equal(completion.summary, '最近一条可见助手回复')
  assert.equal(completion.endSeq, 999)
  assert.equal(completion.endedAt, 1999)
})
