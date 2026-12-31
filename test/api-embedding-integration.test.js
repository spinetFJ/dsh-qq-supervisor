/**
 * Integration tests for the remote embedding API wiring: provider selection
 * (API vs local fail-open), status/availability without local model files,
 * index rebuild on model/dimension change, modal index modelId, send-recall
 * prompt mapping and live provider switching in syncVolatileConfig.
 *
 * Everything is deterministic and offline: the OpenAI-compatible endpoint is
 * served by an injected fake fetch, and the local ONNX model / Python worker
 * are never loaded (local paths point at nonexistent directories).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import { resolveConfig } from '../src/config.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { QQHistoryStore } from '../src/history.js'
import { ApiEmbedder } from '../src/api-embedder.js'
import { MultiSourceMemorySearch } from '../src/memory-search.js'
import { SendRecallService } from '../src/send-recall.js'
import {
  QwenTextEmbedder,
  SEND_RECALL_DOCUMENT_PROMPT,
  SEND_RECALL_QUERY_PROMPT,
} from '../src/send-recall-vl.js'
import { makeFakeCtx, withTempDir } from './helpers/harness.js'

const API_KEY = 'sk-test-secret-value'
const OPENAI_BASE = 'https://embed.example.test/v1'

/** Shape of cordis' Volatile<T> handed to apply() as a Config field. */
function volatile(initial) {
  let value = initial
  return { get: () => value, set: next => { value = next } }
}

