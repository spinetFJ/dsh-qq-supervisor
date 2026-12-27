import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { QQHistoryStore } from '../src/history.js'
import { OWNER_QQ } from '../src/owner.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { buildTools } from '../src/tools/index.js'

const OWNER = OWNER_QQ
const OWNER_ENVELOPE = `<qq-message chat="private:${OWNER}" sender_id="${OWNER}" addressed="true">找旧消息</qq-message>`
const GROUP_ENVELOPE = '<qq-message chat="group:900" sender_id="20001" addressed="true">群友找旧消息</qq-message>'

function record(overrides = {}) {
  return {
    chatKey: `private:${OWNER}`,
    chatName: '主人私聊',
    senderId: OWNER,
    senderName: '主人',
    messageId: 'm1',
    timeMs: 1_798_138_564_000,
    text: '我今天做了一天仰卧起坐了',
    addressed: true,
    isSelf: false,
    ...overrides,
  }
}

function makeRuntime(dir, recordSet) {
  const ctx = { logger: { info() {}, warn() {}, error() {} } }
  const runtime = new QQSupervisorRuntime(ctx, {
    cwd: dir,
    historyFile: path.join(dir, 'history.sqlite'),
    mediaDownload: false,
    historyMaxMessages: 10,
  })
  runtime.started = true
  runtime.stopping = false
  runtime.sessionId = 'supervisor-test'
  runtime.currentInboundText = OWNER_ENVELOPE
  runtime.domain = { table: () => ({ get: () => undefined }) }
  runtime.historyStore = new QQHistoryStore(runtime.config.historyFile).open()
  for (const item of recordSet) runtime.historyStore.insert(item)
  runtime.historySemanticIndex = {
    searches: [],
    async search(input) {
      this.searches.push(input)
      const top = recordSet.find(item => item.chatKey === input.chat || input.chat === undefined) ?? recordSet[0]
      const hit = {
        id: 'history-1-0',
        rowId: 1,
        messageId: top.messageId,
        chat: top.chatKey,
        chatName: top.chatName,
        senderId: top.senderId,
        senderName: top.senderName,
        time: top.timeMs,
        timeIso: '2026-12-25T02:56:04+08:00',
        isSelf: top.isSelf === true,
        addressed: top.addressed === true,
        text: top.text,
        matchedText: top.text,
        chunkIndex: 0,
        chunkCount: 1,
        similarity: 0.84,
        keywordScore: 0.5,
        score: 0.79,
      }
      return {
        query: input.query,
        mode: input.mode,
        topK: input.topK,
        minSimilarity: input.minSimilarity,
        returned: 1,
        total: 1,
        results: [hit],
        index: { indexedMessages: 1, indexedChunks: 1, indexing: false },
      }
    },
  }
  return runtime
}

test('qq_chat search mode=semantic returns normal archive messages with similarity and keeps owner scope', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-history-semantic-search-'))
  const runtime = makeRuntime(dir, [
    record(),
    record({
      chatKey: 'group:900',
      chatName: '测试群',
      senderId: '20001',
      senderName: '小红',
      messageId: 'g1',
      text: '群里也聊到了仰卧起坐',
      addressed: false,
    }),
  ])
  try {
    const result = await runtime.searchHistory({ mode: 'semantic', query: '你记得我做仰卧起坐吗', limit: 5, min_similarity: 0.6 })
    assert.equal(result.source, 'archive-semantic')
    assert.equal(result.mode, 'semantic')
    assert.equal(result.query, '你记得我做仰卧起坐吗')
    assert.equal(result.total, 1)
    assert.equal(result.limit, 5)
    assert.equal(result.offset, 0)
    assert.equal(result.hasMore, false)
    assert.equal(result.minSimilarity, 0.6)
    const message = result.messages[0]
    assert.equal(message.messageId, 'm1')
    assert.equal(message.chat, `private:${OWNER}`)
    assert.equal(message.text, '我今天做了一天仰卧起坐了')
    assert.equal(message.timeIso.startsWith('2026-12-25T02:56:04'), true)
    assert.equal(message.similarity, 0.84)
    assert.equal(message.score, 0.79)
    assert.equal(typeof message.isSelf, 'boolean')
    assert.equal(runtime.historySemanticIndex.searches.length, 1)
    assert.equal(runtime.historySemanticIndex.searches[0].query, '你记得我做仰卧起坐吗')
    assert.equal(runtime.historySemanticIndex.searches[0].topK, 5)
    assert.equal(runtime.historySemanticIndex.searches[0].minSimilarity, 0.6)
    assert.equal(runtime.historySemanticIndex.searches[0].mode, 'hybrid')
    assert.equal('allowedChats' in runtime.historySemanticIndex.searches[0], false)

    // The existing default keyword path is still the synchronous, exact-match shape.
    const keyword = runtime.searchHistory({ query: '仰卧起坐' })
    assert.equal(keyword.source, 'archive')
    assert.equal(keyword.total, 2)
    assert.equal('mode' in keyword, false)

    const tool = buildTools(runtime).find(candidate => candidate.name === 'qq_chat')
    const exec = { agent: { id: 'supervisor-test' }, signal: new AbortController().signal, callId: 'call-semantic' }
    const viaTool = await tool.execute({ action: 'search', mode: 'semantic', query: '仰卧起坐', min_similarity: 0.6, limit: 3 }, exec)
    assert.equal(viaTool.source, 'archive-semantic')
    assert.equal(viaTool.messages[0].messageId, 'm1')
    assert.equal(runtime.historySemanticIndex.searches.at(-1).topK, 3)
    await assert.rejects(
      tool.execute({ action: 'search', mode: 'bad', query: '仰卧起坐' }, exec),
      /mode must be/,
    )
    await assert.rejects(
      tool.execute({ action: 'search', mode: 'semantic', query: '仰卧起坐', min_similarity: 2 }, exec),
      /min_similarity must be/,
    )

    // Non-owner access remains scoped to their own private chat/current group.
    runtime.currentInboundText = GROUP_ENVELOPE
    await assert.rejects(
      runtime.searchHistory({ mode: 'semantic', query: '仰卧起坐', chat: `private:${OWNER}` }),
      error => error.code === 'HISTORY_FORBIDDEN',
    )
    await runtime.searchHistory({ mode: 'semantic', query: '仰卧起坐', chat: 'group:900' })
    const scopedSearch = runtime.historySemanticIndex.searches.at(-1)
    assert.deepEqual(scopedSearch.allowedChats.sort(), ['group:900', 'private:20001'])
    assert.equal(scopedSearch.chat, 'group:900')
    assert.throws(
      () => runtime.searchHistory({ mode: 'invalid', query: 'x' }),
      /mode must be/,
    )
  } finally {
    runtime.historyStore?.close()
    await fs.rm(dir, { recursive: true, force: true })
  }
})
