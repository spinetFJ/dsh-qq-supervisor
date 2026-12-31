/**
 * Unit tests for the jev decision client (src/jev-decision.js) and the digest
 * record parser it feeds from (parseDigestMessages in src/lib/envelope.js).
 * Everything is offline: the endpoint is served by an injected fake fetch.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  JEV_REPLY_INSTRUCTIONS,
  JevDecisionClient,
  JevError,
  jevHit,
} from '../src/jev-decision.js'
import { buildDigestEnvelope, buildMessageEnvelope, parseDigestMessages } from '../src/lib/envelope.js'

const API_KEY = 'sk-ws-test-secret-key-1234567890'
const ENDPOINT = 'https://bailian.example.test/api/v1/services/aigc/custom/systemone'
const NOW = '2026-12-31T05:00:00.000Z'

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
}

function makeFetch(noul = 0.87) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init, body: JSON.parse(String(init?.body ?? '{}')) })
    return jsonResponse({
      answers: { reply: { type: 'noul', noul } },
      usage: { total_tokens: 42 },
      latency_ms: 150,
    })
  }
  return { fetchImpl, calls }
}

function sampleMessages() {
  return [
    { chat: 'group:900', chat_name: '测试群', sender: '群友甲', sender_id: '20001', time: '2026-12-31T04:55:00', text: '这个报错怎么修？' },
    { chat: 'group:900', chat_name: '测试群', sender: '群友乙', sender_id: '20002', time: '2026-12-31T04:56:00', text: '先看日志' },
  ]
}

function makeClient(overrides = {}) {
  const { fetchImpl, calls } = makeFetch(overrides.noul ?? 0.87)
  const client = new JevDecisionClient({
    baseUrl: ENDPOINT,
    model: 'jev-model-a',
    apiKey: API_KEY,
    timeoutMs: 5_000,
    fetchImpl,
    ...overrides,
  })
  return { client, calls }
}

test('request shape: POST to the exact endpoint with bearer auth and the noul question', async () => {
  const { client, calls } = makeClient()
  const result = await client.decide({
    messages: sampleMessages(),
    windowStart: '2026-12-31T04:50:00',
    windowEnd: '2026-12-31T04:55:00',
    now: NOW,
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, ENDPOINT, 'endpoint URL is used exactly as configured, no path appended')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${API_KEY}`)
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json')
  assert.equal(calls[0].init.headers.authorization, undefined, 'no duplicate lowercase auth header')
  const { body } = calls[0]
  assert.equal(body.model, 'jev-model-a')
  assert.deepEqual(body.state, {
    now: NOW,
    window_start: '2026-12-31T04:50:00',
    window_end: '2026-12-31T04:55:00',
    messages: sampleMessages(),
  })
  assert.deepEqual(body.questions, {
    reply: { type: 'noul', instructions: JEV_REPLY_INSTRUCTIONS },
  })
  // No wake-word details leak into the decision request beyond the messages
  // and the window: the question asks whether a reply is warranted.
  assert.equal(body.questions.reply.instructions, JEV_REPLY_INSTRUCTIONS)
  assert.match(JEV_REPLY_INSTRUCTIONS, /判断是否需要回复/)
  assert.match(JEV_REPLY_INSTRUCTIONS, /提问/)
  assert.match(JEV_REPLY_INSTRUCTIONS, /刷屏/)
  assert.equal(result.score, 0.87)
  assert.deepEqual(result.answer, { type: 'noul', noul: 0.87 })
})

test('state.messages uses the wire field names and defaults missing fields to empty strings', async () => {
  const { client, calls } = makeClient()
  await client.decide({ messages: [{ chat: 'group:1', text: 'hi' }, { text: null }], windowStart: 'w', windowEnd: 'e' })
  assert.deepEqual(calls[0].body.state.messages, [
    { chat: 'group:1', chat_name: '', sender: '', sender_id: '', time: '', text: 'hi' },
    { chat: '', chat_name: '', sender: '', sender_id: '', time: '', text: '' },
  ])
  assert.equal(typeof calls[0].body.state.now, 'string')
  assert.ok(Number.isFinite(Date.parse(calls[0].body.state.now)), 'now falls back to the current ISO time')
})

test('noul parsing: integer 0/1 and boundary values are accepted; the score is a number', async () => {
  for (const noul of [0, 1, 0.5, 0.0001, 0.9999]) {
    const client = new JevDecisionClient({ baseUrl: ENDPOINT, model: 'm', apiKey: API_KEY, fetchImpl: async () => jsonResponse({ answers: { reply: { type: 'noul', noul } } }) })
    const result = await client.decide({ messages: sampleMessages() })
    assert.equal(result.score, noul)
  }
})

test('jevHit: score >= threshold is a hit, == threshold included; illegal values are never a hit', () => {
  assert.equal(jevHit(0.5, 0.5), true)
  assert.equal(jevHit(0.5000001, 0.5), true)
  assert.equal(jevHit(0.4999999, 0.5), false)
  assert.equal(jevHit(1, 1), true)
  assert.equal(jevHit(0, 0), true)
  assert.equal(jevHit(0, 0.5), false)
  assert.equal(jevHit(0.2, 0), true)
  for (const [score, threshold] of [[NaN, 0.5], [0.5, NaN], [Infinity, 0.5], [undefined, 0.5], [null, 0.5], ['0.9', 0.5], [-0.1, 0], [1.1, 0.5], [0.5, undefined]]) {
    assert.equal(jevHit(score, threshold), false, `illegal score/threshold ${String(score)}/${String(threshold)} is not a hit`)
  }
})

test('HTTP error mapping: 401/403 → JEV_UNAUTHORIZED, 429 → JEV_RATE_LIMITED, 500 → JEV_FAILED; messages exclude the key', async () => {
  for (const [status, code] of [[401, 'JEV_UNAUTHORIZED'], [403, 'JEV_UNAUTHORIZED'], [429, 'JEV_RATE_LIMITED'], [500, 'JEV_FAILED'], [502, 'JEV_FAILED']]) {
    const fetchImpl = async () => new Response(`error body for ${API_KEY} and Bearer ${API_KEY} plus more text`, { status })
    const client = new JevDecisionClient({ baseUrl: ENDPOINT, model: 'm', apiKey: API_KEY, fetchImpl })
    await assert.rejects(client.decide({ messages: sampleMessages() }), error => {
      assert.ok(error instanceof JevError)
      assert.ok(error instanceof Error)
      assert.equal(error.name, 'JevError')
      assert.equal(error.code, code)
      assert.equal(error.message.includes(API_KEY), false, 'API key is scrubbed from HTTP error messages')
      assert.equal(error.message.includes('sk-ws-'), false)
      assert.equal(error.message.includes('Bearer sk-ws'), false)
      assert.equal(error.message.includes('[REDACTED]'), true)
      return true
    })
  }
})

test('malformed responses: bad JSON, missing answers, missing/malformed noul → JEV_BAD_RESPONSE', async () => {
  const cases = [
    ['not json at all', 'unparseable JSON'],
    [JSON.stringify({}), 'missing answers.reply'],
    [JSON.stringify({ answers: {} }), 'missing answers.reply'],
    [JSON.stringify({ answers: { reply: null } }), 'missing answers.reply'],
    [JSON.stringify({ answers: { reply: [] } }), 'missing answers.reply'],
    [JSON.stringify({ answers: { reply: { type: 'text', text: 'yes' } } }), 'noul is not a finite number'],
    [JSON.stringify({ answers: { reply: { type: 'noul', noul: '0.9' } } }), 'noul is not a finite number'],
    [JSON.stringify({ answers: { reply: { type: 'noul', noul: null } } }), 'noul is not a finite number'],
  ]
  for (const [raw, expected] of cases) {
    const client = new JevDecisionClient({ baseUrl: ENDPOINT, model: 'm', apiKey: API_KEY, fetchImpl: async () => new Response(raw, { status: 200 }) })
    await assert.rejects(client.decide({ messages: sampleMessages() }), error => {
      assert.equal(error.code, 'JEV_BAD_RESPONSE', expected)
      assert.ok(error.message.includes(expected), error.message)
      assert.equal(error.message.includes(API_KEY), false)
      return true
    })
  }
})

test('empty 200 body is a bad response, not a crash', async () => {
  const client = new JevDecisionClient({ baseUrl: ENDPOINT, model: 'm', apiKey: API_KEY, fetchImpl: async () => new Response('', { status: 200 }) })
  await assert.rejects(client.decide({ messages: sampleMessages() }), error => {
    assert.equal(error.code, 'JEV_BAD_RESPONSE')
    return true
  })
})

test('timeout: the abort signal fires → JEV_TIMEOUT; a fetch that rejects with AbortError is JEV_FAILED', async () => {
  // Real fetch rejects with AbortError when init.signal aborts; mirror that in
  // the fake so AbortSignal.timeout actually settles the request.
  const neverResolves = (_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
  })
  const client = new JevDecisionClient({ baseUrl: ENDPOINT, model: 'm', apiKey: API_KEY, timeoutMs: 25, fetchImpl: neverResolves })
  await assert.rejects(client.decide({ messages: sampleMessages() }), error => {
    assert.equal(error.code, 'JEV_TIMEOUT')
    assert.equal(error.message.includes(API_KEY), false)
    return true
  })
  const aborted = new JevDecisionClient({ baseUrl: ENDPOINT, model: 'm', apiKey: API_KEY, fetchImpl: async () => { const error = new Error('aborted'); error.name = 'AbortError'; throw error } })
  await assert.rejects(aborted.decide({ messages: sampleMessages() }), error => {
    assert.equal(error.code, 'JEV_FAILED')
    return true
  })
})

test('network error message excludes apiKey and Bearer forms', async () => {
  const fetchImpl = async () => { throw new Error(`connect failed with Bearer ${API_KEY} and raw ${API_KEY} for host x`) }
  const client = new JevDecisionClient({ baseUrl: ENDPOINT, model: 'm', apiKey: API_KEY, fetchImpl })
  await assert.rejects(client.decide({ messages: sampleMessages() }), error => {
    assert.equal(error.code, 'JEV_FAILED')
    assert.equal(error.message.includes(API_KEY), false)
    assert.equal(error.message.includes('Bearer sk-ws'), false)
    assert.equal(error.message.includes('Bearer [REDACTED]'), true)
    return true
  })
})

test('response read failure is JEV_FAILED with the key scrubbed', async () => {
  const client = new JevDecisionClient({
    baseUrl: ENDPOINT,
    model: 'm',
    apiKey: API_KEY,
    fetchImpl: async () => ({ ok: true, status: 200, async text() { throw new Error(`read broke ${API_KEY}`) } }),
  })
  await assert.rejects(client.decide({ messages: sampleMessages() }), error => {
    assert.equal(error.code, 'JEV_FAILED')
    assert.equal(error.message.includes(API_KEY), false)
    return true
  })
})

test('test guard: NODE_TEST_CONTEXT without fetchImpl refuses real network and never calls globalThis.fetch', async () => {
  const previous = process.env.NODE_TEST_CONTEXT
  const originalFetch = globalThis.fetch
  let globalCalls = 0
  globalThis.fetch = async () => { globalCalls += 1; throw new Error('global fetch must not be reached') }
  process.env.NODE_TEST_CONTEXT = '1'
  try {
    const client = new JevDecisionClient({ baseUrl: ENDPOINT, model: 'm', apiKey: API_KEY })
    await assert.rejects(client.decide({ messages: sampleMessages() }), error => {
      assert.equal(error.code, 'JEV_FAILED')
      assert.match(error.message, /blocked in test mode/i)
      assert.equal(error.message.includes(API_KEY), false)
      return true
    })
    assert.equal(globalCalls, 0, 'globalThis.fetch is never touched in test mode')
  } finally {
    globalThis.fetch = originalFetch
    if (previous === undefined) delete process.env.NODE_TEST_CONTEXT
    else process.env.NODE_TEST_CONTEXT = previous
  }
})

test('constructor validates baseUrl/model and keeps the endpoint verbatim (no normalization)', () => {
  assert.throws(() => new JevDecisionClient({ baseUrl: '', model: 'm' }), TypeError)
  assert.throws(() => new JevDecisionClient({ baseUrl: '  ', model: 'm' }), TypeError)
  assert.throws(() => new JevDecisionClient({ baseUrl: ENDPOINT, model: '' }), TypeError)
  const client = new JevDecisionClient({ baseUrl: `  ${ENDPOINT}?x=1  `, model: ' m ' })
  assert.equal(client.baseUrl, `${ENDPOINT}?x=1`, 'only surrounding whitespace is trimmed; path/query are untouched')
  assert.equal(client.model, 'm')
  assert.equal(client.timeoutMs, 10_000, 'default timeout')
})

// ---------------------------------------------------------------------------
// parseDigestMessages: reverse of buildDigestEnvelope (used by the gate)
// ---------------------------------------------------------------------------

function record(overrides = {}) {
  return {
    chatKey: 'group:900',
    chatName: '测试群',
    senderId: '20001',
    senderName: '群友甲',
    messageId: 'm-1',
    timeMs: Date.parse('2026-12-31T04:55:00+08:00'),
    text: '这个报错怎么修？',
    addressed: false,
    ...overrides,
  }
}

test('parseDigestMessages round-trips buildDigestEnvelope records into the jev wire shape', () => {
  const records = [
    record(),
    record({ senderName: '群友乙 & <b>', senderId: '20002', text: '引用 <tag> & "引号" 都保留', addressed: true }),
  ]
  const digest = buildDigestEnvelope(records, Date.parse('2026-12-31T04:50:00+08:00'), Date.parse('2026-12-31T04:55:00+08:00'), {
    relatedReactions: [{ target: { chatKey: 'group:900', messageId: 'm-1', senderName: '群友甲', text: '这个报错怎么修？' }, reactions: [{ emoji: '233', count: 2, users: [{ userId: '20002', name: '群友乙' }] }] }],
  })
  const parsed = parseDigestMessages(digest)
  assert.equal(parsed.length, 2)
  assert.deepEqual(Object.keys(parsed[0]).sort(), ['chat', 'chat_name', 'sender', 'sender_id', 'text', 'time'])
  assert.equal(parsed[0].chat, 'group:900')
  assert.equal(parsed[0].chat_name, '测试群')
  assert.equal(parsed[0].sender, '群友甲')
  assert.equal(parsed[0].sender_id, '20001')
  assert.equal(parsed[0].time, '2026-12-31T04:55:00+08:00')
  assert.equal(parsed[0].text, '这个报错怎么修？')
  assert.equal(parsed[1].sender, '群友乙 & <b>', 'escaped attributes are unescaped')
  assert.equal(parsed[1].text, '引用 <tag> & "引号" 都保留', 'escaped body text is unescaped, tags preserved')
  assert.equal(parsed[1].chat_name, '测试群')
})

test('parseDigestMessages handles a single <qq-message> envelope, drops attachment blocks, and returns [] for non-envelopes', () => {
  const single = buildMessageEnvelope(record({
    text: '[图片]',
    attachments: [{ id: 'att-1', kind: 'image', name: 'a.png', size: 12, path: 'C:/tmp/a.png', status: 'downloaded' }],
  }))
  const parsed = parseDigestMessages(single)
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].text, '[图片]', 'attachment markup does not leak into the message text')
  assert.equal(parsed[0].chat, 'group:900')
  assert.deepEqual(parseDigestMessages('纯插件通知，不是 QQ 消息'), [])
  assert.deepEqual(parseDigestMessages(''), [])
  assert.deepEqual(parseDigestMessages(undefined), [])
  assert.deepEqual(parseDigestMessages(null), [])
  assert.deepEqual(parseDigestMessages(42), [])
})

test('parseDigestMessages fills missing attributes with empty strings and never throws on malformed markup', () => {
  const parsed = parseDigestMessages('<qq-message chat="group:1">只有 chat 属性 &amp; 正文</qq-message>')
  assert.equal(parsed.length, 1)
  assert.deepEqual(parsed[0], { chat: 'group:1', chat_name: '', sender: '', sender_id: '', time: '', text: '只有 chat 属性 & 正文' })
  const truncated = parseDigestMessages('<qq-message chat="group:1">没有闭合')
  assert.deepEqual(truncated, [])
  const empty = parseDigestMessages('<qq-message></qq-message>')
  assert.equal(empty.length, 1)
  assert.deepEqual(empty[0], { chat: '', chat_name: '', sender: '', sender_id: '', time: '', text: '' })
})