/** Deterministic OpenAI-compatible embedding fetch: one fixed vector per input. */
function makeFakeFetch() {
  const calls = []
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}'))
    calls.push({ url: String(url), body, headers: init?.headers })
    const inputs = Array.isArray(body.input) ? body.input : []
    return new Response(JSON.stringify({
      data: inputs.map((_, index) => ({ index, embedding: [0.6, 0.8, 0.1, 0.2] })),
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return { fetchImpl, calls }
}

function apiConfig(dir, overrides = {}) {
  return {
    cwd: dir,
    historyFile: path.join(dir, 'state', 'history.sqlite'),
    transport: 'client',
    wsUrl: '',
    mediaDownload: false,
    memeGalleryEnabled: false,
    autoMemeRecallEnabled: false,
    autoMemoryRecallEnabled: false,
    autoHistoryRecallEnabled: false,
    historySemanticEnabled: false,
    stickerEmbeddingEnabled: false,
    sessionCompletionNotify: false,
    memoryEmbeddingModelDir: path.join(dir, 'no-local-model'),
    stickerEmbeddingModelDir: path.join(dir, 'no-local-sticker-model'),
    apiEmbeddingEnabled: true,
    apiEmbeddingFormat: 'openai',
    apiEmbeddingBaseUrl: OPENAI_BASE,
    apiEmbeddingModel: 'test-embed-small',
    apiEmbeddingKey: API_KEY,
    apiEmbeddingDimensions: 4,
    ...overrides,
  }
}

function makeRuntime(ctx, config) {
  const runtime = new QQSupervisorRuntime(ctx, config)
  runtime.started = true
  runtime.stopping = false
  runtime.sessionId = 'supervisor-api'
  runtime.client = { actionTimeoutMs: 15_000, stop: async () => {} }
  return runtime
}

async function writeMemory(dir) {
  await fs.writeFile(path.join(dir, 'MEMORY.md'), [
    '# 记忆',
    '',
    '## 部署',
    '服务器部署在东京，线上端口 8080。',
    '',
    '## 偏好',
    '用户喜欢深夜写代码，喝无糖乌龙茶。',
    '',
  ].join('\n'), 'utf8')
}

async function cleanup(runtime) {
  try { await runtime.historySemanticSetupTask } catch { /* logged by the runtime */ }
  try { await runtime.historySemanticIndex?.stop() } catch { /* ignore */ }
  runtime.historySemanticIndex = undefined
  runtime.historySemanticIndexKey = undefined
  try { runtime.offHistoryArchiveChange?.() } catch { /* ignore */ }
  runtime.offHistoryArchiveChange = undefined
  // Ensure any setup chain started by a live switch has finished and released
  // its SQLite handle before the temp dir is removed.
  try { await runtime.historySemanticSetupTask } catch { /* logged by the runtime */ }
  try { await runtime.historySemanticIndex?.stop() } catch { /* ignore */ }
  runtime.historySemanticIndex = undefined
  runtime.historySemanticIndexKey = undefined
  try { await runtime.stickerMigration } catch { /* ignore */ }
  try { await runtime.volatileMirrorTask } catch { /* ignore */ }
  runtime.historyStore?.close()
  runtime.historyStore = undefined
  for (let round = 0; round < 2; round += 1) await new Promise(resolve => setImmediate(resolve))
  for (let round = 0; round < 2; round += 1) await new Promise(resolve => setImmediate(resolve))
  runtime.started = false
}

// ---------------------------------------------------------------------------
// Selection: API when fully configured, fail-open to local otherwise.
// ---------------------------------------------------------------------------

test('resolveTextEmbedder picks the API embedder when enabled and complete', async () => {
  await withTempDir(async dir => {
    const { fetchImpl } = makeFakeFetch()
    const runtime = makeRuntime(makeFakeCtx(), apiConfig(dir))
    runtime.fetchImpl = fetchImpl
    try {
      const selected = await runtime.resolveTextEmbedder()
      assert.equal(selected.provider, 'api')
      assert.ok(selected.embedder instanceof ApiEmbedder)
      assert.equal(selected.embedder.meta.id, 'api:openai:test-embed-small@d4')
      assert.equal(selected.embedder.meta.dir, OPENAI_BASE)
      assert.equal(selected.embedder.meta.dtype, 'api')
      assert.equal(selected.embedder.apiKey, API_KEY)
      assert.equal(selected.key, `api:openai:test-embed-small@d4|${OPENAI_BASE}`)

      // The text index store is built over the API embedder and a provider-aware cache key.
      const store = await runtime.getMemorySearchStore()
      assert.ok(store.embedder instanceof ApiEmbedder)
      assert.ok(runtime.memorySearchStoreKey.includes(`"provider":"api"`))
      assert.ok(runtime.memorySearchStoreKey.includes(selected.key))
    } finally {
      await cleanup(runtime)
    }
  })
})

test('incomplete API config fails open to the local embedder with a warning', async () => {
  await withTempDir(async dir => {
    const logs = []
    const ctx = makeFakeCtx()
    ctx.logger = { info() {}, warn: (...args) => logs.push(args.join(' ')), error() {} }
    const cases = [
      ['missing key', { apiEmbeddingKey: '' }],
      ['missing model', { apiEmbeddingModel: '   ' }],
      ['missing baseUrl', { apiEmbeddingBaseUrl: '' }],
      ['invalid baseUrl', { apiEmbeddingBaseUrl: 'not a url' }],
      ['disabled', { apiEmbeddingEnabled: false }],
    ]
    for (const [label, overrides] of cases) {
      logs.length = 0
      const runtime = makeRuntime(ctx, apiConfig(dir, overrides))
      try {
        const selected = await runtime.resolveTextEmbedder()
        assert.equal(selected.provider, 'local', label)
        assert.notEqual(selected.embedder.meta?.dtype, 'api', label)
        assert.equal(selected.key, `local:${selected.modelDir}`)
        if (label === 'disabled') {
          assert.equal(logs.some(line => line.includes('API embedding')), false, 'disabled API is silent')
        } else {
          assert.ok(logs.some(line => line.includes('falling back to the local memory embedding model')), `${label} logs a fail-open warning`)
          assert.ok(!logs.some(line => line.includes(API_KEY)), 'warning never logs the API key')
        }
      } finally {
        await cleanup(runtime)
      }
    }
  })
})

test('resolveMultimodalEmbedder reuses one ApiEmbedder instance and falls back to the local worker', async () => {
  await withTempDir(async dir => {
    const { fetchImpl } = makeFakeFetch()
    const runtime = makeRuntime(makeFakeCtx(), apiConfig(dir))
    runtime.fetchImpl = fetchImpl
    try {
      const first = runtime.resolveMultimodalEmbedder()
      const second = runtime.resolveMultimodalEmbedder()
      assert.equal(first.provider, 'api')
      assert.ok(first.embedder instanceof ApiEmbedder)
      assert.equal(first.modelId, 'api:openai:test-embed-small@d4')
      assert.equal(first.modelDir, OPENAI_BASE)
      assert.equal(first.embedder, second.embedder, 'shared instance, not a new embedder per call')
    } finally {
      await cleanup(runtime)
    }
  })
  await withTempDir(async dir => {
    // Missing key: multimodal selection must not construct a real Python worker here.
    const runtime = makeRuntime(makeFakeCtx(), apiConfig(dir, { apiEmbeddingKey: '' }))
    try {
      let created = 0
      runtime.embeddingService.getStickerEmbeddingWorker = () => { created += 1; return { marker: 'local-worker' } }
      const selected = runtime.resolveMultimodalEmbedder()
      assert.equal(selected.provider, 'local')
      assert.equal(selected.modelId, undefined)
      assert.equal(selected.embedder.marker, 'local-worker')
      assert.equal(selected.modelDir, path.join(dir, 'no-local-sticker-model'))
      assert.equal(created, 1)
    } finally {
      await cleanup(runtime)
    }
  })
})

// ---------------------------------------------------------------------------
// Status / availability in API mode (no local model files on disk).
// ---------------------------------------------------------------------------

test('qq_memory status reports the API model available without checking local model files', async () => {
  await withTempDir(async dir => {
    await writeMemory(dir)
    const { fetchImpl, calls } = makeFakeFetch()
    const runtime = makeRuntime(makeFakeCtx(), apiConfig(dir))
    runtime.fetchImpl = fetchImpl
    try {
      const status = await runtime.memorySearchStatus()
      assert.equal(status.model.provider, 'api')
      assert.equal(status.model.id, 'api:openai:test-embed-small@d4')
      assert.equal(status.model.dir, OPENAI_BASE)
      assert.equal(status.model.dtype, 'api')
      assert.equal(status.model.available, true, 'API model is available without local files')
      assert.deepEqual(status.model.missing, [])
      assert.equal(status.sources.slang.model.provider, 'api')
      assert.equal(status.sources.slang.model.available, true)
      assert.equal(calls.length, 0, 'status never calls the network')

      // A real search builds the index through the API (plaintext key goes only into the header).
      const result = await runtime.memorySearch({ query: '服务器部署在哪里', topK: 1 })
      assert.equal(result.returned, 1)
      assert.equal(result.index.model.id, 'api:openai:test-embed-small@d4')
      assert.equal(result.index.model.dtype, 'api')
      assert.ok(calls.length > 0)
      assert.equal(calls[0].url, `${OPENAI_BASE}/embeddings`)
      assert.equal(calls[0].headers.Authorization, `Bearer ${API_KEY}`)
      assert.equal(calls[0].body.model, 'test-embed-small')
      assert.equal(calls[0].body.dimensions, 4)
    } finally {
      await cleanup(runtime)
    }
  })
})

test('local mode keeps the on-disk model file availability check', async () => {
  await withTempDir(async dir => {
    await writeMemory(dir)
    const runtime = makeRuntime(makeFakeCtx(), apiConfig(dir, { apiEmbeddingEnabled: false }))
    try {
      const status = await runtime.memorySearchStatus()
      assert.equal(status.model.provider, 'local')
      assert.equal(status.model.available, false)
      assert.ok(status.model.missing.includes('config.json'))
      assert.ok(status.model.missing.includes('onnx/model_quantized.onnx'))
    } finally {
      await cleanup(runtime)
    }
  })
})

// ---------------------------------------------------------------------------
// Index rebuild on provider/model/dimension change; modelKey carries the API id.
// ---------------------------------------------------------------------------

test('memory index modelKey carries the API provider identity and rebuilds when model or dimensions change', async () => {
  await withTempDir(async dir => {
    await writeMemory(dir)
    const { fetchImpl } = makeFakeFetch()
    const runtime = makeRuntime(makeFakeCtx(), apiConfig(dir))
    runtime.fetchImpl = fetchImpl
    try {
      const first = await runtime.memorySearch({ query: '服务器部署在哪里', topK: 1 })
      const firstIndex = first.indexes.memory
      const firstKey = firstIndex.model.modelKey
      assert.ok(firstKey.startsWith('api:openai:test-embed-small@d4|'), `modelKey starts with the API id: ${firstKey}`)
      assert.ok(firstKey.includes(OPENAI_BASE))
      assert.ok(firstKey.includes('|api|api|'), 'dtype/device are api')
      assert.equal(firstIndex.rebuilt, true)
      assert.equal(first.indexes.memory.model.provider, 'api')
      assert.equal(firstIndex.chunks, 2, 'the two memory sections are chunked')
      assert.equal(firstIndex.newChunks, 2, 'both chunks are embedded through the API')
      assert.equal(first.returned, 1, 'the fixed vector clears hybrid similarity for the memory chunks')
      // Same model again: cached index is reused, no re-embedding.
      const second = await runtime.memorySearch({ query: '服务器部署在哪里', topK: 1 })
      assert.equal(second.indexes.memory.rebuilt, false)
      assert.equal(second.indexes.memory.newChunks, 0)

      // Switch to a different model: the cached index is not fresh, everything is rebuilt.
      runtime.config.apiEmbeddingModel = 'test-embed-large'
      const third = await runtime.memorySearch({ query: '服务器部署在哪里', topK: 1 })
      assert.notEqual(third.indexes.memory.model.modelKey, firstKey)
      assert.ok(third.indexes.memory.model.modelKey.startsWith('api:openai:test-embed-large@d4|'))
      assert.equal(third.indexes.memory.rebuilt, true)
      assert.equal(third.indexes.memory.reusedChunks, 0, 'vectors from another model are never reused')
      assert.equal(third.indexes.memory.newChunks, third.indexes.memory.chunks)

      // Switch to explicit dimensions: same model name, different @d suffix -> rebuild again.
      runtime.config.apiEmbeddingDimensions = 8
      const fourth = await runtime.memorySearch({ query: '服务器部署在哪里', topK: 1 })
      assert.ok(fourth.indexes.memory.model.modelKey.startsWith('api:openai:test-embed-large@d8|'))
      assert.equal(fourth.indexes.memory.rebuilt, true)
      assert.equal(fourth.indexes.memory.reusedChunks, 0)
      assert.notEqual(fourth.indexes.memory.model.modelKey, third.indexes.memory.model.modelKey)
    } finally {
      await cleanup(runtime)
    }
  })
})

test('history semantic index uses the API embedder and rebuilds when the API model changes', async () => {
  await withTempDir(async dir => {
    const { fetchImpl, calls } = makeFakeFetch()
    const config = apiConfig(dir, { historySemanticEnabled: true })
    const runtime = makeRuntime(makeFakeCtx(), config)
    runtime.fetchImpl = fetchImpl
    runtime.historyStore = new QQHistoryStore(config.historyFile).open()
    runtime.historyStore.insert({
      chatKey: 'group:30001', chatName: '测试群', messageId: 'm1', senderId: '20001', senderName: '甲',
      timeMs: 1_700_000_000_000, text: '今天部署了东京服务器', addressed: true, isSelf: false,
    })
    try {
      runtime.syncVolatileConfig() // seeds the provider fingerprint
      await runtime.setupHistorySemanticIndex()
      const index = runtime.historySemanticIndex
      assert.ok(index !== undefined)
      assert.ok(index.embedder instanceof ApiEmbedder)
      assert.ok(index.modelKey().startsWith('api:openai:test-embed-small@d4|'))
      await index.whenIdle()
      const status = await index.status()
      assert.equal(status.model.id, 'api:openai:test-embed-small@d4')
      assert.equal(status.model.dir, OPENAI_BASE, 'API dir is kept as the canonical URL, not resolved as a filesystem path')
      assert.equal(status.modelKey.startsWith('api:openai:test-embed-small@d4|'), true)
      assert.equal(status.chunks > 0, true)
      assert.ok(calls.length > 0)

      // Provider change via live sync: old index is stopped, a fresh index with
      // the new API model is built (full rebuild because modelKey changed).
      const before = runtime.historySemanticIndex
      runtime.config.apiEmbeddingModel = 'test-embed-v2'
      runtime.syncVolatileConfig()
      await runtime.historySemanticSetupTask
      assert.ok(runtime.historySemanticIndex !== undefined)
      assert.notEqual(runtime.historySemanticIndex, before, 'a fresh index instance is created')
      assert.ok(runtime.historySemanticIndex.modelKey().startsWith('api:openai:test-embed-v2@d4|'))
      await runtime.historySemanticIndex.whenIdle()
      const rebuilt = await runtime.historySemanticIndex.status()
      assert.equal(rebuilt.chunks > 0, true, 'the new-model index re-embeds archived messages through the API')
    } finally {
      await cleanup(runtime)
    }
  })
})

// ---------------------------------------------------------------------------
// Multimodal index modelId: API model id, not the fixed local model name.
// ---------------------------------------------------------------------------

test('sticker and meme indexes in API mode carry the API model id and drop stale caches on switch', async () => {
  await withTempDir(async dir => {
    const { fetchImpl } = makeFakeFetch()
    const runtime = makeRuntime(makeFakeCtx(), apiConfig(dir, {
      stickerEmbeddingEnabled: true,
      memeGalleryEnabled: true,
    }))
    runtime.fetchImpl = fetchImpl
    runtime.getStickerSemanticIndex = runtime.stickerService.getStickerSemanticIndex.bind(runtime.stickerService)
    try {
      const index = runtime.getStickerSemanticIndex()
      assert.ok(index.embedder instanceof ApiEmbedder)
      assert.equal(index.modelId, 'api:openai:test-embed-small@d4', 'index modelId is the API meta.id, not STICKER_SEMANTIC_MODEL')
      assert.equal(index.modelDir, OPENAI_BASE)
      assert.ok(runtime.stickerSemanticKey.includes(`"provider":"api"`))

      const gallery = runtime.getMemeGallery()
      assert.ok(gallery.embedder instanceof ApiEmbedder)
      assert.equal(gallery.modelId, 'api:openai:test-embed-small@d4', 'gallery modelId is the API meta.id')
      assert.equal(gallery.modelDir, OPENAI_BASE)
      assert.ok(runtime.memeGalleryKey.includes(`"provider":"api"`))

      // A model switch via live sync invalidates the cached index/gallery objects.
      const oldIndex = runtime.stickerSemantic
      const oldGallery = runtime.memeGallery
      runtime.config.apiEmbeddingModel = 'test-embed-other'
      runtime.syncVolatileConfig()
      const switched = runtime.getStickerSemanticIndex()
      assert.notEqual(switched, oldIndex)
      assert.equal(switched.modelId, 'api:openai:test-embed-other@d4')
      const switchedGallery = runtime.getMemeGallery()
      assert.notEqual(switchedGallery, oldGallery)
      assert.equal(switchedGallery.modelId, 'api:openai:test-embed-other@d4')

      // Disabling the API switches the indexes back to the local model identity.
      runtime.config.apiEmbeddingEnabled = false
      runtime.syncVolatileConfig()
      const localIndex = runtime.getStickerSemanticIndex()
      assert.equal(localIndex.modelId, 'Qwen3-VL-Embedding-2B')
      assert.equal(runtime.stickerSemanticKey.includes(`"provider":"local"`), true)
      const localGallery = runtime.getMemeGallery()
      assert.notEqual(localGallery.modelId, 'api:openai:test-embed-other@d4')
    } finally {
      await cleanup(runtime)
    }
  })
})

// ---------------------------------------------------------------------------
// Send-recall text tower: ApiEmbedder via QwenTextEmbedder with the same prompts.
// ---------------------------------------------------------------------------

test('send-recall text tower in API mode sends the same query/document prompts and uses API index metadata', async () => {
  await withTempDir(async dir => {
    const { fetchImpl, calls } = makeFakeFetch()
    const runtime = makeRuntime(makeFakeCtx(), apiConfig(dir, { stickerEmbeddingEnabled: true }))
    runtime.fetchImpl = fetchImpl
    try {
      const store = await runtime.getSendRecallVlStore()
      const embedder = store.embedder
      assert.ok(embedder instanceof QwenTextEmbedder)
      assert.ok(embedder.worker instanceof ApiEmbedder)
      assert.equal(embedder.meta.id, 'api:openai:test-embed-small@d4')
      assert.equal(embedder.meta.dir, OPENAI_BASE)
      assert.equal(embedder.meta.dtype, 'api')
      assert.equal(embedder.meta.device, 'api')
      assert.ok(runtime.sendRecallVlStoreKey.includes(`"provider":"api:openai:test-embed-small@d4|${OPENAI_BASE}"`))

      await store.embedder.embed(['查询'], { query: true })
      await store.embedder.embed(['文档'], { query: false })
      assert.equal(calls.length, 2)
      assert.deepEqual(calls[0].body.input, [{ text: `${SEND_RECALL_QUERY_PROMPT}查询` }], 'query keeps the send-recall query prompt')
      assert.deepEqual(calls[1].body.input, [{ text: `${SEND_RECALL_DOCUMENT_PROMPT}文档` }], 'documents keep the send-recall document prompt')
      assert.equal(calls[0].url, `${OPENAI_BASE}/embeddings`)
      assert.equal(store.memory.modelKey().includes(`api:openai:test-embed-small@d4|${OPENAI_BASE}|api|api`), true)
    } finally {
      await cleanup(runtime)
    }
  })
})

// ---------------------------------------------------------------------------
// Live switching bookkeeping in syncVolatileConfig.
// ---------------------------------------------------------------------------

test('syncVolatileConfig drops embedding caches only when the provider selection changes', async () => {
  await withTempDir(async dir => {
    await writeMemory(dir)
    const { fetchImpl, calls } = makeFakeFetch()
    const runtime = makeRuntime(makeFakeCtx(), apiConfig(dir))
    runtime.fetchImpl = fetchImpl
    const startedPrewarms = []
    runtime.startStickerSemanticPrewarm = () => { startedPrewarms.push(1); return Promise.resolve(undefined) }
    try {
      runtime.memorySearchStore = { marker: 'old-store' }
      runtime.memorySearchStoreKey = 'old-key'
      runtime.sendRecallVlStore = { marker: 'old-vl' }
      runtime.sendRecallVlStoreKey = 'old-vl-key'
      runtime.stickerSemantic = { marker: 'old-sticker' }
      runtime.stickerSemanticKey = 'old-sticker-key'
      runtime.memeGallery = { marker: 'old-gallery' }
      runtime.memeGalleryKey = 'old-gallery-key'
      runtime.apiMultimodalEmbedder = { marker: 'old-api' }
      runtime.apiMultimodalEmbedderKey = 'old-api-key'
      runtime.sendRecall = new SendRecallService({ getMemorySearchStore: () => undefined, enabled: true, timeoutMs: 30_000 })

      // First sync only seeds the snapshot: nothing is invalidated.
      runtime.syncVolatileConfig()
      assert.equal(runtime.memorySearchStore.marker, 'old-store')
      assert.equal(runtime.sendRecallVlStore.marker, 'old-vl')
      assert.equal(startedPrewarms.length, 0)

      // Unrelated change: provider fingerprint unchanged -> caches survive.
      runtime.config.sendRecallTimeoutMs = 12_000
      runtime.syncVolatileConfig()
      assert.equal(runtime.memorySearchStore.marker, 'old-store')
      assert.equal(runtime.sendRecallVlStore.marker, 'old-vl')
      assert.equal(runtime.sendRecall.timeoutMs, 12_000)

      // Rotating the API key does NOT change the vector space: caches survive.
      runtime.config.apiEmbeddingKey = 'sk-rotated-key'
      runtime.syncVolatileConfig()
      assert.equal(runtime.memorySearchStore.marker, 'old-store')
      assert.equal(runtime.apiMultimodalEmbedder.marker, 'old-api')

      // Changing the model DOES change the provider: every derived cache is dropped.
      runtime.config.apiEmbeddingModel = 'test-embed-2'
      runtime.syncVolatileConfig()
      assert.equal(runtime.memorySearchStore, undefined)
      assert.equal(runtime.memorySearchStoreKey, undefined)
      assert.equal(runtime.sendRecallVlStore, undefined)
      assert.equal(runtime.sendRecallVlStoreKey, undefined)
      assert.equal(runtime.stickerSemantic, undefined)
      assert.equal(runtime.stickerSemanticKey, undefined)
      assert.equal(runtime.memeGallery, undefined)
      assert.equal(runtime.memeGalleryKey, undefined)
      assert.equal(runtime.apiMultimodalEmbedder, undefined)

      // The rebuilt store uses the new model and the rotated key.
      const store = await runtime.getMemorySearchStore()
      assert.ok(store.embedder instanceof ApiEmbedder)
      await store.search({ query: '部署', topK: 1 })
      assert.ok(calls.length > 0)
      assert.equal(calls[calls.length - 1].body.model, 'test-embed-2')
      assert.equal(calls[calls.length - 1].headers.Authorization, 'Bearer sk-rotated-key')
      assert.equal(runtime.memorySearchStoreKey.includes('"providerKey":"api:openai:test-embed-2@d4|'), true)
    } finally {
      await cleanup(runtime)
    }
  })
})

test('provider switch with the history index enabled restarts it against the new API model', async () => {
  await withTempDir(async dir => {
    const { fetchImpl } = makeFakeFetch()
    const runtime = makeRuntime(makeFakeCtx(), apiConfig(dir, {
      historySemanticEnabled: true,
    }))
    runtime.fetchImpl = fetchImpl
    runtime.historyStore = new QQHistoryStore(path.join(dir, 'state', 'history.sqlite')).open()
    runtime.historyStore.insert({
      chatKey: 'group:30001', chatName: '测试群', messageId: 'm1', senderId: '20001', senderName: '甲',
      timeMs: 1_700_000_000_000, text: '记住这个部署位置', addressed: true, isSelf: false,
    })
    try {
      runtime.syncVolatileConfig() // seeds the snapshot
      await runtime.setupHistorySemanticIndex()
      assert.ok(runtime.historySemanticIndex !== undefined)
      assert.equal(runtime.historySemanticIndex.embedder instanceof ApiEmbedder, true)
      assert.ok(runtime.historySemanticIndex.modelKey().startsWith('api:openai:test-embed-small@d4|'))

      runtime.config.apiEmbeddingDimensions = 8
      runtime.syncVolatileConfig()
      await runtime.historySemanticSetupTask
      assert.ok(runtime.historySemanticIndex !== undefined)
      assert.equal(runtime.historySemanticIndex.embedder instanceof ApiEmbedder, true)
      assert.ok(runtime.historySemanticIndex.modelKey().startsWith('api:openai:test-embed-small@d8|'))
    } finally {
      await cleanup(runtime)
    }
  })
})

test('history sync after a provider switch never resurrects a disabled index', async () => {
  await withTempDir(async dir => {
    const { fetchImpl } = makeFakeFetch()
    const runtime = makeRuntime(makeFakeCtx(), apiConfig(dir, { historySemanticEnabled: true }))
    runtime.fetchImpl = fetchImpl
    try {
      runtime.syncVolatileConfig()
      runtime.config.apiEmbeddingModel = 'test-embed-3'
      runtime.syncVolatileConfig()
      runtime.config.historySemanticEnabled = false
      runtime.syncVolatileConfig()
      await runtime.historySemanticSetupTask
      assert.equal(runtime.historySemanticIndex, undefined)
    } finally {
      await cleanup(runtime)
    }
  })
})
