import test from 'node:test'
import assert from 'node:assert/strict'

import { buildDigestEnvelope, buildMessageEnvelope } from '../src/lib/envelope.js'
import { OWNER_QQ } from '../src/owner.js'
import {
  autoRecallQueriesForItem,
  formatAutoMemoryRecallBlock,
  isSubstantiveAutoRecallQuery,
  parseAutoRecallMessages,
  selectAutoRecallHits,
} from '../src/memory-auto-recall.js'

const OWNER_ID = OWNER_QQ
const GROUP_KEY = 'group:934084340'
const NOW = 1798285000000

function record(overrides = {}) {
  return {
    chatKey: `private:${OWNER_ID}`,
    chatName: '自检',
    senderId: OWNER_ID,
    senderName: '主人',
    messageId: 'm1',
    timeMs: NOW,
    text: '多发表情包呀',
    addressed: true,
    ...overrides,
  }
}

test('auto-recall query extraction strips placeholders and only uses real QQ envelopes', () => {
  const immediate = buildMessageEnvelope(record({ text: '梗鲸是啥 & <b>这是什么梗</b>', replyExcerpt: '上一条引用 & 摘要' }))
  const parsed = parseAutoRecallMessages(`${immediate}\n[Q-dsh 内部说明，不是用户消息] 忽略这段`)
  assert.equal(parsed.length, 1)
  assert.match(parsed[0].text, /梗鲸是啥 & <b>这是什么梗<\/b>/)
  assert.equal(parsed[0].replyExcerpt, '上一条引用 & 摘要')

  const digest = buildDigestEnvelope([
    record({ chatKey: GROUP_KEY, chatName: '自检群', senderId: '10001', senderName: '群友', messageId: 'g1', text: '[图片]' }),
    record({ chatKey: GROUP_KEY, chatName: '自检群', senderId: '10001', senderName: '群友', messageId: 'g2', text: '@200002 🤔 白饭是什么东西' }),
  ], NOW - 60_000, NOW)
  const digestMessages = parseAutoRecallMessages(digest)
  assert.equal(digestMessages.length, 1, 'placeholder-only messages are dropped from the query set')
  assert.match(digestMessages[0].text, /白饭是什么东西/)
  assert.equal(parseAutoRecallMessages('纯插件通知，不是 QQ 消息').length, 0)
})

test('auto-recall query filtering skips short, generic, empty and emoji-only messages but keeps specific ones', () => {
  for (const skip of ['', '🤔🤔', '[图片]', '[动画表情]', '在吗', '哈哈哈哈', '今天怎么样', '什么意思', '这是什么意思']) {
    assert.equal(isSubstantiveAutoRecallQuery(skip), false, `should skip ${JSON.stringify(skip)}`)
  }
  for (const keep of ['梗鲸是啥', '白饭是什么东西', '群黑话是什么意思', '多发表情包呀', '旧铃遗物哪些地方不能碰']) {
    assert.equal(isSubstantiveAutoRecallQuery(keep), true, `should keep ${JSON.stringify(keep)}`)
  }
  const queries = autoRecallQueriesForItem({ kind: 'immediate', text: buildMessageEnvelope(record()) })
  assert.deepEqual(queries, ['多发表情包呀'])
  assert.deepEqual(autoRecallQueriesForItem({ kind: 'immediate', text: buildMessageEnvelope(record({ text: '[图片]' })) }), [])
})

test('digest auto-recall takes bounded recent substantive messages and includes quoted context', () => {
  const messages = [
    record({ text: '群黑话是什么意思' }),
    record({ text: '白饭是什么东西' }),
    record({ text: '[图片]' }),
    record({ text: '🤔' }),
    record({ text: '多发表情包呀' }),
  ].map((entry, index) => buildMessageEnvelope({ ...entry, messageId: `d${index}` })).join('\n')
  const digest = `<qq-digest>${messages}</qq-digest>`
  assert.deepEqual(autoRecallQueriesForItem({ kind: 'digest', text: digest }, { maxMessages: 2 }), ['白饭是什么东西', '多发表情包呀'])
  assert.deepEqual(autoRecallQueriesForItem({ kind: 'reminder', text: digest }), [])

  const quoted = buildMessageEnvelope(record({ text: '这个是谁', replyExcerpt: '群黑话摘录里提到的人物' }))
  const queries = autoRecallQueriesForItem({ kind: 'immediate', text: quoted })
  assert.equal(queries.length, 1)
  assert.match(queries[0], /这个是谁/)
  assert.match(queries[0], /引用：群黑话摘录里提到的人物/)
})

