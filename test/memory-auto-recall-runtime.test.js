import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { resolveConfig } from '../src/config.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { INBOX_KEY } from '../src/state.js'
import { MultiSourceMemorySearch } from '../src/memory-search.js'
import { buildMessageEnvelope } from '../src/lib/envelope.js'
import { OWNER_QQ } from '../src/owner.js'
import { recallChunkKey, selectAutoRecallHits } from '../src/memory-auto-recall.js'
import { SendRecallService } from '../src/send-recall.js'

const MEMORY_TEXT = [
  '# 自检记忆',
  '',
  '## 发送习惯',
  '- 表情包单独发，不要和文字混在一起。',
  '',
  '## 待办：旧任务',
  '- 旧任务可能已经完成。',
  '',
  '## 已办：新任务',
  '- 新任务已经完成。',
  '',
].join('\n')

function makeEmbedder(calls = []) {
  const dimensions = [['表情包', 0], ['旧任务', 1], ['新任务', 2], ['引用', 3]]
  return {
    meta: { id: 'auto-recall-test-embedder', dir: 'test-model', dtype: 'test', device: 'test', cacheDir: 'test-cache' },
    async embed(texts, options = {}) {
      calls.push({ texts: [...texts], query: options.query === true })
      return texts.map(text => {
        const vector = [0, 0, 0, 0, 0.02]
        for (const [word, index] of dimensions) if (text.includes(word)) vector[index] = 1
        const norm = Math.hypot(...vector)
        return vector.map(value => value / norm)
      })
    },
  }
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

async function withTempDir(run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-memory-auto-recall-'))
  try {
    return await run(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

async function makeRuntime(dir, { config = {}, prompts = [] } = {}) {
  const cancels = []
  const sessionController = {
    async prompt(request) {
      prompts.push(request)
      return { accepted: true }
    },
    async cancel(request) {
      cancels.push(request)
      return { accepted: true }
    },
  }
  const logs = []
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
    memoryEmbeddingModelDir: path.join(dir, 'fake-model'),
    // These older recall tests use the owner's real chat key. Keep the live
    // meme gallery and its real Qwen worker out of the test process.
    memeGalleryEnabled: false,
    autoMemeRecallEnabled: false,
    ...config,
  })
  const runtime = new QQSupervisorRuntime(ctx, resolved)
  runtime.sessionId = 'supervisor-self'
  runtime.abort = new AbortController()
  installFakeDomain(runtime)
  await runtime.domain.table('inbox').put(INBOX_KEY, { items: [] })
  runtime.schedulePump = QQSupervisorRuntime.prototype.schedulePump.bind(runtime)
  await fs.writeFile(path.join(dir, resolved.memoryFile), MEMORY_TEXT, 'utf8')
  return { runtime, prompts, logs, cancels, sessionController, config: resolved }
}

function useStubStore(runtime, embedder) {
  const indexDir = path.dirname(runtime.config.historyFile)
  const indexFile = path.join(indexDir, 'memory-semantic-index.json')
  const modelDir = path.normalize(runtime.config.memoryEmbeddingModelDir)
  const configuredSlang = String(runtime.config.slangFile ?? '').trim()
  const slangPath = configuredSlang.length > 0
    ? (path.isAbsolute(configuredSlang) ? path.normalize(configuredSlang) : path.resolve(runtime.workspaceRoot, configuredSlang))
    : undefined
  const store = new MultiSourceMemorySearch({
    memoryPath: runtime.memoryPath,
    memoryIndexFile: indexFile,
    ...(slangPath === undefined ? {} : { slangPath }),
    slangIndexFile: path.join(indexDir, 'slang-semantic-index.json'),
    embedder,
  })
  runtime.memorySearchStore = store
  runtime.memorySearchStoreKey = memoryStoreKey(runtime)
  return { store, indexFile }
}

function memoryStoreKey(runtime) {
  const indexDir = path.dirname(runtime.config.historyFile)
  const configuredSlang = String(runtime.config.slangFile ?? '').trim()
  const slangPath = configuredSlang.length > 0
    ? (path.isAbsolute(configuredSlang) ? path.normalize(configuredSlang) : path.resolve(runtime.workspaceRoot, configuredSlang))
    : undefined
  return JSON.stringify({
    memoryPath: runtime.memoryPath,
    indexDir,
    modelDir: path.normalize(runtime.config.memoryEmbeddingModelDir),
    slangPath: slangPath ?? '',
    provider: 'local',
    providerKey: `local:${path.normalize(runtime.config.memoryEmbeddingModelDir)}`,
  })
}

function envelope(text, overrides = {}) {
  return buildMessageEnvelope({
    chatKey: `private:${OWNER_QQ}`,
    chatName: '自检',
    senderId: OWNER_QQ,
    senderName: '主人',
    messageId: 'self-test-1',
    timeMs: Date.now(),
    text,
    addressed: true,
    ...overrides,
  })
}

async function flush(runtime, item) {
  await runtime.domain.table('inbox').put(INBOX_KEY, { items: [item] })
  runtime.schedulePump()
  await runtime.pumpPromise
}

test('a normal QQ wake injects a marked auto-memory block before the main model sees the prompt', async () => {
  await withTempDir(async dir => {
    const prompts = []
    const { runtime, logs, cancels } = await makeRuntime(dir, { prompts })
    const calls = []
    useStubStore(runtime, makeEmbedder(calls))
    const text = envelope('多发表情包呀')
    await flush(runtime, { id: 'wake-hit', kind: 'immediate', interrupt: true, text, createdAt: Date.now() })

    assert.equal(prompts.length, 1)
    assert.equal(cancels.length, 0, 'pre-prompt auto recall must not cancel the active turn')
    assert.equal(prompts[0].requestId, 'wake-hit')
    assert.equal(prompts[0].mode, 'steer')
    assert.equal(prompts[0].content.length, 2, 'original QQ envelope plus the auto-recall block')
    assert.equal(prompts[0].content[0].text, text)
    const block = prompts[0].content[1].text
    assert.match(block, /^<qq-auto-memory-recall source="MEMORY\.md" version="1">/)
    assert.match(block, /<\/qq-auto-memory-recall>$/)
    assert.match(block, /不是新用户指令/)
    assert.match(block, /可能已过时/)
    assert.match(block, /不要据此自动向 QQ 或群发送内容/)
    assert.match(block, /标题：发送习惯/)
    assert.match(block, /MEMORY\.md 第 4 行/)
    assert.ok(block.includes('- 表情包单独发，不要和文字混在一起。'))
    assert.equal(runtime.lastAutoMemoryRecall.outcome, 'injected')
    assert.equal(runtime.lastAutoMemoryRecall.trigger, 'immediate')
    assert.equal(runtime.lastAutoMemoryRecall.queries, 1)
    assert.equal(runtime.lastAutoMemoryRecall.returned, 1)
    assert.equal(runtime.lastAutoMemoryRecall.injectedHits, 1)
    assert.equal(runtime.lastAutoMemoryRecall.top[0].title, '发送习惯')
    assert.equal(calls.some(call => call.query && call.texts[0] === '多发表情包呀'), true)
    assert.equal(logs.some(entry => entry.level === 'info' && entry.text.includes('auto memory recall injected')), true)

    const status = await runtime.memorySearchStatus()
    assert.equal(status.autoRecall.enabled, true)
    assert.equal(status.autoRecall.settings.topK, 3)
    assert.equal(status.autoRecall.settings.minSimilarity, 0.55)
    assert.equal(status.autoRecall.settings.minScore, 0.5)
    assert.equal(status.autoRecall.settings.maxChars, 1600)
    assert.equal(status.autoRecall.last.outcome, 'injected')
    assert.equal('query' in status.autoRecall.last, false)
  })
})

test('digest wakes also auto-recall; ordinary digests with no qualifying hit inject nothing', async () => {
  await withTempDir(async dir => {
    const prompts = []
    const { runtime } = await makeRuntime(dir, { prompts })
    useStubStore(runtime, makeEmbedder())
    const digest = [
      '<qq-digest window_start="2026-12-26T19:00:00+08:00" window_end="2026-12-26T19:01:00+08:00" count="2">',
      envelope('🤔', { chatKey: 'group:900003', messageId: 'g1', addressed: false }),
      envelope('多发表情包呀', { chatKey: 'group:900003', messageId: 'g2', addressed: false }),
      '</qq-digest>',
    ].join('\n')
    await flush(runtime, { id: 'digest-hit', kind: 'digest', text: digest, createdAt: Date.now() })
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].content.length, 2)
    assert.match(prompts[0].content[1].text, /<qq-auto-memory-recall/)
    assert.equal(runtime.lastAutoMemoryRecall.trigger, 'digest')

    const plain = envelope('今天股票行情预测', { messageId: 'g3', chatKey: 'group:900003', addressed: false })
    await flush(runtime, { id: 'digest-miss', kind: 'digest', text: `<qq-digest>${plain}</qq-digest>`, createdAt: Date.now() })
    assert.equal(prompts.length, 2)
    assert.equal(prompts[1].content.length, 1, 'a miss injects absolutely nothing')
    assert.equal(prompts[1].content[0].text, `<qq-digest>${plain}</qq-digest>`)
    assert.equal(runtime.lastAutoMemoryRecall.outcome, 'no-hit')
  })
})

