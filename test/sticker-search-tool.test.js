import test from 'node:test'
import assert from 'node:assert/strict'

import { QQSupervisorRuntime } from '../src/runtime.js'
import { buildStickerTool } from '../src/tools/sticker.js'
import { resolveConfig } from '../src/config.js'

test('qq_sticker search forwards query/limit/min_score and never uses list semantics', async () => {
  const runtime = new QQSupervisorRuntime(
    { logger: { info() {}, warn() {}, error() {} } },
    { cwd: 'C:/tmp/qq-sticker-search-tool-test' },
  )
  runtime.sessionId = 'supervisor-self'
  let captured
  runtime.stickerSearch = async input => {
    captured = input
    return { query: input.query, indexed: 2, matched: 1, hits: [{ name: '比心', score: 0.9 }] }
  }
  const tool = buildStickerTool(runtime)
  const exec = { agent: { id: 'supervisor-self' }, signal: new AbortController().signal }

  const result = await tool.execute({ action: 'search', query: '  比耶  ', limit: 5, min_score: 0.2 }, exec)
  assert.equal(result.hits[0].name, '比心')
  assert.deepEqual(captured, {
    query: '比耶',
    limit: 5,
    minScore: 0.2,
    signal: exec.signal,
  })

  await tool.execute({ action: 'search', query: '睡觉' }, exec)
  assert.equal(captured.query, '睡觉')
  assert.equal(captured.limit, 8)
  assert.equal('minScore' in captured, false)

  await assert.rejects(tool.execute({ action: 'search', query: '   ' }, exec), /query must not be empty/)
  await assert.rejects(tool.execute({ action: 'search', query: '比心', min_score: 'nope' }, exec), /min_score must be a number/)
  await assert.rejects(tool.execute({ action: 'search', query: '比心', limit: 31 }, exec), /limit must be between 1 and 30/)
})

test('sticker search rejects a blank runtime query before creating any model worker', async () => {
  const runtime = new QQSupervisorRuntime(
    { logger: { info() {}, warn() {}, error() {} } },
    { cwd: 'C:/tmp/qq-sticker-search-tool-test' },
  )
  await assert.rejects(runtime.stickerSearch({ query: '  ' }), /search requires a non-empty query/)
})

test('startStickerSemanticPrewarm runs once in the background, logs success, and catches failure', async () => {
  const runtime = new QQSupervisorRuntime(
    { logger: { info() {}, warn() {}, error() {} } },
    { cwd: 'C:/tmp/qq-sticker-prewarm-test' },
  )
  const logs = []
  runtime.log = (level, message) => logs.push({ level, message })
  let calls = 0
  runtime.warmStickerSemanticIndex = async () => {
    calls += 1
    return { model: 'test-model', indexed: 2, vectors: 3, device: 'cuda', dimension: 4 }
  }
  let recallWarms = 0
  runtime.warmSendRecallVlStore = async () => {
    recallWarms += 1
    return { memoryChunks: 2, slangChunks: 1, memoryRebuilt: false, slangRebuilt: false }
  }
  let galleryWarms = 0
  runtime.warmMemeGallery = async () => {
    galleryWarms += 1
    return { entries: 4, images: 3, vectors: 5, repairedVectors: 0 }
  }

  const task = runtime.startStickerSemanticPrewarm()
  assert.ok(task instanceof Promise, 'prewarm is a background promise, not awaited by start')
  assert.equal(calls, 0, 'warmStickerSemanticIndex starts in a later microtask')
  assert.equal(runtime.stickerSemanticPrewarm, task)
  assert.equal(runtime.startStickerSemanticPrewarm(), task, 'one in-flight prewarm is shared')
  await task
  assert.equal(calls, 1)
  assert.equal(recallWarms, 1)
  assert.equal(galleryWarms, 1)
  assert.equal(runtime.stickerSemanticPrewarm, undefined)
  assert.ok(logs.some(entry => entry.level === 'info'
    && /sticker embedding prewarm ready/.test(entry.message)
    && /device=cuda/.test(entry.message)
    && /indexed=2/.test(entry.message)))
  assert.ok(logs.some(entry => entry.level === 'info'
    && /send recall VL index prewarm ready/.test(entry.message)
    && /memoryChunks=2/.test(entry.message)))
  assert.ok(logs.some(entry => entry.level === 'info'
    && /meme gallery prewarm ready/.test(entry.message)
    && /entries=4/.test(entry.message)))

  logs.length = 0
  runtime.warmStickerSemanticIndex = async () => {
    calls += 1
    throw new Error('simulated prewarm failure')
  }
  const failed = await runtime.startStickerSemanticPrewarm()
  assert.equal(failed, undefined, 'a failed prewarm resolves without crashing the runtime')
  assert.equal(runtime.stickerSemanticPrewarm, undefined)
  assert.ok(logs.some(entry => entry.level === 'warn'
    && /sticker embedding prewarm failed/.test(entry.message)
    && /will retry lazily/.test(entry.message)))
  assert.equal(calls, 2)
  assert.equal(recallWarms, 1, 'a failed sticker prewarm does not try the recall index warmup')
  assert.equal(galleryWarms, 1, 'a failed sticker prewarm does not try the meme gallery warmup')
})

test('disabled sticker embedding skips startup prewarm and search without creating an index', async () => {
  const runtime = new QQSupervisorRuntime(
    { logger: { info() {}, warn() {}, error() {} } },
    { cwd: 'C:/tmp/qq-sticker-prewarm-disabled-test', stickerEmbeddingEnabled: false },
  )
  assert.equal(runtime.config.stickerEmbeddingEnabled, false)
  assert.equal(runtime.startStickerSemanticPrewarm(), undefined)
  assert.equal(runtime.stickerSemantic, undefined)
  await assert.rejects(runtime.stickerSearch({ query: '比心' }), /disabled by stickerEmbeddingEnabled=false/)
  assert.equal(runtime.stickerSemantic, undefined, 'disabled search creates no worker/index')
})

test('sticker embedding paths default to the E drive and keep the vector cache off C', () => {
  const config = resolveConfig({})
  assert.equal(config.stickerEmbeddingEnabled, true)
  assert.equal(config.sendRecallTimeoutMs, 30_000)
  assert.equal(config.sendRecallMemoryReasoningMinSimilarity, 0.67)
  assert.equal(config.sendRecallMemoryTextMinSimilarity, 0.66)
  assert.equal(config.sendRecallSlangReasoningMinSimilarity, 0.66)
  assert.equal(config.sendRecallSlangTextMinSimilarity, 0.60)
  assert.equal(config.stickerEmbeddingModelDir, 'E:/models/qq-sticker-qwen3vl')
  assert.equal(config.stickerEmbeddingPython, 'E:/models/qq-sticker-vl/venv/Scripts/python.exe')
  assert.equal(config.stickerEmbeddingIndexFile, 'E:/models/qq-sticker-vl/sticker-index.json')
  const tuned = resolveConfig({
    stickerEmbeddingEnabled: false,
    stickerEmbeddingModelDir: 'D:/models/qwen',
    stickerEmbeddingPython: 'D:/venv/python.exe',
    stickerEmbeddingIndexFile: 'D:/cache/sticker-index.json',
  })
  assert.equal(tuned.stickerEmbeddingEnabled, false)
  assert.equal(tuned.stickerEmbeddingModelDir, 'D:/models/qwen')
  assert.equal(tuned.stickerEmbeddingPython, 'D:/venv/python.exe')
  assert.equal(tuned.stickerEmbeddingIndexFile, 'D:/cache/sticker-index.json')
})