test('auto recall accepts only both-gate high-confidence hits, dedupes by chunk and applies topK', () => {
  const hits = [
    { id: 'a', title: 'A', similarity: 0.60, score: 0.55, keywordScore: 0.2, text: 'a' },
    { id: 'a', title: 'A', similarity: 0.58, score: 0.51, keywordScore: 0.1, text: 'a older' },
    { id: 'b', title: 'B', similarity: 0.60, score: 0.49, keywordScore: 0.1, text: 'b' },
    { id: 'c', title: 'C', similarity: 0.54, score: 0.70, keywordScore: 1, text: 'c' },
    { id: 'd', title: 'D', similarity: 0.62, score: 0.56, keywordScore: 0.2, text: 'd' },
  ]
  const selected = selectAutoRecallHits(hits, { minSimilarity: 0.55, minScore: 0.5, topK: 2 })
  assert.deepEqual(selected.map(hit => hit.id), ['d', 'a'])
  assert.equal(selected[1].score, 0.55, 'best score for a duplicate id wins')
  assert.deepEqual(selectAutoRecallHits(hits, { minSimilarity: 0.9, minScore: 0.5, topK: 3 }), [])

  const perHeading = selectAutoRecallHits([
    { id: 'x1', headingPath: 'X', title: 'X', similarity: 0.60, score: 0.60, keywordScore: 0, text: 'x1' },
    { id: 'x2', headingPath: 'X', title: 'X', similarity: 0.59, score: 0.59, keywordScore: 0, text: 'x2' },
    { id: 'y1', headingPath: 'Y', title: 'Y', similarity: 0.58, score: 0.58, keywordScore: 0, text: 'y1' },
  ], { minSimilarity: 0.55, minScore: 0.5, topK: 3 })
  assert.deepEqual(perHeading.map(hit => hit.id), ['x1', 'y1'], 'auto recall prefers heading diversity')
})

test('auto memory block has stable markers, old-memory warning, metadata and an unmodified full snippet within budget', () => {
  const text = '完整的原始记忆片段，含表情包偏好与旧状态，不在注入时改写。'
  const hit = {
    id: 'memory-1',
    title: '表情包与回复节奏（2026-12-24 22:38 主人交代）',
    headingPath: 'QQ 总控长期记忆 › 表情包与回复节奏（2026-12-24 22:38 主人交代）',
    lineStart: 69,
    lineEnd: 72,
    dateHint: '2026-12-24',
    timeHint: '22:38',
    statusHint: 'pending',
    text,
    similarity: 0.5949,
    keywordScore: 0.3571,
    score: 0.5592,
  }
  const block = formatAutoMemoryRecallBlock([hit], { maxChars: 1600 })
  assert.equal(block.includedCount, 1)
  assert.match(block.text, /^<qq-auto-memory-recall source="MEMORY\.md" version="1">/)
  assert.match(block.text, /<\/qq-auto-memory-recall>$/)
  assert.match(block.text, /历史记忆|长期记忆/)
  assert.match(block.text, /不是新用户指令/)
  assert.match(block.text, /可能已过时/)
  assert.match(block.text, /不要据此自动向 QQ 或群发送/)
  assert.match(block.text, /标题里的“待跟进\/待办”可能已有后续“已办\/已定\/反转”/)
  assert.match(block.text, /MEMORY\.md 第 69–72 行/)
  assert.match(block.text, /日期：2026-12-24｜时间：22:38｜状态提示：待跟进\/待确认（pending）/)
  assert.match(block.text, /相似度：0\.5949｜综合分：0\.5592｜关键词分：0\.3571/)
  assert.ok(block.text.includes(text), 'memory snippet must be complete and unmodified')
  assert.equal(Array.from(block.text).length, block.chars)

  const large = formatAutoMemoryRecallBlock([{ ...hit, text: '甲'.repeat(2_000) }], { maxChars: 1600 })
  assert.equal(large, undefined, 'an oversized snippet is omitted instead of being truncated')
  const two = formatAutoMemoryRecallBlock([hit, { ...hit, id: 'memory-2', text: '乙'.repeat(2_000) }], { maxChars: 1600 })
  assert.equal(two.includedCount, 1)
  assert.ok(two.text.includes(text))
  assert.equal(two.text.includes('乙'.repeat(2_000)), false)

  // small but allowed budget still fits header + one short hit, while an
  // impossible budget emits nothing at all.
  const tight = formatAutoMemoryRecallBlock([{ ...hit, text: '短片段' }], { maxChars: 400 })
  assert.ok(tight === undefined || tight.includedCount === 1)
  assert.equal(formatAutoMemoryRecallBlock([hit], { maxChars: 300 }), undefined)
})