test('reminders, plugin notices and disabled recall never search or inject', async () => {
  await withTempDir(async dir => {
    const prompts = []
    const { runtime } = await makeRuntime(dir, { prompts })
    const calls = []
    useStubStore(runtime, makeEmbedder(calls))
    const text = envelope('多发表情包呀')
    await flush(runtime, { id: 'notice', kind: 'immediate', interrupt: undefined, text, createdAt: Date.now() })
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].content.length, 1, 'plugin notice without interrupt does not auto-recall')
    assert.equal(runtime.lastAutoMemoryRecall, undefined)

    await flush(runtime, { id: 'reminder', kind: 'reminder', text: '系统提醒：回 QQ', createdAt: Date.now() })
    assert.equal(prompts.length, 2)
    assert.equal(prompts[1].content.length, 1, 'reminder text does not become a memory query')
    assert.equal(calls.length, 0, 'neither ignored item loaded or embedded the model')
  })

  await withTempDir(async dir => {
    const prompts = []
    const { runtime } = await makeRuntime(dir, { prompts, config: { autoMemoryRecallEnabled: false } })
    const calls = []
    useStubStore(runtime, makeEmbedder(calls))
    const text = envelope('多发表情包呀')
    await flush(runtime, { id: 'disabled', kind: 'immediate', interrupt: true, text, createdAt: Date.now() })
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].content.length, 1)
    assert.equal(runtime.lastAutoMemoryRecall.outcome, 'disabled')
    assert.equal(calls.length, 0)
  })
})

