import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  chunkMemory,
  MEMORY_CHUNK_MAX_CHARS,
  MemorySemanticIndex,
  memoryStatusHint,
  MultiSourceMemorySearch,
} from '../src/memory-search.js'
import { resolveConfig } from '../src/config.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { buildQqTools } from '../src/tools/qq.js'

const MEMORY_TEXT = [
  '# QQ 总控长期记忆',
  '',
  '> 这是测试用的记忆文件，不会被语义检索修改。',
  '',
  '## 主人偏好',
  '- 表情包单独发，不要和文字混在一起。',
  '- 群聊回旧消息时带引用。',
  '',
  '## 待跟进：生日提醒（2026-12-25 08:20）',
  '- 生日在春天，记得提前问。',
  '',
  '## 已办：记忆检索（2026-12-26）',
  '- 本地语义检索原型已经接入总控。',
  '',
].join('\n')

async function withTempDir(run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-memory-search-'))
  try {
    return await run(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

/** A tiny deterministic "embedding" so tests never load the real model. */
function makeEmbedder(calls = []) {
  const dimensions = [['表情包', 0], ['引用', 1], ['生日', 2], ['检索', 3]]
  return {
    meta: { id: 'test-embedder', dir: 'test-model', dtype: 'test', device: 'test', cacheDir: 'test-cache' },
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

async function makeFixture(dir, text = MEMORY_TEXT) {
  const memoryPath = path.join(dir, 'MEMORY.md')
  await fs.writeFile(memoryPath, text, 'utf8')
  const indexFile = path.join(dir, 'state', 'memory-semantic-index.json')
  const calls = []
  const embedder = makeEmbedder(calls)
  const index = new MemorySemanticIndex({ memoryPath, indexFile, embedder })
  return { memoryPath, indexFile, index, calls, embedder }
}

test('chunkMemory preserves headings, line ranges, date/time/status hints and splits long units with overlap', () => {
  const chunks = chunkMemory(MEMORY_TEXT)
  const preference = chunks.find(chunk => chunk.heading === '主人偏好')
  assert.ok(preference)
  assert.equal(preference.headingPath, 'QQ 总控长期记忆 › 主人偏好')
  assert.equal(preference.lineStart, 6)
  assert.equal(preference.lineEnd, 7)
  assert.match(preference.text, /表情包单独发/)
  assert.match(preference.text, /群聊回旧消息时带引用/)
  assert.equal('dateHint' in preference, false)

  const pending = chunks.find(chunk => chunk.heading === '待跟进：生日提醒（2026-12-25 08:20）')
  assert.ok(pending)
  assert.equal(pending.dateHint, '2026-12-25')
  assert.equal(pending.timeHint, '08:20')
  assert.equal(pending.statusHint, 'pending')
  assert.equal(pending.lineStart, 10)
  const done = chunks.find(chunk => chunk.heading === '已办：记忆检索（2026-12-26）')
  assert.equal(done.statusHint, 'done')
  assert.equal(done.dateHint, '2026-12-26')
  assert.equal(memoryStatusHint('2026-12-25 01:22 凑基尼事件（教训）'), 'lesson')
  assert.equal(memoryStatusHint('2026-12-25 01:47 反转：某件事'), 'reversed')

  const long = `# 测试\n\n## 长段落\n${'甲乙丙丁戊己庚辛壬癸'.repeat(40)}\n`
  const split = chunkMemory(long, { maxChars: 240, overlapChars: 40 })
  assert.ok(split.length > 1)
  for (const chunk of split) {
    assert.ok(Array.from(chunk.text).length <= 240)
    assert.equal(chunk.heading, '长段落')
    assert.equal(chunk.lineStart, 4)
    assert.equal(chunk.lineEnd, 4)
  }
  assert.equal(split[0].text.slice(-40), split[1].text.slice(0, 40), 'consecutive long chunks overlap')
  assert.equal(chunkMemory(MEMORY_TEXT).length, chunks.length)
  assert.ok(MEMORY_CHUNK_MAX_CHARS >= 240)
})

test('MemorySemanticIndex builds a disk index once, reuses it, returns metadata and never edits MEMORY.md', async () => {
  await withTempDir(async dir => {
    const { memoryPath, indexFile, index, calls } = await makeFixture(dir)
    const before = await fs.readFile(memoryPath, 'utf8')
    const first = await index.search({ query: '表情包怎么发', topK: 3 })
    assert.equal(first.returned, 1)
    assert.equal(first.results[0].title, '主人偏好')
    assert.equal(first.results[0].headingPath, 'QQ 总控长期记忆 › 主人偏好')
    assert.equal(first.results[0].lineStart, 6)
    assert.equal(first.results[0].lineEnd, 7)
    assert.match(first.results[0].text, /表情包单独发/)
    assert.ok(first.results[0].similarity > 0.6)
    assert.ok(first.results[0].keywordScore > 0)
    assert.equal(first.index.rebuilt, true)
    assert.equal(first.index.newChunks, chunkMemory(MEMORY_TEXT).length)
    assert.equal(first.index.reusedChunks, 0)
    const persisted = JSON.parse(await fs.readFile(indexFile, 'utf8'))
    assert.equal(persisted.chunks.length, first.index.chunks)
    assert.equal(persisted.memoryFile, memoryPath)
    assert.equal(persisted.chunks[0].embedding.length, 5)
    assert.equal(persisted.chunks[0].embeddingHash.length, 64)
    assert.equal(await fs.readFile(memoryPath, 'utf8'), before)

    const callsAfterFirst = calls.length
    const second = await index.search({ query: '生日提醒', topK: 2 })
    assert.equal(second.index.rebuilt, false)
    assert.equal(second.index.newChunks, 0)
    assert.equal(second.index.reusedChunks, first.index.chunks)
    assert.equal(calls.length, callsAfterFirst + 1, 'only the query is embedded on a cached index')
    assert.equal(calls.at(-1).query, true)
    assert.equal(second.results[0].title, '待跟进：生日提醒（2026-12-25 08:20）')
    assert.equal(second.results[0].dateHint, '2026-12-25')
    assert.equal(second.results[0].timeHint, '08:20')
    assert.equal(second.results[0].statusHint, 'pending')

    const status = await index.status()
    assert.equal(status.indexed, true)
    assert.equal(status.fresh, true)
    assert.equal(status.indexFile, indexFile)
    assert.equal(status.chunks, first.index.chunks)
    assert.equal(status.memoryFile, memoryPath)
    assert.equal(calls.length, callsAfterFirst + 1, 'status never loads/embeds')
  })
})

test('memory search auto-refreshes after an append, reuses old embeddings and reindex is read-only', async () => {
  await withTempDir(async dir => {
    const { memoryPath, indexFile, index, calls, embedder } = await makeFixture(dir)
    await index.search({ query: '表情包', topK: 1 })
    const oldCount = JSON.parse(await fs.readFile(indexFile, 'utf8')).chunks.length
    const appended = `${MEMORY_TEXT}\n## 已办：检索新约定（2026-12-27）\n- 检索新约定已经完成。\n`
    await fs.appendFile(memoryPath, '\n## 已办：检索新约定（2026-12-27）\n- 检索新约定已经完成。\n', 'utf8')
    const changed = await index.search({ query: '检索新约定', topK: 3 })
    assert.equal(changed.index.rebuilt, true)
    assert.ok(changed.index.newChunks >= 1)
    assert.equal(changed.index.reusedChunks, oldCount)
    assert.equal(calls.filter(call => !call.query).at(-1).texts.some(text => text.includes('检索新约定')), true)
    const resultTitles = changed.results.map(result => result.title)
    assert.ok(resultTitles.includes('已办：检索新约定（2026-12-27）'))

    const beforeReindex = await fs.readFile(memoryPath, 'utf8')
    const callsBeforeReindex = calls.length
    const rebuilt = await index.reindex()
    assert.equal(rebuilt.rebuilt, true)
    assert.equal(rebuilt.fresh, true)
    assert.equal(rebuilt.newChunks, 0)
    assert.equal(rebuilt.reusedChunks, rebuilt.chunks)
    assert.equal(calls.length, callsBeforeReindex, 'unchanged chunks and no query means no model call')
    assert.equal(await fs.readFile(memoryPath, 'utf8'), beforeReindex)
    assert.equal(JSON.parse(await fs.readFile(indexFile, 'utf8')).sourceBytes, Buffer.byteLength(beforeReindex, 'utf8'))

    const status = await index.status()
    assert.equal(status.indexed, true)
    assert.equal(status.fresh, true)
    assert.equal(status.chunks, rebuilt.chunks)
  })
})

test('semantic threshold, topK and hybrid score behave predictably, with a hint on no hits', async () => {
  await withTempDir(async dir => {
    const { index } = await makeFixture(dir)
    const all = await index.search({ query: '表情包 引用', topK: 5, mode: 'semantic' })
    assert.ok(all.results.length >= 1)
    for (let position = 1; position < all.results.length; position++) {
      assert.ok(all.results[position - 1].similarity >= all.results[position].similarity)
    }
    for (const result of all.results) assert.ok(result.similarity >= 0.35)

    const topOne = await index.search({ query: '表情包', topK: 1, mode: 'semantic' })
    assert.equal(topOne.returned, 1)
    assert.equal(topOne.topK, 1)
    const hybrid = await index.search({ query: '表情包 引用', topK: 1, mode: 'hybrid' })
    assert.equal(hybrid.results[0].title, '主人偏好')
    assert.ok(Math.abs(hybrid.results[0].score - (0.85 * hybrid.results[0].similarity + 0.15 * hybrid.results[0].keywordScore)) < 0.0002)
    const none = await index.search({ query: '表情包', topK: 5, minSimilarity: 0.99 })
    assert.equal(none.returned, 0)
    assert.deepEqual(none.results, [])
    assert.match(none.hint, /min_similarity/)

    const low = await index.search({ query: '表情包', topK: 5, minSimilarity: 0.35 })
    assert.ok(low.returned >= 1)
  })
})

test('qq_memory keeps read/append/slang_append and search/reindex/status, and rejects removed replace without writing', async () => {
  await withTempDir(async dir => {
    const config = resolveConfig({
      cwd: dir,
      historyFile: path.join(dir, 'state', 'history.sqlite'),
      memoryEmbeddingModelDir: path.join(dir, 'no-model-here'),
    })
    const runtime = new QQSupervisorRuntime({ logger: { info() {}, warn() {}, error() {} } }, config)
    runtime.sessionId = 'supervisor-self'
    await fs.writeFile(path.join(dir, 'MEMORY.md'), '# QQ 总控长期记忆\n\n- 初始测试记忆。\n', 'utf8')
    const [, memoryTool] = buildQqTools(runtime)
    assert.equal(memoryTool.name, 'qq_memory')
    assert.deepEqual(memoryTool.parameters.properties.action.enum, ['read', 'append', 'slang_append', 'search', 'reindex', 'status'])
    const exec = { agent: { id: 'supervisor-self' }, signal: new AbortController().signal }

    const initial = await memoryTool.execute({ action: 'read' }, exec)
    assert.match(initial.content, /QQ 总控长期记忆/)
    const appended = await memoryTool.execute({ action: 'append', text: '## 测试\n- 追加的测试记忆。' }, exec)
    assert.ok(appended.bytes > initial.bytes)
    const memoryPath = path.join(dir, 'MEMORY.md')
    const beforeReplace = await fs.readFile(memoryPath, 'utf8')
    await assert.rejects(
      memoryTool.execute({ action: 'replace', text: '# 替换后\n\n- 只保留这一条测试记忆。\n' }, exec),
      /unknown qq_memory action: replace/,
    )
    await assert.rejects(
      memoryTool.execute({ action: 'replace', text: '# 替换后', source: 'memory' }, exec),
      /unknown qq_memory action: replace/,
    )
    assert.equal(await fs.readFile(memoryPath, 'utf8'), beforeReplace, 'a rejected replace must not touch MEMORY.md')
    const reread = await memoryTool.execute({ action: 'read' }, exec)
    assert.match(reread.content, /追加的测试记忆/)

    const routed = []
    runtime.memorySearch = async input => { routed.push(['search', input]); return { ok: true, results: [] } }
    runtime.memoryReindex = async input => { routed.push(['reindex', input]); return { ok: true, rebuilt: true } }
    runtime.memorySearchStatus = async () => { routed.push(['status']); return { ok: true, indexed: false } }
    runtime.memorySlangAppend = async text => { routed.push(['slang_append', text]); return { ok: true, action: 'slang_append' } }
    await memoryTool.execute({ action: 'search', query: '  表情包怎么发  ', top_k: 3, min_similarity: 0.5, mode: 'semantic' }, exec)
    assert.deepEqual(routed[0], ['search', { query: '表情包怎么发', topK: 3, minSimilarity: 0.5, mode: 'semantic', source: 'all' }])
    await memoryTool.execute({ action: 'reindex' }, exec)
    await memoryTool.execute({ action: 'status' }, exec)
    assert.deepEqual(routed.slice(1), [['reindex', { source: 'all' }], ['status']])
    await memoryTool.execute({ action: 'search', query: '工字钢', source: 'slang' }, exec)
    assert.deepEqual(routed.at(-1), ['search', { query: '工字钢', topK: 5, minSimilarity: 0.45, mode: 'hybrid', source: 'slang' }])
    await memoryTool.execute({ action: 'reindex', source: 'memory' }, exec)
    assert.deepEqual(routed.at(-1), ['reindex', { source: 'memory' }])
    await memoryTool.execute({ action: 'slang_append', text: '| 新梗 | 新含义 | 测试群 | 测试 | 无 |' }, exec)
    assert.deepEqual(routed.at(-1), ['slang_append', '| 新梗 | 新含义 | 测试群 | 测试 | 无 |'])
    await memoryTool.execute({ action: 'slang_append', text: '| 新梗 | 新含义 | 测试群 | 测试 | 无 |', source: 'slang' }, exec)
    assert.deepEqual(routed.at(-1), ['slang_append', '| 新梗 | 新含义 | 测试群 | 测试 | 无 |'])

    for (const args of [
      { action: 'search' },
      { action: 'search', query: 'x', top_k: 21 },
      { action: 'search', query: 'x', min_similarity: -0.1 },
      { action: 'search', query: 'x', min_similarity: 1.1 },
      { action: 'search', query: 'x', mode: 'keyword' },
      { action: 'search', query: 'x', source: 'other' },
      { action: 'read', source: 'slang' },
      { action: 'append', text: 'x', source: 'slang' },
      { action: 'slang_append' },
      { action: 'slang_append', text: 'x', source: 'memory' },
      { action: 'replace', text: 'x' },
    ]) {
      await assert.rejects(memoryTool.execute(args, exec))
    }
  })
})

test('qq_memory slang_append writes only 群梗摘录.md, refreshes its index, and reports chunks/fresh', async () => {
  await withTempDir(async dir => {
    const MEMORY_DOC = '# QQ 总控长期记忆\n\n- 既有记忆，不应被梗录写入修改。\n'
    const SLANG_DOC = [
      '# 群梗摘录（测试）',
      '',
      '| 词条 | 含义 | 出自群 | 用法 / 语境 | 贬义 / 敏感 |',
      '|---|---|---|---|---|',
      '| 工字钢 | 已有词条。 | 测试群 | 测试用。 | 无 |',
      '',
    ].join('\n')
    const memoryPath = path.join(dir, 'MEMORY.md')
    const slangPath = path.join(dir, '群梗摘录.md')
    await fs.writeFile(memoryPath, MEMORY_DOC, 'utf8')
    await fs.writeFile(slangPath, SLANG_DOC, 'utf8')
    const config = resolveConfig({
      cwd: dir,
      historyFile: path.join(dir, 'state', 'history.sqlite'),
      memoryEmbeddingModelDir: path.join(dir, 'no-model-here'),
    })
    const runtime = new QQSupervisorRuntime({ logger: { info() {}, warn() {}, error() {} } }, config)
    runtime.sessionId = 'supervisor-self'
    const indexDir = path.dirname(config.historyFile)
    const configuredModel = String(config.memoryEmbeddingModelDir ?? '').trim()
    const modelDir = path.isAbsolute(configuredModel) ? path.normalize(configuredModel) : path.resolve(runtime.workspaceRoot, configuredModel)
    const configuredSlang = String(config.slangFile ?? '').trim()
    const resolvedSlang = path.isAbsolute(configuredSlang) ? path.normalize(configuredSlang) : path.resolve(runtime.workspaceRoot, configuredSlang)
    const calls = []
    const store = new MultiSourceMemorySearch({
      memoryPath: runtime.memoryPath,
      memoryIndexFile: path.join(indexDir, 'memory-semantic-index.json'),
      slangPath: resolvedSlang,
      slangIndexFile: path.join(indexDir, 'slang-semantic-index.json'),
      embedder: makeEmbedder(calls),
    })
    await store.slang.ensureFresh()
    runtime.memorySearchStore = store
    runtime.memorySearchStoreKey = JSON.stringify({
      memoryPath: runtime.memoryPath,
      indexDir,
      modelDir,
      slangPath: resolvedSlang ?? '',
      provider: 'local',
      providerKey: `local:${modelDir}`,
    })

    const row = '| 新梗测试 | 这是新加的梗。 | 测试群 | 测试用。 | 无 |'
    const appended = await runtime.memorySlangAppend(row)
    assert.equal(appended.ok, true)
    assert.equal(appended.action, 'slang_append')
    assert.equal(appended.source, 'slang')
    assert.equal(appended.file, slangPath)
    assert.ok(appended.added > 0)
    assert.ok(appended.bytes > Buffer.byteLength(SLANG_DOC, 'utf8'))
    assert.equal(appended.indexed, true)
    assert.equal(appended.fresh, true)
    assert.equal(appended.rebuilt, true)
    assert.equal(appended.chunks, 2)
    assert.equal(appended.newChunks, 1)
    assert.equal(appended.reusedChunks, 1)
    assert.equal(await fs.readFile(slangPath, 'utf8'), SLANG_DOC + row + '\n')
    assert.equal(await fs.readFile(memoryPath, 'utf8'), MEMORY_DOC)
    await assert.rejects(fs.access(path.join(indexDir, 'memory-semantic-index.json')), /ENOENT/, 'slang append must not build or touch the MEMORY.md index')
    await assert.rejects(store.slang.status().then(() => fs.access(path.join(indexDir, 'memory-semantic-index.json'))), /ENOENT/)

    // append still edits MEMORY.md only (at the end) and leaves the slang file alone.
    const slangBeforeMemoryEdit = await fs.readFile(slangPath, 'utf8')
    const memoryBeforeAppend = await fs.readFile(memoryPath, 'utf8')
    await runtime.memoryAppend('- 追加一条普通记忆。\n')
    assert.equal(await fs.readFile(memoryPath, 'utf8'), `${memoryBeforeAppend}- 追加一条普通记忆。\n`)
    assert.equal(await fs.readFile(slangPath, 'utf8'), slangBeforeMemoryEdit)

    // If indexing fails after the write, the row is already in the file; return
    // ok:true with fresh:false instead of making the caller append it again.
    const originalEnsureFresh = store.slang.ensureFresh.bind(store.slang)
    store.slang.ensureFresh = async () => { throw new Error('simulated slang embedding outage') }
    const secondRow = '| 第三梗 | 索引失败时也已写入。 | 测试群 | 测试用。 | 无 |'
    const failedIndex = await runtime.memorySlangAppend(secondRow)
    assert.equal(failedIndex.ok, true)
    assert.equal(failedIndex.fresh, false)
    assert.equal(failedIndex.indexed, false)
    assert.match(failedIndex.indexError, /simulated slang embedding outage/)
    assert.ok((await fs.readFile(slangPath, 'utf8')).endsWith(`${secondRow}\n`))
    store.slang.ensureFresh = originalEnsureFresh

    await assert.rejects(runtime.memorySlangAppend('   '), /non-whitespace/)
    const originalSlangFile = runtime.config.slangFile
    runtime.config.slangFile = '不存在的群梗表.md'
    await assert.rejects(runtime.memorySlangAppend(row), error => error.code === 'SLANG_FILE_NOT_FOUND')
    runtime.config.slangFile = originalSlangFile
  })
})
