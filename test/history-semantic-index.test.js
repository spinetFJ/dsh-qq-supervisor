import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { QQHistoryStore } from '../src/history.js'
import { OWNER_QQ } from '../src/owner.js'
import { HistorySemanticIndex, chunkHistoryText } from '../src/history-semantic-index.js'

const OWNER = OWNER_QQ
const SELF = '200002'
const OTHER = '123456789'
const DAY = Date.UTC(2026, 11, 25, 2, 56)

function makeEmbedder(calls = []) {
  const dimensions = [
    ['仰卧起坐', 0],
    ['减肥', 1],
    ['表情包', 2],
    ['股票', 3],
    ['长消息', 4],
    ['群聊', 5],
  ]
  return {
    meta: { id: 'history-test-embedder', dir: 'test-model', dtype: 'test', device: 'test', cacheDir: 'test-cache' },
    async embed(texts, options = {}) {
      calls.push({ texts: [...texts], query: options.query === true })
      return texts.map(text => {
        const vector = [0.02, 0.02, 0.02, 0.02, 0.02, 0.02, 0.01]
        for (const [word, index] of dimensions) if (text.includes(word)) vector[index] = 1
        const norm = Math.hypot(...vector)
        return vector.map(value => value / norm)
      })
    },
  }
}

function record(overrides = {}) {
  return {
    chatKey: `private:${OWNER}`,
    chatName: '主人私聊',
    messageId: 'm1',
    senderId: OWNER,
    senderName: '主人',
    timeMs: DAY,
    text: '我今天做了一天仰卧起坐了',
    addressed: true,
    isSelf: false,
    ...overrides,
  }
}