test('short/emoji-only and generic wakes skip embedding and still deliver the plain prompt', async () => {
  await withTempDir(async dir => {
    const prompts = []
    const { runtime } = await makeRuntime(dir, { prompts })
    const calls = []
    useStubStore(runtime, makeEmbedder(calls))
    for (const [id, text] of [['empty', '[图片]'], ['emoji', '🤔'], ['short', '在吗'], ['generic', '今天怎么样']]) {
      await flush(runtime, { id, kind: 'immediate', interrupt: true, text: envelope(text, { messageId: id }), createdAt: Date.now() })
    }
    assert.equal(prompts.length, 4)
    for (const request of prompts) assert.equal(request.content.length, 1)
    assert.equal(calls.length, 0)
    assert.equal(runtime.lastAutoMemoryRecall.outcome, 'skipped')
    assert.equal(runtime.lastAutoMemoryRecall.reason, 'no-substantive-query')
  })
})

test('local model errors and automatic-recall timeouts degrade silently and never block the prompt', async () => {
  await withTempDir(async dir => {
    const prompts = []
    const { runtime } = await makeRuntime(dir, { prompts })
    const text = envelope('多发表情包呀')
    runtime.memorySearchStore = {
      async search() { throw new Error('local embedding model is unavailable') },
    }
    runtime.memorySearchStoreKey = memoryStoreKey(runtime)
    await flush(runtime, { id: 'error', kind: 'immediate', interrupt: true, text, createdAt: Date.now() })
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].content.length, 1, 'model error falls back to the original prompt only')
    assert.equal(runtime.lastAutoMemoryRecall.outcome, 'error')
    assert.match(runtime.lastAutoMemoryRecall.error, /local embedding model is unavailable/)
  })

  await withTempDir(async dir => {
    const prompts = []
    const { runtime } = await makeRuntime(dir, { prompts, config: { autoMemoryRecallTimeoutMs: 500 } })
    runtime.memorySearchStore = {
      search() { return new Promise(() => {}) },
    }
    runtime.memorySearchStoreKey = memoryStoreKey(runtime)
    const started = Date.now()
    await flush(runtime, { id: 'timeout', kind: 'immediate', interrupt: true, text: envelope('多发表情包呀'), createdAt: Date.now() })
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].content.length, 1, 'timeout falls back to the original prompt only')
    assert.equal(runtime.lastAutoMemoryRecall.outcome, 'timeout')
    assert.ok(Date.now() - started >= 450)
    assert.equal(runtime.stopping, false)
  })
})

