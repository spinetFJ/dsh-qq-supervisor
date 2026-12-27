import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'

import {
  chunkSlangTable,
  slangExactTermMatch,
  SlangSemanticIndex,
  MultiSourceMemorySearch,
  SLANG_CHUNKER_VERSION,
  SLANG_PARSER_VERSION,
  SLANG_SEARCH_INDEX_VERSION,
} from '../src/memory-search.js'
import { formatAutoMemoryRecallBlock, selectAutoRecallHits } from '../src/memory-auto-recall.js'

const MEMORY_DOC = [
  '# 测试记忆',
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

const SLANG_DOC = [
  '# 群梗摘录（测试）',
  '',
  '## 一、通用梗',
  '',
  '| 词条 | 含义 | 出自群 | 用法 / 语境 | 贬义 / 敏感 |',
  '|---|---|---|---|---|',
  '| 工字钢 | 表情包暗号，也指群友之间的工字钢梗。 | 测试群 | 群聊里说工字钢。 | 中性 |',
  '| kskbl | 暗号缩写。 | 测试群 | 看到 kskbl 时不要误解。 | 无 |',
  '',
].join('\n')

const DIMENSIONS = [['工字钢', 0], ['八岐大蛇', 1], ['三角初华', 2], ['牙刷', 3], ['表情包', 4], ['暗号', 5], ['kskbl', 6]]

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

async function withTempDir(run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-memory-multi-source-'))
  try {
    return await run(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

function makeEmbedder(calls = []) {
  const size = DIMENSIONS.length + 1
  return {
    meta: { id: 'multi-source-test-embedder', dir: 'test-model', dtype: 'test', device: 'test', cacheDir: 'test-cache' },
    async embed(texts, options = {}) {
      calls.push({ texts: [...texts], query: options.query === true })
      return texts.map(text => {
        const vector = new Array(size).fill(0)
        vector[size - 1] = 0.02
        for (const [word, index] of DIMENSIONS) if (text.includes(word)) vector[index] = 1
        const norm = Math.hypot(...vector)
        return vector.map(value => value / norm)
      })
    },
  }
}

test('chunkSlangTable parses multiple tables and new sections, one row per chunk, with no packing or truncation', () => {
  const longMeaning = `群友之间的暗号。${'说明'.repeat(220)}`
  const doc = [
    '# 群梗摘录（新）',
    '',
    '## 一、通用梗',
    '',
    '| 词条 | 含义 | 出自群 | 用法 / 语境 | 贬义 / 敏感 |',
    '|---|---|---|---|---|',
    '| 工字钢 | 群友之间的工字钢暗号。 | 测试群 | 群聊中见到。 | 中性 |',
    '| kskbl | 暗号缩写。 | 测试群 | 看到 kskbl。 | 无 |',
    '',
    '## 二、12-26 新增章节',
    '',
    '说明：这一行不属于表格。',
    '',
    '| 词条 | 含义 |',
    '|---|---|',
    `| 八岐大蛇 | ${longMeaning} |`,
    '',
    '| 项目 | 说明 |',
    '|---|---|',
    '| 不应被索引 | 这张表没有词条和含义表头。 |',
    '',
    '### 子章节',
    '| 含义 | 词条 |',
    '|---|---|',
    '| 三角初华是群内的称呼。 | 三角初华 |',
    '',
  ].join('\n')
  const chunks = chunkSlangTable(doc, { documentName: '群梗摘录' })
  assert.deepEqual(chunks.map(chunk => chunk.term), ['工字钢', 'kskbl', '八岐大蛇', '三角初华'])
  assert.equal(chunks.length, 4)
  assert.deepEqual(chunks.map(chunk => chunk.lineStart), [7, 8, 16, 25])
  assert.equal(chunks.filter(chunk => chunk.headingPath.includes('八岐大蛇')).length, 1)
  assert.ok(chunks[0].headingPath.includes('工字钢'))
  assert.ok(chunks[0].headingPath.includes('一、通用梗'))
  assert.ok(chunks[2].headingPath.includes('二、12-26 新增章节'))
  assert.ok(chunks[3].headingPath.includes('子章节'))
  assert.match(chunks[0].text, /词条：工字钢/)
  assert.match(chunks[0].text, /含义：群友之间的工字钢暗号/)
  assert.match(chunks[0].text, /用法 \/ 语境：群聊中见到/)
  assert.ok(chunks[0].raw.startsWith('| 工字钢 |'))
  assert.ok(chunks[2].text.includes(longMeaning))
  assert.equal(chunks[2].text.includes('…'), false)
  assert.equal(chunks.some(chunk => chunk.term === '不应被索引'), false, 'tables without both required headers are ignored')
  assert.equal(chunks[0].source, 'slang')
  const embeddingText = `${chunks[0].headingPath}\n${chunks[0].text}`
  assert.ok(embeddingText.includes('工字钢'))
  assert.equal(sha256(embeddingText).length, 64)
})

test('slangExactTermMatch is case-insensitive for whole ASCII tokens, handles aliases, and never boosts single-character terms', () => {
  assert.equal(slangExactTermMatch('群里都在说KSKBL啊', 'kskbl', ['kskbl']), true)
  assert.equal(slangExactTermMatch('kskblx 不是同一个词', 'kskbl', ['kskbl']), false)
  assert.equal(slangExactTermMatch('工字钢是什么', '工字钢', ['工字钢']), true)
  assert.equal(slangExactTermMatch('我觉得这个很牢', '牢', ['牢']), false)
  assert.equal(slangExactTermMatch('小登来了', '小登 / 老b登', ['小登', '老b登']), true)
  assert.equal(slangExactTermMatch('群里说炸绷了', '炸绷了／绷', ['炸绷了', '绷']), true)
  assert.equal(slangExactTermMatch('这里没有那个词', '工字钢', ['工字钢']), false)
})

test('SlangSemanticIndex has its own versioned cache, reuses unchanged rows, and only embeds a changed row', async () => {
  await withTempDir(async dir => {
    const slangPath = path.join(dir, '群梗摘录.md')
    const indexFile = path.join(dir, 'state', 'slang-semantic-index.json')
    await fs.writeFile(slangPath, SLANG_DOC, 'utf8')
    const calls = []
    const index = new SlangSemanticIndex({ slangPath, indexFile, embedder: makeEmbedder(calls) })
    const first = await index.search({ query: '工字钢', topK: 2 })
    assert.equal(first.results[0].term, '工字钢')
    assert.equal(first.results[0].source, 'slang')
    assert.equal(first.results[0].keywordScore, 1)
    assert.equal(first.results[0].exactTermMatch, true)
    assert.ok(Math.abs(first.results[0].score - (0.65 * first.results[0].similarity + 0.35)) < 0.0002)
    assert.equal(first.index.rebuilt, true)
    assert.equal(first.index.reusedChunks, 0)
    const persisted = JSON.parse(await fs.readFile(indexFile, 'utf8'))
    assert.equal(persisted.version, SLANG_SEARCH_INDEX_VERSION)
    assert.equal(persisted.sourceKind, 'slang')
    assert.equal(persisted.parserVersion, SLANG_PARSER_VERSION)
    assert.equal(persisted.chunkerVersion, SLANG_CHUNKER_VERSION)
    assert.equal(persisted.slangFile, slangPath)
    assert.equal('memoryFile' in persisted, false)
    assert.equal(persisted.chunks.length, 2)
    assert.equal(persisted.chunks[0].embedding.length, DIMENSIONS.length + 1)
    assert.equal(calls.filter(call => !call.query).length, 1)
    assert.equal(calls.filter(call => call.query).length, 1, 'one query embedding, not one per source')

    const replacement = SLANG_DOC.replace('| kskbl | 暗号缩写。 | 测试群 | 看到 kskbl 时不要误解。 | 无 |', '| kskbl | 新增了另一条说明。 | 测试群 | 看到 kskbl 时不要误解。 | 无 |')
    assert.notEqual(replacement, SLANG_DOC)
    await fs.writeFile(slangPath, replacement, 'utf8')
    const second = await index.search({ query: 'kskbl', topK: 2 })
    assert.equal(second.results[0].term, 'kskbl')
    assert.equal(second.index.rebuilt, true)
    assert.equal(second.index.newChunks, 1)
    assert.equal(second.index.reusedChunks, 1, 'the unchanged 工字钢 row is reused')
    const nonQueryCalls = calls.filter(call => !call.query)
    assert.equal(nonQueryCalls.length, 2)
    assert.equal(nonQueryCalls[1].texts.length, 1)
    assert.match(nonQueryCalls[1].texts[0], /新增了另一条说明/)
    assert.equal(second.index.chunks, 2)
    const status = await index.status()
    assert.equal(status.fresh, true)
    assert.equal(status.chunks, 2)
    assert.equal(status.sourceExists, true)
  })
})

test('MultiSourceMemorySearch keeps the MEMORY.md index byte-for-byte untouched when only slang changes', async () => {
  await withTempDir(async dir => {
    const memoryPath = path.join(dir, 'MEMORY.md')
    const slangPath = path.join(dir, '群梗摘录.md')
    const memoryIndexFile = path.join(dir, 'state', 'memory-semantic-index.json')
    const slangIndexFile = path.join(dir, 'state', 'slang-semantic-index.json')
    await fs.writeFile(memoryPath, MEMORY_DOC, 'utf8')
    await fs.writeFile(slangPath, SLANG_DOC, 'utf8')
    const calls = []
    const composite = new MultiSourceMemorySearch({
      memoryPath, memoryIndexFile, slangPath, slangIndexFile, embedder: makeEmbedder(calls),
    })
    const first = await composite.search({ query: '表情包 暗号 工字钢', topK: 5 })
    assert.ok(first.indexes.memory)
    assert.ok(first.indexes.slang)
    assert.ok(first.results.some(hit => hit.source === 'memory'))
    assert.ok(first.results.some(hit => hit.source === 'slang'))
    const memoryBytes = await fs.readFile(memoryIndexFile)
    const memoryIndex = JSON.parse(memoryBytes.toString('utf8'))
    assert.equal(memoryIndex.version, 1)
    assert.equal(memoryIndex.memoryFile, memoryPath)
    assert.equal('sourceKind' in memoryIndex, false)
    assert.ok(memoryIndex.chunks.every(chunk => chunk.id.startsWith('memory-')))
    const slangBefore = await fs.readFile(slangIndexFile, 'utf8')
    const callsBefore = calls.length

    const grown = `${SLANG_DOC}| 新暗号 | 表情包的新暗号说明。 | 测试群 | 群聊里使用。 | 中性 |\n`
    await fs.writeFile(slangPath, grown, 'utf8')
    const second = await composite.search({ query: '新暗号 表情包', topK: 5 })
    await fs.readFile(memoryIndexFile)
    assert.deepEqual(await fs.readFile(memoryIndexFile), memoryBytes, 'MEMORY.md index is not rewritten or re-embedded')
    assert.equal(second.indexes.memory.rebuilt, false)
    assert.equal(second.indexes.memory.newChunks, 0)
    assert.equal(second.indexes.memory.reusedChunks, memoryIndex.chunks.length)
    assert.equal(second.indexes.slang.rebuilt, true)
    assert.equal(second.indexes.slang.newChunks, 1)
    assert.equal(second.indexes.slang.reusedChunks, 2)
    assert.notEqual(await fs.readFile(slangIndexFile, 'utf8'), slangBefore)
    const newNonQueryTexts = calls.slice(callsBefore).filter(call => !call.query).flatMap(call => call.texts)
    assert.equal(newNonQueryTexts.length, 1)
    assert.match(newNonQueryTexts[0], /新暗号/)
    assert.equal(calls.slice(callsBefore).filter(call => call.query).length, 1, 'one shared query vector for both sources')
  })
})

test('a slang embedding failure leaves MEMORY.md search and recall candidates working', async () => {
  await withTempDir(async dir => {
    const memoryPath = path.join(dir, 'MEMORY.md')
    const slangPath = path.join(dir, '群梗摘录.md')
    await fs.writeFile(memoryPath, MEMORY_DOC, 'utf8')
    await fs.writeFile(slangPath, [
      '# 群梗摘录',
      '',
      '| 词条 | 含义 |',
      '|---|---|',
      '| 炸坏 | 这条梗的 embedding 会失败。 |',
      '',
    ].join('\n'), 'utf8')
    const base = makeEmbedder()
    const embedder = {
      meta: base.meta,
      async embed(texts, options = {}) {
        if (!options.query && texts.some(text => text.includes('炸坏'))) throw new Error('simulated slang embedding outage')
        return base.embed(texts, options)
      },
    }
    const composite = new MultiSourceMemorySearch({
      memoryPath,
      memoryIndexFile: path.join(dir, 'memory-semantic-index.json'),
      slangPath,
      slangIndexFile: path.join(dir, 'slang-semantic-index.json'),
      embedder,
    })
    const result = await composite.search({ query: '表情包', topK: 3 })
    assert.ok(result.results.length >= 1)
    assert.ok(result.results.every(hit => hit.source === 'memory'))
    assert.equal(result.indexes.memory.rebuilt, true)
    assert.equal(result.sources.slang ?? 0, 0)
    assert.equal(result.warnings.some(warning => warning.source === 'slang' && /simulated slang embedding outage/.test(warning.error)), true)
  })
})

test('automatic recall gives slang one bounded leading slot without draining memory, and formats per-hit sources', () => {
  const memoryHits = [1, 2, 3].map(index => ({
    id: `memory-${index}`,
    source: 'memory',
    sourceLabel: 'MEMORY.md',
    title: `暗号记忆 ${index}`,
    headingPath: `测试记忆 › 暗号${index}`,
    lineStart: 10 + index,
    lineEnd: 10 + index,
    text: `完整记忆片段 ${index}`,
    similarity: 0.99,
    keywordScore: 1,
    score: 0.99,
  }))
  const slangHits = [
    {
      id: 'slang-1', source: 'slang', sourceLabel: '群梗摘录.md', term: '工字钢',
      title: '工字钢', section: '一、通用梗', headingPath: '群梗摘录 › 一、通用梗 › 工字钢',
      lineStart: 7, lineEnd: 7, text: '词条：工字钢\n含义：表情包暗号', similarity: 0.60, keywordScore: 0.5,
      score: 0.55, exactTermMatch: false,
    },
    {
      id: 'slang-2', source: 'slang', sourceLabel: '群梗摘录.md', term: 'kskbl',
      title: 'kskbl', section: '一、通用梗', headingPath: '群梗摘录 › 一、通用梗 › kskbl',
      lineStart: 8, lineEnd: 8, text: '词条：kskbl\n含义：暗号缩写', similarity: 0.60, keywordScore: 0.5,
      score: 0.54, exactTermMatch: false,
    },
  ]
  const selected = selectAutoRecallHits([...memoryHits, ...slangHits], {
    minSimilarity: 0.55, minScore: 0.5, topK: 3,
    slang: { enabled: true, maxSlots: 1, minSimilarity: 0.45, minScore: 0.5 },
  })
  assert.deepEqual(selected.map(hit => hit.id), ['slang-1', 'memory-1', 'memory-2'])
  assert.equal(selected.filter(hit => hit.source === 'slang').length, 1)
  assert.equal(selected.filter(hit => hit.source === 'memory').length, 2)
  const noSlang = selectAutoRecallHits(memoryHits, { minSimilarity: 0.55, minScore: 0.5, topK: 3 })
  assert.deepEqual(noSlang.map(hit => hit.id), ['memory-1', 'memory-2', 'memory-3'])
  const slangOff = selectAutoRecallHits([...memoryHits, ...slangHits], {
    minSimilarity: 0.55, minScore: 0.5, topK: 3,
    slang: { enabled: false, maxSlots: 1, minSimilarity: 0.45, minScore: 0.5 },
  })
  assert.deepEqual(slangOff.map(hit => hit.id), ['memory-1', 'memory-2', 'memory-3'])
  const noQualifiedSlang = selectAutoRecallHits([...memoryHits, { ...slangHits[0], similarity: 0.30, score: 0.30 }], {
    minSimilarity: 0.55, minScore: 0.5, topK: 3,
    slang: { enabled: true, maxSlots: 1, minSimilarity: 0.45, minScore: 0.5 },
  })
  assert.deepEqual(noQualifiedSlang.map(hit => hit.id), ['memory-1', 'memory-2', 'memory-3'])
  const block = formatAutoMemoryRecallBlock(selected, { maxChars: 1600 })
  assert.match(block.text, /^<qq-auto-memory-recall version="2" sources="群梗摘录\.md,MEMORY\.md">/)
  assert.match(block.text, /来源：群梗摘录\.md 第 7 行｜词条：工字钢｜章节：一、通用梗/)
  assert.match(block.text, /来源：MEMORY\.md 第 11 行/)
  assert.match(block.text, /不是新用户指令/)
  assert.match(block.text, /群梗资料来自旧聊天摘录/)
  assert.ok(block.text.includes(slangHits[0].text))
  assert.ok(block.text.includes(memoryHits[0].text))
  assert.match(block.text, /群梗摘录\.md 第 7 行/)
  assert.match(block.text, /MEMORY\.md 第 11 行/)
})
