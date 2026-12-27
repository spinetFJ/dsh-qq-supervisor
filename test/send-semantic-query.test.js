import test from 'node:test'
import assert from 'node:assert/strict'

import {
  chunkReasoningQuery,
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