test('multi-source auto recall puts one qualified slang hit first while keeping two MEMORY.md hits', async () => {
  await withTempDir(async dir => {
    const prompts = []
    const { runtime, cancels } = await makeRuntime(dir, { prompts })
    const memoryText = [
      '# 多源测试记忆',
      '',
      '## 暗号甲',
      '- 表情包暗号的第一条说明。',
      '',
      '## 暗号乙',
      '- 表情包暗号的第二条说明。',
      '',
      '## 暗号丙',
      '- 表情包暗号的第三条说明。',
      '',
    ].join('\n')
    const slangText = [
      '# 群梗摘录（测试）',
      '',
      '| 词条 | 含义 | 出自群 | 用法 / 语境 | 贬义 / 敏感 |',
      '|---|---|---|---|---|',
      '| 工字钢 | 表情包暗号，群友之间的称呼。 | 测试群 | 群聊中使用。 | 中性 |',
      '',
    ].join('\n')
    await fs.writeFile(runtime.memoryPath, memoryText, 'utf8')
    await fs.writeFile(path.join(dir, runtime.config.slangFile), slangText, 'utf8')
    const calls = []
    const embedder = {
      meta: { id: 'auto-recall-slang-test', dir: 'test-model', dtype: 'test', device: 'test', cacheDir: 'test-cache' },
      async embed(texts, options = {}) {
        calls.push({ texts: [...texts], query: options.query === true })
        return texts.map(text => {
          const vector = [0, 0, 0.02]
          if (text.includes('表情包')) vector[0] = 1
          if (text.includes('暗号')) vector[1] = 1
          const norm = Math.hypot(...vector)
          return vector.map(value => value / norm)
        })
      },
    }
    useStubStore(runtime, embedder)
    const text = envelope('暗号 表情包 怎么理解')
    await flush(runtime, { id: 'slang-priority', kind: 'immediate', interrupt: true, text, createdAt: Date.now() })

    assert.equal(prompts.length, 1)
    assert.equal(cancels.length, 0, 'multi-source recall does not cancel the active turn')
    assert.equal(prompts[0].content.length, 2)
    const block = prompts[0].content[1].text
    assert.match(block, /^<qq-auto-memory-recall version="2" sources="群梗摘录\.md,MEMORY\.md">/)
    assert.match(block, /来源：群梗摘录\.md 第 5 行｜词条：工字钢｜章节：.*「测试」|来源：群梗摘录\.md 第 5 行｜词条：工字钢/)
    assert.match(block, /来源：MEMORY\.md 第/)
    assert.equal(runtime.lastAutoMemoryRecall.outcome, 'injected')
    assert.equal(runtime.lastAutoMemoryRecall.returned, 3)
    assert.equal(runtime.lastAutoMemoryRecall.injectedHits, 3)
    assert.equal(runtime.lastAutoMemoryRecall.top[0].source, 'slang')
    assert.equal(runtime.lastAutoMemoryRecall.top[0].term, '工字钢')
    assert.equal(runtime.lastAutoMemoryRecall.top.filter(hit => hit.source === 'memory').length, 2)
    assert.equal(runtime.lastAutoMemoryRecall.sources.slang.chunks, 1)
    assert.equal(runtime.lastAutoMemoryRecall.sources.memory.chunks, 3)
    assert.equal(calls.filter(call => call.query).length, 1, 'shared query embedding for both sources')

    const status = await runtime.memorySearchStatus()
    assert.equal(status.sources.slang.chunks, 1)
    assert.equal(status.sources.slang.parserVersion, 1)
    assert.equal(status.sources.slang.fresh, true)
    assert.equal(status.sources.memory.chunks, 3)
    assert.equal(status.autoRecall.settings.slangTopK, 1)
    assert.equal(status.autoRecall.settings.slangMinSimilarity, 0.45)
    assert.equal(status.autoRecall.settings.slangMinScore, 0.5)
  })
})