async function withTempDir(run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-history-semantic-'))
  try {
    return await run(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

async function makeIndex(dir, store, embedder, options = {}) {
  return new HistorySemanticIndex({
    historyStore: store,
    indexFile: path.join(dir, 'history-semantic-index.sqlite'),
    embedder,
    batchSize: 2,
    ...options,
  })
}

test('chunkHistoryText keeps ordinary messages whole and splits only very long messages with overlap', () => {
  assert.deepEqual(chunkHistoryText('  我今天做了一天仰卧起坐了  '), ['我今天做了一天仰卧起坐了'])
  assert.deepEqual(chunkHistoryText('   '), [])
  const long = '甲'.repeat(900)
  const chunks = chunkHistoryText(long, { maxChars: 360, overlapChars: 60 })
  assert.equal(chunks.length, 3)
  assert.equal(chunks[0].length, 360)
  assert.equal(chunks[1].length, 360)
  assert.equal(chunks[2].length, 300)
  assert.equal(chunks[0].slice(-60), chunks[1].slice(0, 60))
  assert.equal(chunks[1].slice(-60), chunks[2].slice(0, 60))
})

test('history index backfills all archived chats, returns full original text, and covers cross-chat semantic recall', async () => {
  await withTempDir(async dir => {
    const store = new QQHistoryStore(path.join(dir, 'history.sqlite')).open()
    const calls = []
    let index
    try {
      store.insert(record())
      store.insert(record({
        messageId: 'g1',
        chatKey: 'group:934084340',
        chatName: '测试群',
        senderId: OTHER,
        senderName: '群友',
        timeMs: DAY + 60_000,
        text: '昨天群里聊到表情包真的很好用',
      }))
      store.insert(record({
        messageId: 's1',
        senderId: SELF,
        senderName: '铃',
        isSelf: true,
        timeMs: DAY + 120_000,
        text: '我也做了仰卧起坐',
      }))
      store.insert(record({
        messageId: 'long',
        timeMs: DAY + 180_000,
        text: `长消息开头 ${'甲'.repeat(700)} 最后也说到减肥`,
      }))
      store.insert(record({ messageId: 'empty', timeMs: DAY + 240_000, text: '' }))
      const embedder = makeEmbedder(calls)
      index = await makeIndex(dir, store, embedder)
      await index.start()
      await index.whenIdle()

      const status = await index.status()
      assert.equal(status.upToDate, true)
      assert.equal(status.totalMessages, 5)
      assert.equal(status.messages, 4, 'empty text is advanced past but has no embedding row')
      assert.equal(status.chunks, 6, 'long message contributes three chunks; other three messages one each')
      assert.equal(status.lastRowId, 5)
      assert.equal(status.maxRowId, 5)
      assert.equal(status.model.id, 'history-test-embedder')
      assert.equal(calls.some(call => call.query === false), true)

      const recall = await index.search({ query: '你记得我之前做仰卧起坐吗', topK: 5 })
      assert.equal(recall.returned, 2)
      assert.equal(recall.total, 2)
      const ownerHit = recall.results.find(hit => hit.messageId === 'm1')
      assert.ok(ownerHit)
      assert.equal(ownerHit.chat, `private:${OWNER}`)
      assert.equal(ownerHit.chatName, '主人私聊')
      assert.equal(ownerHit.senderId, OWNER)
      assert.equal(ownerHit.senderName, '主人')
      assert.equal(ownerHit.text, '我今天做了一天仰卧起坐了')
      assert.equal(ownerHit.timeIso.startsWith('2026-12-25T'), true)
      assert.ok(ownerHit.similarity >= 0.8)
      assert.ok(ownerHit.score >= 0.5)
      assert.equal(recall.results.some(hit => hit.isSelf === true), true, 'archived self messages are searchable too')

      const crossChat = await index.search({ query: '表情包', topK: 5 })
      assert.equal(crossChat.returned, 1)
      assert.equal(crossChat.results[0].chat, 'group:934084340')
      assert.equal(crossChat.results[0].chatName, '测试群')
      assert.equal(crossChat.results[0].senderName, '群友')

      const scoped = await index.search({ query: '表情包', allowedChats: [`private:${OWNER}`] })
      assert.equal(scoped.returned, 0)
      const filtered = await index.search({ query: '仰卧起坐', chat: `private:${OWNER}`, sender: OWNER })
      assert.equal(filtered.returned, 1)
      assert.equal(filtered.results[0].messageId, 'm1')
      const before = await index.search({ query: '仰卧起坐', before: DAY + 1 })
      assert.equal(before.returned, 1)
      const after_ = await index.search({ query: '仰卧起坐', after: DAY + 1 })
      assert.equal(after_.returned, 1)
      assert.equal(after_.results[0].messageId, 's1')

      const longHit = await index.search({ query: '长消息最后减肥', topK: 5, minSimilarity: 0.3 })
      const longResult = longHit.results.find(hit => hit.messageId === 'long')
      assert.ok(longResult)
      assert.equal(longResult.chat, `private:${OWNER}`)
      assert.equal(longResult.chunkCount, 3)
      assert.ok(longResult.text.includes('长消息开头'))
      assert.ok(longResult.text.includes('最后也说到减肥'), 'hit carries the full original text, not only the embedding chunk')
    } finally {
      try { await index?.stop() } catch { /* ignore */ }
      store.close()
    }
  })
})

test('new archive inserts are encoded incrementally and the index survives reopen without re-embedding', async () => {
  await withTempDir(async dir => {
    const file = path.join(dir, 'history.sqlite')
    let store = new QQHistoryStore(file).open()
    const calls = []
    const embedder = makeEmbedder(calls)
    const index = await makeIndex(dir, store, embedder)
    const off = store.onChange(() => index.notifyChanged())
    try {
      store.insert(record({ messageId: 'old', text: '我今天做了一天仰卧起坐了' }))
      await index.start()
      await index.whenIdle()
      assert.equal(calls.flatMap(call => call.texts).filter(text => text.includes('仰卧起坐')).length, 1)

      calls.length = 0
      store.insert(record({ messageId: 'new', timeMs: DAY + 300_000, text: '我最近开始减肥了，晚上少吃' }))
      await index.whenIdle()
      assert.equal(calls.length, 1)
      assert.deepEqual(calls[0].texts, ['我最近开始减肥了，晚上少吃'])
      const hit = await index.search({ query: '最近减肥', topK: 3 })
      assert.equal(hit.results[0].messageId, 'new')
      assert.equal(hit.results[0].text, '我最近开始减肥了，晚上少吃')
      assert.equal((await index.status()).messages, 2)

      off()
      await index.stop()
      store.close()
      const reopenCalls = []
      store = new QQHistoryStore(file).open()
      const reopened = await makeIndex(dir, store, makeEmbedder(reopenCalls))
      await reopened.start()
      await reopened.whenIdle()
      assert.equal(reopenCalls.length, 0, 'reopening a fresh persisted index does not re-embed existing rows')
      const reopenedStatus = await reopened.status()
      assert.equal(reopenedStatus.upToDate, true)
      assert.equal(reopenedStatus.messages, 2)
      assert.equal((await reopened.search({ query: '仰卧起坐' })).results[0].messageId, 'old')
      await reopened.stop()
    } finally {
      try { off?.() } catch { /* ignore */ }
      try { await index.stop() } catch { /* ignore */ }
      try { store.close() } catch { /* ignore */ }
    }
  })
})
