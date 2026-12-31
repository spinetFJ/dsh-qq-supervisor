/**
 * Integration tests for the jev wake gate in runtime.#pumpLoop.
 *
 * Only 5-minute group digest items (kind === 'digest') are scored. The gate
 * runs before auto recall and before the supervisor prompt: hit -> wake with a
 * decision header in front of the original digest envelope; miss -> drop the
 * digest item from the durable inbox without waking anything; error/timeout ->
 * fail open with the original digest unchanged. Everything is offline: the
 * jev endpoint is served by an injected fake fetch (runtime.fetchImpl).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { resolveConfig } from '../src/config.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { INBOX_KEY } from '../src/state.js'
import { buildDigestEnvelope, buildMessageEnvelope } from '../src/lib/envelope.js'
import { formatLocalIso } from '../src/lib/text.js'
import { OWNER_QQ } from '../src/owner.js'

const JEV_KEY = 'sk-ws-jev-secret-1234567890'
const JEV_URL = 'https://bailian.example.test/api/v1/services/aigc/custom/systemone'
const NOW = 1_700_000_000_000

function volatile(initial) {
  let value = initial
  return { get: () => value, set: next => { value = next } }
}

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
            entries: () => map.entries(),
          },
        })
      }
      return tables.get(name).api
    },
  }
}

function makeJevFetch({ noul = 0.9, status = 200, raw, throwError, neverResolve = false } = {}) {
  const calls = []
  let count = 0
  const fetchImpl = async (url, init) => {
    count += 1
    const body = JSON.parse(String(init?.body ?? '{}'))
    calls.push({ url: String(url), body, headers: init?.headers, init })
    if (neverResolve) {
      // Like real fetch: stay pending until the request's abort signal fires.
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
      })
    }
    if (throwError !== undefined) throw throwError
    const payload = raw ?? {
      answers: { reply: { type: 'noul', noul } },
      usage: { total_tokens: 10 },
      latency_ms: 150,
    }
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
    return new Response(text, { status, headers: { 'content-type': 'application/json' } })
  }
  return { fetchImpl, calls, get count() { return count } }
}

async function withTempDir(run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-jev-gate-'))
  try {
    return await run(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

async function makeRuntime(dir, { config = {}, fetchImpl, prompts = [] } = {}) {
  const logs = []
  const sessionController = {
    async prompt(request) {
      prompts.push(request)
      return { accepted: true }
    },
    async cancel() { return { accepted: true } },
  }
  const ctx = {
    logger: {
      info: (...args) => logs.push({ level: 'info', text: args.join(' ') }),
      warn: (...args) => logs.push({ level: 'warn', text: args.join(' ') }),
      error: (...args) => logs.push({ level: 'error', text: args.join(' ') }),
    },
    get(name) {
      if (name === 'sessionController') return sessionController
      return undefined
    },
    on() { return () => {} },
  }
  ctx.sessionController = sessionController
  const resolved = resolveConfig({
    cwd: dir,
    historyFile: path.join(dir, 'state', 'history.sqlite'),
    // keep workers/indexes out of this test process
    mediaDownload: false,
    memeGalleryEnabled: false,
    autoMemeRecallEnabled: false,
    autoMemoryRecallEnabled: false,
    autoHistoryRecallEnabled: false,
    historySemanticEnabled: false,
    stickerEmbeddingEnabled: false,
    localEmbeddingEnabled: false,
    sessionCompletionNotify: false,
    ...config,
  })
  const runtime = new QQSupervisorRuntime(ctx, resolved)
  runtime.sessionId = 'supervisor-jev'
  runtime.abort = new AbortController()
  runtime.fetchImpl = fetchImpl
  installFakeDomain(runtime)
  await runtime.domain.table('inbox').put(INBOX_KEY, { items: [] })
  return { runtime, prompts, logs, sessionController, config: resolved }
}

function jevConfig(overrides = {}) {
  return {
    jevEnabled: true,
    jevModel: 'jev-model-a',
    ...overrides,
  }
}

function digestItem(records, id = 'digest-1') {
  const text = buildDigestEnvelope(records, NOW - 300_000, NOW)
  return { id, kind: 'digest', text, createdAt: NOW }
}

function groupRecords() {
  return [
    {
      chatKey: 'group:900', chatName: '测试群', senderId: '20001', senderName: '群友甲',
      messageId: 'g-1', timeMs: NOW - 120_000, text: '这个报错怎么修？', addressed: false,
    },
    {
      chatKey: 'group:900', chatName: '测试群', senderId: '20002', senderName: '群友乙',
      messageId: 'g-2', timeMs: NOW - 60_000, text: '先看日志', addressed: false,
    },
  ]
}

async function flush(runtime, item) {
  await runtime.domain.table('inbox').put(INBOX_KEY, { items: [item] })
  runtime.schedulePump()
  await runtime.pumpPromise
}

function inboxItems(runtime) {
  return runtime.domain.table('inbox').get(INBOX_KEY)?.items ?? []
}

// ---------------------------------------------------------------------------
// ① hit -> wake with decision header in front of the original digest
// ---------------------------------------------------------------------------

test('① jev hit wakes the supervisor once, prefixes the decision header, keeps mode queue and clears the inbox', async () => {
  await withTempDir(async dir => {
    const prompts = []
    const jev = makeJevFetch({ noul: 0.93 })
    const { runtime, logs } = await makeRuntime(dir, {
      prompts,
      fetchImpl: jev.fetchImpl,
      config: jevConfig({ jevBaseUrl: JEV_URL, jevKey: JEV_KEY }),
    })
    const digest = digestItem(groupRecords())
    const originalText = digest.text
    await flush(runtime, digest)

    assert.equal(jev.count, 1, 'exactly one jev request for the digest')
    assert.equal(jev.calls[0].url, JEV_URL, 'configured endpoint used verbatim')
    const requested = jev.calls[0].body
    assert.equal(requested.model, 'jev-model-a')
    assert.equal(requested.questions.reply.type, 'noul')
    assert.equal(requested.state.messages.length, 2)
    assert.deepEqual(requested.state.messages[0], {
      chat: 'group:900', chat_name: '测试群', sender: '群友甲', sender_id: '20001',
      time: formatLocalIso(NOW - 120_000), text: '这个报错怎么修？',
    })
    assert.ok(requested.state.window_start.length > 0 && requested.state.window_end.length > 0)
    assert.ok(Number.isFinite(Date.parse(requested.state.now)))

    assert.equal(prompts.length, 1, 'hit wakes the LLM exactly once')
    const prompt = prompts[0]
    assert.equal(prompt.requestId, 'digest-1')
    assert.equal(prompt.mode, 'queue', 'digest prompts keep the queue mode')
    assert.equal(prompt.content.length, 1, 'no auto recall blocks are injected in this test')
    const text = prompt.content[0].text
    assert.equal(
      text,
      `本轮jev判断需要回复（jev 置信度 0.93），消息摘要如下：\n${originalText}`,
      'header carries the confidence and the original digest follows verbatim',
    )
    assert.ok(text.includes('<qq-digest'), 'original digest envelope preserved')
    assert.ok(text.includes('<qq-message'), 'original message envelopes preserved')
    assert.equal(inboxItems(runtime).length, 0, 'inbox cleared after delivery')
    assert.equal(runtime.lastJevDecision.outcome, 'wake')
    assert.equal(runtime.lastJevDecision.score, 0.93)
    assert.equal(typeof runtime.lastJevDecision.at, 'number')
    assert.equal(runtime.getLastJevDecision(), runtime.lastJevDecision, 'public getter exposes the same object')
    assert.equal(logs.some(entry => entry.level === 'info' && entry.text.includes('jev digest gate: wake')), true)
    assert.equal(logs.some(entry => entry.text.includes(JEV_KEY)), false)
  })
})

// ---------------------------------------------------------------------------
// ② miss -> drop digest, no prompt, no recall
// ---------------------------------------------------------------------------

test('② jev miss drops the digest item without prompting or recalling anything', async () => {
  await withTempDir(async dir => {
    const prompts = []
    const jev = makeJevFetch({ noul: 0.12 })
    let recallCalls = 0
    const { runtime, logs } = await makeRuntime(dir, {
      prompts,
      fetchImpl: jev.fetchImpl,
      config: jevConfig({ jevBaseUrl: JEV_URL, jevKey: JEV_KEY }),
    })
    runtime.autoMemoryRecallForItem = async () => { recallCalls += 1; return undefined }
    runtime.autoHistoryRecallForItem = async () => { recallCalls += 1; return undefined }
    runtime.autoMemeRecallForItem = async () => { recallCalls += 1; return undefined }
    await flush(runtime, digestItem(groupRecords()))

    assert.equal(jev.count, 1)
    assert.equal(prompts.length, 0, 'miss must not wake the supervisor')
    assert.equal(recallCalls, 0, 'miss skips the auto recall queries')
    assert.equal(inboxItems(runtime).length, 0, 'dropped digest item is removed from the durable inbox')
    assert.equal(runtime.lastJevDecision.outcome, 'filtered')
    assert.equal(runtime.lastJevDecision.score, 0.12)
    assert.equal(typeof runtime.lastJevDecision.at, 'number')
    assert.equal(logs.some(entry => entry.level === 'info' && entry.text.includes('jev digest gate: filtered')), true)
    assert.equal(logs.some(entry => entry.text.includes(JEV_KEY)), false)
  })
})

// ---------------------------------------------------------------------------
// ③ threshold boundary: score == threshold wakes, just below filters
// ---------------------------------------------------------------------------

test('③ threshold boundary: score == threshold wakes, a score just below it filters', async () => {
  await withTempDir(async dir => {
    // exactly equal: 0.5 on the default 0.5 threshold
    const promptsA = []
    const jevA = makeJevFetch({ noul: 0.5 })
    const a = await makeRuntime(dir, {
      prompts: promptsA,
      fetchImpl: jevA.fetchImpl,
      config: jevConfig({ jevBaseUrl: JEV_URL, jevKey: JEV_KEY }),
    })
    await flush(a.runtime, digestItem(groupRecords(), 'digest-eq'))
    assert.equal(promptsA.length, 1, 'score == threshold is a hit')
    assert.equal(a.runtime.lastJevDecision.outcome, 'wake')
    assert.equal(a.runtime.lastJevDecision.score, 0.5)
    assert.ok(promptsA[0].content[0].text.startsWith('本轮jev判断需要回复（jev 置信度 0.50），消息摘要如下：\n'))

    // just below the configured float threshold
    const promptsB = []
    const jevB = makeJevFetch({ noul: 0.69 })
    const b = await makeRuntime(dir, {
      prompts: promptsB,
      fetchImpl: jevB.fetchImpl,
      config: jevConfig({ jevBaseUrl: JEV_URL, jevKey: JEV_KEY, jevScoreThreshold: 0.7 }),
    })
    await flush(b.runtime, digestItem(groupRecords(), 'digest-below'))
    assert.equal(promptsB.length, 0, 'score below threshold filters')
    assert.equal(b.runtime.lastJevDecision.outcome, 'filtered')
    assert.equal(inboxItems(b.runtime).length, 0)

    // the same 0.69 clears a lower float threshold
    const promptsC = []
    const jevC = makeJevFetch({ noul: 0.69 })
    const c = await makeRuntime(dir, {
      prompts: promptsC,
      fetchImpl: jevC.fetchImpl,
      config: jevConfig({ jevBaseUrl: JEV_URL, jevKey: JEV_KEY, jevScoreThreshold: 0.68 }),
    })
    await flush(c.runtime, digestItem(groupRecords(), 'digest-above'))
    assert.equal(promptsC.length, 1, 'score above a float threshold wakes')
    assert.equal(c.runtime.lastJevDecision.outcome, 'wake')
  })
})

// ---------------------------------------------------------------------------
// ④ fail-open on error / 500 / timeout
// ---------------------------------------------------------------------------

test('④ fetch throws → fail-open with the original digest unchanged, outcome error, warn without the key', async () => {
  await withTempDir(async dir => {
    const prompts = []
    const jev = makeJevFetch({ throwError: new Error(`connect refused while sending Bearer ${JEV_KEY} to ${JEV_URL}`) })
    const { runtime, logs } = await makeRuntime(dir, {
      prompts,
      fetchImpl: jev.fetchImpl,
      config: jevConfig({ jevBaseUrl: JEV_URL, jevKey: JEV_KEY }),
    })
    const digest = digestItem(groupRecords())
    const originalText = digest.text
    await flush(runtime, digest)

    assert.equal(jev.count, 1)
    assert.equal(prompts.length, 1, 'error fails open: the LLM still wakes')
    assert.equal(prompts[0].content[0].text, originalText, 'digest text is not prefixed or altered on error')
    assert.equal(prompts[0].mode, 'queue')
    assert.equal(inboxItems(runtime).length, 0)
    assert.equal(runtime.lastJevDecision.outcome, 'error')
    assert.equal(runtime.lastJevDecision.score, undefined)
    assert.equal(typeof runtime.lastJevDecision.at, 'number')
    const warn = logs.find(entry => entry.level === 'warn' && entry.text.includes('jev digest gate'))
    assert.ok(warn, 'an error is logged as a warning')
    assert.equal(logs.some(entry => entry.text.includes(JEV_KEY)), false, 'the key never appears in logs')
    assert.equal(warn.text.includes('Bearer sk-ws'), false)
    assert.equal(warn.text.includes('[REDACTED]'), true)
  })
})

test('④ HTTP 500 → fail-open with outcome error and a key-free warning', async () => {
  await withTempDir(async dir => {
    const prompts = []
    const jev = makeJevFetch({ status: 500, raw: `upstream exploded for ${JEV_KEY}` })
    const { runtime, logs } = await makeRuntime(dir, {
      prompts,
      fetchImpl: jev.fetchImpl,
      config: jevConfig({ jevBaseUrl: JEV_URL, jevKey: JEV_KEY }),
    })
    const digest = digestItem(groupRecords())
    const originalText = digest.text
    await flush(runtime, digest)

    assert.equal(prompts.length, 1, '500 fails open')
    assert.equal(prompts[0].content[0].text, originalText)
    assert.equal(runtime.lastJevDecision.outcome, 'error')
    assert.equal(logs.some(entry => entry.text.includes(JEV_KEY)), false)
    assert.equal(logs.some(entry => entry.level === 'warn' && entry.text.includes('JEV_FAILED')), true)
  })
})

test('④ a never-resolving fetch with a tiny timeout → fail-open with outcome timeout and the original digest', async () => {
  await withTempDir(async dir => {
    const prompts = []
    const jev = makeJevFetch({ neverResolve: true })
    const { runtime, logs } = await makeRuntime(dir, {
      prompts,
      fetchImpl: jev.fetchImpl,
      config: jevConfig({ jevBaseUrl: JEV_URL, jevKey: JEV_KEY, jevTimeoutMs: 20 }),
    })
    const digest = digestItem(groupRecords())
    const originalText = digest.text
    await flush(runtime, digest)

    assert.equal(jev.count, 1)
    assert.equal(prompts.length, 1, 'timeout fails open: the LLM still wakes')
    assert.equal(prompts[0].content[0].text, originalText, 'timeout leaves the original digest text untouched')
    assert.equal(inboxItems(runtime).length, 0)
    assert.equal(runtime.lastJevDecision.outcome, 'timeout')
    assert.equal(logs.some(entry => entry.text.includes(JEV_KEY)), false)
    assert.equal(logs.some(entry => entry.level === 'warn' && entry.text.includes('timed out')), true)
  })
})

test('④ a malformed jev response (missing noul) fails open with outcome error', async () => {
  await withTempDir(async dir => {
    const prompts = []
    const jev = makeJevFetch({ raw: { answers: { reply: { type: 'noul' } } } })
    const { runtime } = await makeRuntime(dir, {
      prompts,
      fetchImpl: jev.fetchImpl,
      config: jevConfig({ jevBaseUrl: JEV_URL, jevKey: JEV_KEY }),
    })
    const digest = digestItem(groupRecords())
    const originalText = digest.text
    await flush(runtime, digest)
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].content[0].text, originalText)
    assert.equal(runtime.lastJevDecision.outcome, 'error')
  })
})

// ---------------------------------------------------------------------------
// ⑤ disabled: completely skipped, behaves exactly as before
// ---------------------------------------------------------------------------

test('⑤ jev off (default) makes no fetch and digests wake exactly as before', async () => {
  await withTempDir(async dir => {
    const prompts = []
    const jev = makeJevFetch({ noul: 0.99 })
    const { runtime, logs } = await makeRuntime(dir, {
      prompts,
      fetchImpl: jev.fetchImpl,
      // jevEnabled defaults to false even with a full endpoint/key/model set
      config: { jevBaseUrl: JEV_URL, jevKey: JEV_KEY, jevModel: 'jev-model-a' },
    })
    const digest = digestItem(groupRecords())
    const originalText = digest.text
    await flush(runtime, digest)

    assert.equal(jev.count, 0, 'disabled gate never calls fetch')
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].content[0].text, originalText, 'digest text is unchanged when the gate is off')
    assert.equal(prompts[0].mode, 'queue')
    assert.equal(inboxItems(runtime).length, 0)
    assert.equal(runtime.lastJevDecision, undefined, 'disabled gate leaves no decision record')
    assert.equal(logs.some(entry => entry.text.includes('jev')), false, 'disabled gate is silent')
  })
})

// ---------------------------------------------------------------------------
// ⑥ enabled but incomplete: no fetch, pass through, warn once per fingerprint
// ---------------------------------------------------------------------------

test('⑥ jev on but key missing → no fetch, digest passes through, warn once until the config fingerprint changes', async () => {
  await withTempDir(async dir => {
    const prompts = []
    const jev = makeJevFetch({ noul: 0.99 })
    const { runtime, logs } = await makeRuntime(dir, {
      prompts,
      fetchImpl: jev.fetchImpl,
      config: jevConfig({ jevBaseUrl: JEV_URL }), // no jevKey
    })
    const digest = digestItem(groupRecords())
    const originalText = digest.text
    await flush(runtime, digest)
    assert.equal(jev.count, 0, 'incomplete config never calls fetch')
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].content[0].text, originalText, 'pass-through leaves the digest text untouched')
    assert.equal(inboxItems(runtime).length, 0)
    assert.equal(runtime.lastJevDecision, undefined)
    const warns = () => logs.filter(entry => entry.level === 'warn' && entry.text.includes('jevEnabled is on but'))
    assert.equal(warns().length, 1, 'missing config warns once')

    // second digest with the same incomplete config: no repeated warn
    await flush(runtime, digestItem(groupRecords(), 'digest-2'))
    assert.equal(prompts.length, 2)
    assert.equal(jev.count, 0)
    assert.equal(warns().length, 1, 'warn-once holds for the same fingerprint')

    // the config fingerprint changes (model set, key still missing): warns once more
    runtime.config.jevModel = 'other-model'
    await flush(runtime, digestItem(groupRecords(), 'digest-3'))
    assert.equal(prompts.length, 3)
    assert.equal(jev.count, 0)
    assert.equal(warns().length, 2, 'a new incomplete fingerprint warns once again')

    // completing the config makes the gate work
    runtime.config.jevKey = JEV_KEY
    await flush(runtime, digestItem(groupRecords(), 'digest-4'))
    assert.equal(jev.count, 1)
    assert.equal(prompts.length, 4)
    assert.equal(runtime.lastJevDecision.outcome, 'wake')
  })
})

// ---------------------------------------------------------------------------
// ⑦ immediate messages never go through jev
// ---------------------------------------------------------------------------

test('⑦ immediate messages are never scored by jev, even with the gate enabled', async () => {
  await withTempDir(async dir => {
    const prompts = []
    const jev = makeJevFetch({ noul: 0.01 })
    const { runtime, logs } = await makeRuntime(dir, {
      prompts,
      fetchImpl: jev.fetchImpl,
      config: jevConfig({ jevBaseUrl: JEV_URL, jevKey: JEV_KEY }),
    })
    const text = buildMessageEnvelope({
      chatKey: `private:${OWNER_QQ}`, chatName: '主人', senderId: OWNER_QQ, senderName: '主人',
      messageId: 'im-1', timeMs: NOW, text: '在吗', addressed: true,
    })
    await flush(runtime, { id: 'immediate-1', kind: 'immediate', interrupt: false, text, createdAt: NOW })

    assert.equal(jev.count, 0, 'immediate never calls the jev endpoint')
    assert.equal(prompts.length, 1, 'immediate wakes regardless of a low jev score')
    assert.equal(prompts[0].content[0].text, text, 'immediate text is untouched')
    assert.equal(prompts[0].mode, 'steer')
    assert.equal(runtime.lastJevDecision, undefined)
    assert.equal(logs.some(entry => entry.text.includes('jev')), false, 'no jev decision is logged for immediate messages')
  })
})

test('⑦ a digest with no parseable message records passes through without fetching jev', async () => {
  await withTempDir(async dir => {
    const prompts = []
    const jev = makeJevFetch({ noul: 0.01 })
    const { runtime } = await makeRuntime(dir, {
      prompts,
      fetchImpl: jev.fetchImpl,
      config: jevConfig({ jevBaseUrl: JEV_URL, jevKey: JEV_KEY }),
    })
    await flush(runtime, { id: 'digest-empty', kind: 'digest', text: '<qq-digest window_start="x" window_end="y" count="0">\n</qq-digest>', createdAt: NOW })
    assert.equal(jev.count, 0, 'empty digest does not hit the endpoint')
    assert.equal(prompts.length, 1)
    assert.equal(runtime.lastJevDecision, undefined)
  })
})

// ---------------------------------------------------------------------------
// ⑧ live toggle through volatile holders + syncVolatileConfig
// ---------------------------------------------------------------------------

test('⑧ volatile holders flip the gate live without reload (off → on → off)', async () => {
  await withTempDir(async dir => {
    const prompts = []
    const jev = makeJevFetch({ noul: 0.9 })
    const holders = {
      jevEnabled: volatile(false),
      jevBaseUrl: volatile(''),
      jevModel: volatile(''),
      jevKey: volatile(''),
      jevTimeoutMs: volatile(10_000),
      jevScoreThreshold: volatile(0.5),
    }
    const { runtime } = await makeRuntime(dir, {
      prompts,
      fetchImpl: jev.fetchImpl,
      config: holders,
    })
    runtime.syncVolatileConfig()

    // off: digest wakes as before
    await flush(runtime, digestItem(groupRecords(), 'd1'))
    assert.equal(jev.count, 0)
    assert.equal(prompts.length, 1)
    assert.equal(runtime.lastJevDecision, undefined)

    // configure and turn on; syncVolatileConfig must not need any jev side effect
    holders.jevEnabled.set(true)
    holders.jevBaseUrl.set(JEV_URL)
    holders.jevModel.set('jev-model-a')
    holders.jevKey.set(JEV_KEY)
    runtime.syncVolatileConfig()
    await flush(runtime, digestItem(groupRecords(), 'd2'))
    assert.equal(jev.count, 1, 'enabled live: digest is scored')
    assert.equal(prompts.length, 2)
    assert.equal(runtime.lastJevDecision.outcome, 'wake')
    assert.equal(prompts[1].content[0].text.startsWith('本轮jev判断需要回复（jev 置信度 0.90），消息摘要如下：\n'), true)

    // threshold flips live: the same 0.9 score now filters
    holders.jevScoreThreshold.set(0.95)
    await flush(runtime, digestItem(groupRecords(), 'd3'))
    assert.equal(jev.count, 2)
    assert.equal(prompts.length, 2, 'raised threshold filters without waking')
    assert.equal(runtime.lastJevDecision.outcome, 'filtered')
    assert.equal(inboxItems(runtime).length, 0)

    // off again: no fetch and normal wake (threshold still high)
    holders.jevEnabled.set(false)
    runtime.syncVolatileConfig()
    await flush(runtime, digestItem(groupRecords(), 'd4'))
    assert.equal(jev.count, 2, 'disabled live: no more jev calls')
    assert.equal(prompts.length, 3)
    assert.equal(prompts[2].content[0].text.startsWith('本轮jev判断'), false, 'off returns to the plain digest')
  })
})
