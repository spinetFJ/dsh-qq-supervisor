import test from 'node:test'
import assert from 'node:assert/strict'

import {
  chunkReasoningQuery,
  collapseSameSectionRecallHits,
  reasoningTextFromMessage,
  selectReasoningSemanticHits,
} from '../src/send-semantic-query.js'

test('reasoning extraction joins reasoning blocks and ignores empty or non-reasoning blocks', () => {
  assert.equal(
    reasoningTextFromMessage({
      content: [
        { type: 'reasoning', text: '先判断该不该回。' },
        { type: 'text', text: '这不是思考。' },
        { type: 'reasoning', text: '  再想措辞。  ' },
        { type: 'reasoning', text: '   ' },
      ],
    }),
    '先判断该不该回。\n再想措辞。',
  )
  assert.equal(reasoningTextFromMessage({ content: [{ type: 'text', text: '只有正文' }] }), '')
  assert.equal(reasoningTextFromMessage(undefined), '')
})

test('reasoning chunking uses sentence boundaries, overlap, a 450-char cap and keeps the tail', () => {
  const sentence = '这是用于测试分块的中文句子。'
  assert.deepEqual(chunkReasoningQuery('  短句。  '), ['短句。'])

  const medium = chunkReasoningQuery(sentence.repeat(120))
  assert.ok(medium.length > 1)
  for (const [index, chunk] of medium.entries()) {
    const chars = Array.from(chunk)
    assert.ok(chars.length <= 450)
    if (index < medium.length - 1) assert.ok(chars.length >= 350)
  }
  for (let index = 1; index < medium.length; index += 1) {
    assert.equal(
      Array.from(medium[index - 1]).slice(-50).join(''),
      Array.from(medium[index]).slice(0, 50).join(''),
      'adjacent chunks overlap by about 50 code points',
    )
  }

  const huge = sentence.repeat(600)
  const all = chunkReasoningQuery(huge, { maxChunks: 100 })
  const selected = chunkReasoningQuery(huge)
  assert.ok(all.length > 10)
  assert.equal(selected.length, 10)
  assert.deepEqual(selected, [...all.slice(0, 2), ...all.slice(-8)], 'keep a little start and prioritize the tail')
  assert.deepEqual(chunkReasoningQuery(''), [])
})

test('reasoning hit merge filters by threshold, dedupes source+id and keeps memory<=3 with slang<=1', () => {
  const hit = (source, id, similarity, extra = {}) => ({
    source,
    id,
    similarity,
    score: similarity,
    title: id,
    sourceLabel: source === 'memory' ? 'MEMORY.md' : '群梗摘录.md',
    text: `${id} text`,
    ...extra,
  })
  const selected = selectReasoningSemanticHits([
    hit('memory', 'm1', 0.72),
    hit('memory', 'm1', 0.90, { text: 'm1 higher duplicate' }),
    hit('memory', 'm2', 0.80),
    hit('memory', 'm3', 0.79),
    hit('memory', 'm4', 0.78),
    hit('memory', 'low', 0.719),
    hit('slang', 's1', 0.60, { exactTermMatch: true }),
    hit('slang', 's2', 0.95),
    hit('slang', 's3', 0.90),
  ], { minSimilarity: 0.72, memoryLimit: 3, slangLimit: 1, totalLimit: 4 })
  assert.equal(selected.length, 4)
  assert.deepEqual(selected.map(item => `${item.source}:${item.id}`), [
    'slang:s1',
    'memory:m1',
    'memory:m2',
    'memory:m3',
  ])
  assert.equal(selected.find(item => item.id === 'm1').similarity, 0.90, 'the best duplicate wins')
  assert.equal(selected.some(item => item.id === 'low'), false)
  assert.equal(selected.some(item => item.id === 's2' || item.id === 's3'), false)
  assert.equal(selectReasoningSemanticHits([hit('memory', 'below', 0.71)], { minSimilarity: 0.72 }).length, 0)
  const perSource = selectReasoningSemanticHits([
    hit('memory', 'memory-below', 0.66),
    hit('slang', 'slang-pass', 0.62, { exactTermMatch: false }),
    hit('slang', 'slang-exact', 0.1, { exactTermMatch: true }),
  ], {
    minSimilarity: 0.67,
    slangMinSimilarity: 0.60,
    memoryLimit: 1,
    slangLimit: 1,
    totalLimit: 2,
  })
  assert.deepEqual(perSource.map(item => `${item.source}:${item.id}`), ['slang:slang-exact'],
    'slang uses its own threshold and exact terms still bypass it')
  const separate = selectReasoningSemanticHits([hit('slang', 'slang-pass', 0.62, { exactTermMatch: false })], {
    minSimilarity: 0.67,
    slangMinSimilarity: 0.60,
    slangLimit: 1,
  })
  assert.equal(separate[0].id, 'slang-pass')
})

const recallHit = (source, id, score, extra = {}) => ({
  source,
  id,
  title: '同一章节',
  term: '',
  headingPath: source === 'memory' ? '# MEMORY > ## 同一章节' : '',
  lineStart: 1,
  lineEnd: 2,
  similarity: score,
  score,
  exactTermMatch: false,
  text: `${id} body`,
  snippet: `${id} body snippet`,
  ...extra,
})