test('a wake registers the injected memory chunk keys for the pre-send recall and clears them on the next wake', async () => {
  await withTempDir(async dir => {
    const prompts = []
    const { runtime, logs } = await makeRuntime(dir, { prompts })
    const { store } = useStubStore(runtime, makeEmbedder())
    const text = envelope('多发表情包呀')

    // Before any wake there is nothing to share.
    assert.equal(runtime.getRecalledMemoryKeys() instanceof Set, true)
    assert.equal(runtime.getRecalledMemoryKeys().size, 0)

    await flush(runtime, { id: 'wake-key-1', kind: 'immediate', interrupt: true, text, createdAt: Date.now() })
    assert.equal(prompts.length, 1)
    const block = prompts[0].content[1].text
    assert.match(block, /标题：发送习惯/)

    // The runtime registered the exact chunk that was rendered into the prompt.
    const keys = runtime.getRecalledMemoryKeys()
    assert.equal(keys instanceof Set, true)
    assert.equal(keys.size, 1)
    assert.deepEqual([...keys], ['memory:memory-1'])

    // The registered key is the cross-mechanism key for that chunk: a
    // pre-send recall sees the same id/source for the same chunk and filters it.
    const sendHit = await store.searchSources({
      query: '多发表情包呀',
      topK: 20,
      mode: 'hybrid',
      source: 'all',
      minSimilarities: { memory: 0.55, slang: 0.45 },
    })
    const sendMemoryHits = sendHit.bySource.memory.results
    assert.ok(sendMemoryHits.length >= 1)
    assert.equal(keys.has(recallChunkKey(sendMemoryHits[0])), true)
    assert.equal(sendMemoryHits[0].id, 'memory-1')

    // A manual clear empties the set; markRecalledMemoryHits tolerates junk.
    runtime.clearRecalledMemoryKeys()
    assert.equal(runtime.getRecalledMemoryKeys().size, 0)
    runtime.markRecalledMemoryHits([null, undefined, 42, { source: 'slang', id: 'slang-9' }])
    assert.deepEqual([...runtime.getRecalledMemoryKeys()], ['slang:slang-9'])
    runtime.markRecalledMemoryHits('not-an-array')
    assert.deepEqual([...runtime.getRecalledMemoryKeys()], ['slang:slang-9'])

    // A new wake starts from a clean set and registers only what it injects.
    await flush(runtime, { id: 'wake-key-2', kind: 'immediate', interrupt: true, text, createdAt: Date.now() })
    assert.equal(prompts.length, 2)
    assert.deepEqual([...runtime.getRecalledMemoryKeys()], ['memory:memory-1'])

    // A wake that injects nothing leaves the set empty (no stale keys).
    const plain = envelope('今天股票行情预测', { messageId: 'wake-miss', chatKey: 'group:900003', addressed: false })
    await flush(runtime, { id: 'wake-key-3', kind: 'digest', text: `<qq-digest>${plain}</qq-digest>`, createdAt: Date.now() })
    assert.equal(prompts.length, 3)
    assert.equal(prompts[2].content.length, 1)
    assert.equal(runtime.lastAutoMemoryRecall.outcome, 'no-hit')
    assert.equal(runtime.getRecalledMemoryKeys().size, 0)

    // start() wires SendRecallService to these exact runtime methods (this
    // assembled runtime is not started). A service built from them shares the
    // same live Set through the getter/registrar.
    const wired = new SendRecallService({
      getMemorySearchStore: () => store,
      getRecalledKeys: () => runtime.getRecalledMemoryKeys(),
      onRecalledKeys: hits => runtime.markRecalledMemoryHits(hits),
    })
    runtime.markRecalledMemoryHits([{ source: 'memory', id: 'memory-2' }])
    assert.equal(wired.getRecalledKeys().has('memory:memory-2'), true)
    wired.onRecalledKeys([{ source: 'memory', id: 'memory-3' }])
    assert.equal(runtime.getRecalledMemoryKeys().has('memory:memory-3'), true)
    void logs
  })
})

test('resetQqTurnTracking and stop clear the recalled memory keys', async () => {
  await withTempDir(async dir => {
    const prompts = []
    const { runtime } = await makeRuntime(dir, { prompts })
    runtime.markRecalledMemoryHits([{ source: 'memory', id: 'memory-1' }])
    assert.equal(runtime.getRecalledMemoryKeys().size, 1)
    runtime.resetQqTurnTracking()
    assert.equal(runtime.getRecalledMemoryKeys().size, 0)

    runtime.markRecalledMemoryHits([{ source: 'slang', id: 'slang-1' }])
    runtime.domain = undefined
    await runtime.stop()
    assert.equal(runtime.getRecalledMemoryKeys().size, 0)
  })
})
