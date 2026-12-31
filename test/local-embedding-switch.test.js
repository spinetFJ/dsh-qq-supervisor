/**
 * Integration tests for the local embedding switch (localEmbeddingEnabled):
 * the local models (BGE text tower + local Qwen multimodal worker) can be
 * switched off while the remote embedding API stays optional. With local off
 * and no usable API, every semantic entry point fails open (qq_memory search
 * returns an explicit disabled error; automatic recall and send-recall skip
 * silently; sticker/meme search returns empty), and no local ONNX/Python
 * worker is ever imported, constructed or started.
 *
 * Everything is deterministic and offline: the OpenAI-compatible endpoint is
 * served by an injected fake fetch and local paths point at nonexistent
 * directories.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import { resolveConfig } from '../src/config.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { QQHistoryStore } from '../src/history.js'
import { ApiEmbedder } from '../src/api-embedder.js'
import { buildTools } from '../src/tools/index.js'
import { SendRecallService } from '../src/send-recall.js'
import { makeFakeCtx, withTempDir } from './helpers/harness.js'

const API_KEY = 'sk-test-secret-value'
const OPENAI_BASE = 'https://embed.example.test/v1'
const OWNER = '20001'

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

function baseConfig(dir, overrides = {}) {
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
    ...overrides,
  }
}

function apiConfig(dir, overrides = {}) {
  return baseConfig(dir, {
    apiEmbeddingEnabled: true,
    apiEmbeddingFormat: 'openai',
    apiEmbeddingBaseUrl: OPENAI_BASE,
    apiEmbeddingModel: 'test-embed-small',
    apiEmbeddingKey: API_KEY,
    apiEmbeddingDimensions: 4,
    ...overrides,
  })
}

function makeRuntime(ctx, config) {
  const runtime = new QQSupervisorRuntime(ctx, config)
  runtime.started = true
  runtime.stopping = false
  runtime.sessionId = 'supervisor-local-switch'
  runtime.client = { actionTimeoutMs: 15_000, stop: async () => {} }
  return runtime
}

/** Fail loudly if anything tries to create the local ONNX or Python worker. */
function guardLocalModels(runtime) {
  const created = { text: 0, worker: 0 }
  const original = runtime.getMemoryEmbeddingModelDir
  runtime.getMemoryEmbeddingModelDir = () => { created.text += 1; throw new Error('local text embedding model must not be requested when localEmbeddingEnabled=false') }
  created.restore = () => { runtime.getMemoryEmbeddingModelDir = original }
  runtime.embeddingService.getStickerEmbeddingWorker = () => { created.worker += 1; throw new Error('local multimodal worker must not be created when localEmbeddingEnabled=false') }
  return created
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
// Selection: local off -> provider none unless the API is fully configured.
// ---------------------------------------------------------------------------

test('local off + API disabled resolves provider none for text and multimodal without loading local models', async () => {
  await withTempDir(async dir => {
    const logs = []
    const ctx = makeFakeCtx()
    ctx.logger = { info() {}, warn: (...args) => logs.push(args.join(' ')), error() {} }
    const runtime = makeRuntime(ctx, baseConfig(dir, { localEmbeddingEnabled: false }))
    const created = guardLocalModels(runtime)
    try {
      const text = await runtime.resolveTextEmbedder()
      assert.deepEqual(text, { embedder: undefined, provider: 'none', modelDir: '', key: 'none' })
      const multimodal = runtime.resolveMultimodalEmbedder()
      assert.deepEqual(multimodal, { embedder: undefined, provider: 'none', modelDir: '', modelId: undefined, key: 'none' })
      assert.equal(created.worker, 0, 'the local Qwen worker is never created')
      assert.equal(runtime.stickerEmbeddingWorker, undefined, 'no worker is stored on the runtime')
      assert.equal(runtime.getEmbeddingProviderKey(), 'none')
      assert.equal(await runtime.getMemorySearchStore(), undefined, 'no memory index is built')
      assert.equal(runtime.memorySearchStore, undefined)
      assert.equal(await runtime.getHistorySemanticIndex(), undefined, 'no history index is built')
      assert.equal(runtime.historySemanticIndex, undefined)
      assert.equal(await runtime.getSendRecallVlStore(), undefined, 'no send-recall VL store is built')
      assert.equal(runtime.sendRecallVlStore, undefined)
      assert.equal(runtime.getStickerSemanticIndex(), undefined, 'no sticker index is built')
      assert.equal(runtime.getMemeGallery(), undefined, 'no meme gallery is built')
      assert.equal(await runtime.warmSendRecallVlStore(), undefined)
      assert.equal(await runtime.warmStickerSemanticIndex(), undefined)
      assert.equal(await runtime.warmMemeGallery(), undefined)
      assert.equal(created.text, 0, 'the local BGE text tower is never resolved')
      assert.equal(logs.some(line => line.includes('local embedding disabled')), false, 'disabled without an API switch is silent')
    } finally {
      created.restore()
      await cleanup(runtime)
    }
  })
})

test('local off + API enabled but incomplete resolves provider none and warns once without falling back to local', async () => {
  await withTempDir(async dir => {
    const logs = []
    const ctx = makeFakeCtx()
    ctx.logger = { info() {}, warn: (...args) => logs.push(args.join(' ')), error() {} }
    const runtime = makeRuntime(ctx, apiConfig(dir, { localEmbeddingEnabled: false, apiEmbeddingKey: '' }))
    const created = guardLocalModels(runtime)
    try {
      const text = await runtime.resolveTextEmbedder()
      assert.equal(text.provider, 'none')
      assert.equal(text.embedder, undefined)
      assert.equal(text.key, 'none')
      assert.equal(text.modelDir, '')
      assert.ok(logs.some(line => line.includes('local embedding disabled')), 'misconfigured API with local off warns that embeddings are disabled')
      assert.equal(created.text, 0, 'the local text tower is never resolved')
      assert.equal(created.worker, 0, 'the local worker is never created')
      assert.equal(logs.some(line => line.includes(API_KEY)), false, 'warning never logs the API key')

      const multimodal = runtime.resolveMultimodalEmbedder()
      assert.equal(multimodal.provider, 'none')
      assert.equal(multimodal.embedder, undefined)
      assert.equal(multimodal.modelId, undefined)
      assert.equal(multimodal.key, 'none')
      assert.equal(multimodal.modelDir, '')
    } finally {
      created.restore()
      await cleanup(runtime)
    }
  })
})

test('local off + complete API still selects the API for text, multimodal and send-recall without loading local models', async () => {
  await withTempDir(async dir => {
    const { fetchImpl, calls } = makeFakeFetch()
    const runtime = makeRuntime(makeFakeCtx(), apiConfig(dir, { localEmbeddingEnabled: false, stickerEmbeddingEnabled: true }))
    runtime.fetchImpl = fetchImpl
    const created = guardLocalModels(runtime)
    try {
      const text = await runtime.resolveTextEmbedder()
      assert.equal(text.provider, 'api')
      assert.ok(text.embedder instanceof ApiEmbedder)
      assert.equal(text.key, `api:openai:test-embed-small@d4|${OPENAI_BASE}`)
      assert.equal(created.worker, 0)

      const multimodal = runtime.resolveMultimodalEmbedder()
      assert.equal(multimodal.provider, 'api')
      assert.ok(multimodal.embedder instanceof ApiEmbedder)
      assert.equal(multimodal.modelId, 'api:openai:test-embed-small@d4')
      assert.equal(created.worker, 0)

      await writeMemory(dir)
      const result = await runtime.memorySearch({ query: '服务器部署在哪里', topK: 1 })
      assert.equal(result.returned, 1)
      assert.equal(result.index.model.provider, 'api')
      assert.ok(calls.length > 0)
      assert.equal(calls[0].url, `${OPENAI_BASE}/embeddings`)
      assert.equal(calls[0].headers.Authorization, `Bearer ${API_KEY}`)
      assert.equal(created.worker, 0, 'the local multimodal worker is never created on the API path')

      const store = await runtime.getSendRecallVlStore()
      assert.ok(store !== undefined)
      assert.equal(store.embedder.worker instanceof ApiEmbedder, true)
      assert.equal(created.worker, 0, 'send-recall uses the API text tower, not the local worker')
    } finally {
      created.restore()
      await cleanup(runtime)
    }
  })
})

test('default localEmbeddingEnabled=true keeps the local fallback behavior unchanged', async () => {
  await withTempDir(async dir => {
    const runtime = makeRuntime(makeFakeCtx(), baseConfig(dir, { stickerEmbeddingEnabled: true }))
    try {
      const text = await runtime.resolveTextEmbedder()
      assert.equal(text.provider, 'local')
      assert.equal(text.key, `local:${text.modelDir}`)
      assert.equal(text.modelDir, path.join(dir, 'no-local-model'))

      let created = 0
      runtime.embeddingService.getStickerEmbeddingWorker = () => { created += 1; return { marker: 'local-worker' } }
      const multimodal = runtime.resolveMultimodalEmbedder()
      assert.equal(multimodal.provider, 'local')
      assert.equal(multimodal.embedder.marker, 'local-worker')
      assert.equal(multimodal.key, `local:${path.join(dir, 'no-local-sticker-model')}`)
      assert.equal(created, 1)
      assert.equal(runtime.getEmbeddingProviderKey(), `local:${path.join(dir, 'no-local-sticker-model')}`)
    } finally {
      await cleanup(runtime)
    }
  })
})

// ---------------------------------------------------------------------------
// Callers fail open when provider is none.
// ---------------------------------------------------------------------------

test('qq_memory search returns an explicit disabled error and status is disabled when local + API are off', async () => {
  await withTempDir(async dir => {
    await writeMemory(dir)
    const runtime = makeRuntime(makeFakeCtx(), baseConfig(dir, { localEmbeddingEnabled: false }))
    const created = guardLocalModels(runtime)
    try {
      const tools = buildTools(runtime)
      const memoryTool = tools.find(tool => tool.name === 'qq_memory')
      const exec = { agent: { id: runtime.sessionId }, signal: new AbortController().signal }
      await assert.rejects(
        memoryTool.execute({ action: 'search', query: '服务器部署在哪里' }, exec),
        /semantic search is disabled/,
      )
      await assert.rejects(memoryTool.execute({ action: 'reindex' }, exec), /semantic search is disabled/)
      const status = await runtime.memorySearchStatus()
      assert.equal(status.ok, true)
      assert.equal(status.disabled, true)
      assert.equal(status.reason, 'embedding-disabled')
      assert.equal(status.model.provider, 'none')
      assert.equal(status.model.available, false)
      assert.equal(runtime.memorySearchStore, undefined, 'no index was built by search/reindex/status')
      // read/append keep working without embeddings.
      const read = await memoryTool.execute({ action: 'read' }, exec)
      assert.match(read.content, /服务器部署在东京/)
    } finally {
      created.restore()
      await cleanup(runtime)
    }
  })
})

test('automatic memory recall skips silently and send-recall fails open when embeddings are disabled', async () => {
  await withTempDir(async dir => {
    await writeMemory(dir)
    const runtime = makeRuntime(makeFakeCtx(), baseConfig(dir, {
      localEmbeddingEnabled: false,
      autoMemoryRecallEnabled: true,
    }))
    const created = guardLocalModels(runtime)
    try {
      const block = await runtime.autoMemoryRecallForItem({
        kind: 'immediate',
        interrupt: true,
        text: '<qq-message chat="private:20001" message_id="m1" sender_id="20001" addressed="true">服务器部署在东京吗，线上端口现在是多少？</qq-message>',
      })
      assert.equal(block, undefined, 'no recall block is injected')
      assert.equal(runtime.lastAutoMemoryRecall?.outcome, 'disabled')
      assert.equal(runtime.memorySearchStore, undefined, 'the disabled recall built no index')

      // Send-recall: provider none -> store undefined -> search returns
      // undefined and the original stream continues.
      const logs = []
      const sendRecall = new SendRecallService({
        getMemorySearchStore: () => runtime.getSendRecallVlStore(),
        log: (level, message) => logs.push(`${level}:${message}`),
        enabled: true,
        timeoutMs: 2_000,
      })
      const recall = await sendRecall.search('服务器部署在哪里', '我记得之前聊过部署位置')
      assert.equal(recall, undefined, 'send-recall search returns undefined')
      assert.equal(logs.length, 0, 'disabled embeddings skip silently without a warning')
      const checked = await sendRecall.check({ chat: `private:${OWNER}`, text: '服务器部署在哪里', reasoning: '部署位置', turn: 1 })
      assert.deepEqual(checked, { kind: 'none', chatKey: `private:${OWNER}` }, 'check passes the original stream through')
      assert.equal(runtime.sendRecallVlStore, undefined, 'no VL store was built')
    } finally {
      created.restore()
      await cleanup(runtime)
    }
  })
})

test('sticker search, meme search/status and automatic meme recall fail open when embeddings are disabled', async () => {
  await withTempDir(async dir => {
    const runtime = makeRuntime(makeFakeCtx(), baseConfig(dir, {
      localEmbeddingEnabled: false,
      stickerEmbeddingEnabled: true,
      memeGalleryEnabled: true,
      autoMemeRecallEnabled: true,
    }))
    const created = guardLocalModels(runtime)
    try {
      runtime.currentInboundText = '<qq-message chat="group:30001" message_id="m1" sender_id="20001" addressed="true">戴墨镜的猫</qq-message>'
      const sticker = await runtime.stickerSearch({ query: '比耶' })
      assert.equal(sticker.disabled, true)
      assert.deepEqual(sticker.hits, [])
      assert.equal(sticker.matched, 0)
      assert.equal(runtime.stickerSemantic, undefined, 'no sticker index/worker was created')

      const meme = await runtime.memeSearch({ query: '戴墨镜的猫' })
      assert.equal(meme.ok, true)
      assert.equal(meme.disabled, true)
      assert.deepEqual(meme.hits, [])
      assert.equal(runtime.memeGallery, undefined, 'no gallery/worker was created')

      const memeStatus = await runtime.memeGalleryStatus()
      assert.equal(memeStatus.ok, true)
      assert.equal(memeStatus.disabled, true)
      assert.equal(memeStatus.entries, 0)

      const block = await runtime.autoMemeRecallForItem({
        kind: 'immediate',
        interrupt: true,
        chatKey: 'group:30001',
        text: '<qq-message chat="group:30001" message_id="m1" sender_id="20001" addressed="true">戴墨镜的猫</qq-message>',
        memeText: '戴墨镜的猫',
      })
      assert.equal(block, undefined)
      assert.equal(runtime.lastAutoMemeRecall?.outcome, 'disabled')
      assert.equal(runtime.memeGallery, undefined)
      assert.equal(runtime.stickerEmbeddingWorker, undefined)
    } finally {
      created.restore()
      await cleanup(runtime)
    }
  })
})

// ---------------------------------------------------------------------------
// History semantic index + live switching across the local switch.
// ---------------------------------------------------------------------------

test('history semantic index is unavailable while local+API are off and builds once an API is configured', async () => {
  await withTempDir(async dir => {
    const { fetchImpl } = makeFakeFetch()
    const runtime = makeRuntime(makeFakeCtx(), baseConfig(dir, { localEmbeddingEnabled: false, historySemanticEnabled: true }))
    runtime.fetchImpl = fetchImpl
    runtime.historyStore = new QQHistoryStore(path.join(dir, 'state', 'history.sqlite')).open()
    runtime.historyStore.insert({
      chatKey: 'group:30001', chatName: '测试群', messageId: 'm1', senderId: OWNER, senderName: '甲',
      timeMs: 1_700_000_000_000, text: '今天部署了东京服务器', addressed: true, isSelf: false,
    })
    const created = guardLocalModels(runtime)
    try {
      runtime.syncVolatileConfig()
      assert.equal(await runtime.getHistorySemanticIndex(), undefined)
      await runtime.setupHistorySemanticIndex()
      assert.equal(runtime.historySemanticIndex, undefined, 'setup does nothing while embeddings are off')
      const status = await runtime.historySemanticStatus()
      assert.equal(status.index.enabled, true)
      assert.equal(status.index.indexing, false)
      assert.equal(status.index.chunks, 0)
      // enabling the API live picks up the new provider and builds the index
      runtime.config.apiEmbeddingEnabled = true
      runtime.config.apiEmbeddingBaseUrl = OPENAI_BASE
      runtime.config.apiEmbeddingModel = 'test-embed-small'
      runtime.config.apiEmbeddingKey = API_KEY
      runtime.config.apiEmbeddingDimensions = 4
      runtime.syncVolatileConfig()
      await runtime.setupHistorySemanticIndex()
      assert.ok(runtime.historySemanticIndex !== undefined, 'index is built once the API is usable')
      assert.equal(runtime.historySemanticIndex.embedder instanceof ApiEmbedder, true)
      await runtime.historySemanticIndex.whenIdle()
    } finally {
      created.restore()
      await cleanup(runtime)
    }
  })
})

test('syncVolatileConfig drops embedding caches when localEmbeddingEnabled changes live', async () => {
  await withTempDir(async dir => {
    await writeMemory(dir)
    const { fetchImpl } = makeFakeFetch()
    const runtime = makeRuntime(makeFakeCtx(), baseConfig(dir, { localEmbeddingEnabled: true }))
    runtime.fetchImpl = fetchImpl
    runtime.stickerEmbeddingWorker = { marker: 'old-worker', stop: async () => {} }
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
    try {
      runtime.syncVolatileConfig() // seeds the fingerprint
      runtime.config.localEmbeddingEnabled = false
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
      assert.equal(runtime.stickerEmbeddingWorker.marker, 'old-worker', 'the worker lifecycle is owned by stop(), not invalidateEmbeddingCaches')
      assert.equal(await runtime.getMemorySearchStore(), undefined)
      assert.equal(runtime.getEmbeddingProviderKey(), 'none')
      runtime.config.localEmbeddingEnabled = true
      runtime.syncVolatileConfig()
      assert.equal(runtime.getEmbeddingProviderKey().startsWith('local:'), true, 'turning local back on restores the local provider key')
      const store = await runtime.getMemorySearchStore()
      assert.ok(store !== undefined)
      assert.equal(runtime.memorySearchStoreKey.includes('"provider":"local"'), true)
    } finally {
      await cleanup(runtime)
    }
  })
})