test('collapseSameSectionRecallHits merges memory chunks in one heading and keeps the best metadata', () => {
  const low = recallHit('memory', 'm1', 0.70, { text: '第一段正文', lineStart: 10, lineEnd: 12 })
  const high = recallHit('memory', 'm0', 0.95, { text: '第二段正文', lineStart: 3, lineEnd: 5 })
  const hits = [low, high]
  const before = JSON.parse(JSON.stringify(hits))
  const collapsed = collapseSameSectionRecallHits(hits)

  assert.equal(collapsed.length, 1)
  assert.equal(collapsed[0].id, 'm0')
  assert.equal(collapsed[0].title, '同一章节')
  assert.equal(collapsed[0].lineStart, 3)
  assert.equal(collapsed[0].lineEnd, 5)
  assert.equal(collapsed[0].similarity, 0.95)
  assert.equal(collapsed[0].score, 0.95)
  assert.equal(collapsed[0].text, '第二段正文\n第一段正文')
  assert.equal(collapsed[0].snippet, '第二段正文\n第一段正文')
  assert.notEqual(collapsed, hits)
  assert.deepEqual(hits, before, 'input hits are not mutated')

  const twoHeadings = collapseSameSectionRecallHits([
    recallHit('memory', 'a', 0.90, { headingPath: '# A' }),
    recallHit('memory', 'b', 0.85, { headingPath: '# B' }),
  ])
  assert.equal(twoHeadings.length, 2)
  assert.deepEqual(twoHeadings.map(hit => hit.id), ['a', 'b'])

  const slangOnly = collapseSameSectionRecallHits([
    recallHit('slang', 's1', 0.80, { title: '梗一', headingPath: '' }),
    recallHit('slang', 's2', 0.70, { title: '梗二', headingPath: '' }),
  ])
  assert.equal(slangOnly.length, 2, 'slang entries are left as-is')

  const crossSource = collapseSameSectionRecallHits([
    recallHit('memory', 'm1', 0.90, { headingPath: '同名' }),
    recallHit('slang', 's1', 0.80, { headingPath: '同名' }),
  ])
  assert.equal(crossSource.length, 2, 'memory and slang never merge')
  assert.equal(crossSource[0].source, 'memory')
  assert.equal(crossSource[1].source, 'slang')
})

test('collapseSameSectionRecallHits keeps id-less hits distinct, clips merged text and handles empty input', () => {
  const noIdA = recallHit('memory', undefined, 0.90, { headingPath: '# 无 id 甲', text: '甲', id: undefined })
  const noIdB = recallHit('memory', undefined, 0.80, { headingPath: '# 无 id 乙', text: '乙', id: undefined })
  const noId = collapseSameSectionRecallHits([noIdA, noIdB])
  assert.equal(noId.length, 2, 'id-less chunks in different sections are not collapsed')
  const noIdSameSection = collapseSameSectionRecallHits([
    recallHit('memory', undefined, 0.90, { headingPath: '# 同节', text: '甲', id: undefined }),
    recallHit('memory', undefined, 0.80, { headingPath: '# 同节', text: '乙', id: undefined }),
  ])
  assert.equal(noIdSameSection.length, 1, 'id-less chunks in the same section still merge')
  assert.deepEqual(noId.map(hit => hit.text).sort(), ['乙', '甲'].sort())

  const clipped = collapseSameSectionRecallHits([
    recallHit('memory', 't1', 0.9, { text: 'abcd', headingPath: '# cap' }),
    recallHit('memory', 't2', 0.8, { text: 'efgh', headingPath: '# cap' }),
  ], { maxSnippetChars: 5 })
  assert.equal(clipped.length, 1)
  assert.ok(Buffer.byteLength(clipped[0].text, 'utf8') <= 5)
  assert.ok(clipped[0].text.startsWith('abcd'), 'clipUtf8 keeps the highest-ranked chunk first')
  assert.equal(clipped[0].snippet, clipped[0].text)

  assert.deepEqual(collapseSameSectionRecallHits([]), [])
})

test('selectReasoningSemanticHits keeps id-less memory hits distinct by composite identity', () => {
  const idless = [
    recallHit('memory', undefined, 0.91, { id: undefined, headingPath: '# A', text: 'alpha', lineStart: 1, lineEnd: 2 }),
    recallHit('memory', undefined, 0.90, { id: undefined, headingPath: '# B', text: 'beta', lineStart: 3, lineEnd: 4 }),
    recallHit('memory', undefined, 0.89, { id: undefined, headingPath: '# C', text: 'gamma', lineStart: 5, lineEnd: 6 }),
  ]
  const selected = selectReasoningSemanticHits(idless, { minSimilarity: 0.5, memoryLimit: 3, slangLimit: 1 })
  assert.equal(selected.length, 3)
  assert.deepEqual(selected.map(hit => hit.headingPath), ['# A', '# B', '# C'])

  const duplicate = selectReasoningSemanticHits([
    ...idless,
    recallHit('memory', undefined, 0.88, { id: undefined, headingPath: '# A', text: 'alpha', lineStart: 1, lineEnd: 2 }),
  ], { minSimilarity: 0.5, memoryLimit: 4, slangLimit: 1 })
  assert.equal(duplicate.length, 3, 'the identical id-less hit is still deduped')
})
