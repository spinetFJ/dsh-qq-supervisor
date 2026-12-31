import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { resolveConfig } from '../src/config.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { BUFFER_KEY, DEFAULT_META, INBOX_KEY, META_KEY } from '../src/state.js'
import { buildMessageEnvelope } from '../src/lib/envelope.js'
import { buildTools } from '../src/tools/index.js'
import { OWNER_QQ } from '../src/owner.js'

function installFakeDomain(runtime) {
  const tables = new Map()
  runtime.domain = {
    table(name) {
      if (!tables.has(name)) {
        const map = new Map()
        tables.set(name, {
          get: key => map.get(key),
          put: async (key, value) => { map.set(key, value) },
          update: async (key, change) => {
            const next = change(map.get(key))
            map.set(key, next)
            return next
          },
          entries: () => map.entries(),
        })
      }
      return tables.get(name)
    },
  }
}

function memeGalleryKey(runtime) {
  return JSON.stringify({
    directory: path.normalize(runtime.config.memeGalleryDir),
    modelDir: path.normalize(runtime.config.stickerEmbeddingModelDir),
    pythonPath: path.normalize(runtime.config.stickerEmbeddingPython),
    indexFile: path.normalize(runtime.config.stickerEmbeddingIndexFile),
    provider: 'local',
    providerKey: `local:${path.normalize(runtime.config.stickerEmbeddingModelDir)}`,
  })
}

function installGalleryStub(runtime, search, ingestMessage) {
  runtime.memeGallery = {
    search,
    ...(ingestMessage === undefined ? {} : { ingestMessage }),
    async status() {
      return { entries: 1, images: 1, totalEntries: 1, totalImages: 1, vectors: 1, metadataFile: 'm', vectorIndexFile: 'v', metadataBytes: 1, vectorIndexBytes: 1 }
    },
  }
  runtime.memeGalleryKey = memeGalleryKey(runtime)
}

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const PNG_DATA_URL = `data:image/png;base64,${PNG_BASE64}`

function hit(chatKey, overrides = {}) {
  return {
    id: 'meme-private-1',
    chatKey,
    chatName: '主人私聊',
    messageId: 'old-message',
    senderId: String(OWNER_QQ),
    senderName: '主人',
    timeMs: 1_700_000_000_000,
    text: '[图片] 戴墨镜的猫',
    sha256: 'sha-private-1',
    path: 'E:/models/qq-meme-gallery/images/private-one.png',
    file: 'private-one.png',
    mime: 'image/png',
    bytes: 100,
    similarity: 0.91,
    seenCount: 1,
    contextBefore: [{ messageId: 'before', senderName: '主人', text: '你看这个' }],
    contextAfter: [{ messageId: 'after', senderName: '主人', text: '哈哈哈' }],
    ...overrides,
  }
}

function envelope(text, overrides = {}) {
  return buildMessageEnvelope({
    chatKey: `private:${OWNER_QQ}`,
    chatName: '主人私聊',
    senderId: OWNER_QQ,
    senderName: '主人',
    messageId: 'meme-current',
    timeMs: Date.now(),
    text,
    addressed: true,
    ...overrides,
  })
}

async function withRuntime(config, run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'qq-meme-runtime-'))
  try {
    const prompts = []
    const sessionController = {
      async prompt(request) { prompts.push(request); return { accepted: true } },
      async cancel() { return { accepted: true } },
    }
    const ctx = {
      logger: { info() {}, warn() {}, error() {} },
      get(name) { return name === 'sessionController' ? sessionController : undefined },
      on() { return () => {} },
    }
    ctx.sessionController = sessionController
    const resolved = resolveConfig({
      cwd: dir,
      historyFile: path.join(dir, 'state', 'history.sqlite'),
      memoryEmbeddingModelDir: path.join(dir, 'fake-memory-model'),
      stickerEmbeddingEnabled: true,
      stickerEmbeddingModelDir: path.join(dir, 'fake-qwen-model'),
      stickerEmbeddingPython: path.join(dir, 'fake-python.exe'),
      stickerEmbeddingIndexFile: path.join(dir, 'sticker-index.json'),
      memeGalleryDir: path.join(dir, 'meme-gallery'),
      autoMemoryRecallEnabled: false,
      historySemanticEnabled: false,
      autoHistoryRecallEnabled: false,
      autoMemeRecallTimeoutMs: 2_000,
      ...config,
    })
    const runtime = new QQSupervisorRuntime(ctx, resolved)
    runtime.sessionId = 'supervisor-self'
    runtime.abort = new AbortController()
    installFakeDomain(runtime)
    await runtime.domain.table('inbox').put(INBOX_KEY, { items: [] })
    return await run({ runtime, prompts, dir, resolved })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function flush(runtime, item) {
  await runtime.domain.table('inbox').put(INBOX_KEY, { items: [item] })
  runtime.schedulePump()
  await runtime.pumpPromise
}

test('normal QQ wake injects a current-chat-only meme recall block with image path, seen info and context', async () => {
  await withRuntime({}, async ({ runtime, prompts }) => {
    const calls = []
    const privateChat = `private:${OWNER_QQ}`
    installGalleryStub(runtime, async input => {
      calls.push(input)
      return { hits: input.chatKey === privateChat ? [hit(privateChat)] : [] }
    })
    const text = envelope('你还记得我之前发的这张图吗')
    await flush(runtime, {
      id: 'meme-wake',
      kind: 'immediate',
      interrupt: true,
      chatKey: privateChat,
      messageId: 'meme-current',
      memeText: '你还记得我之前发的这张图吗',
      attachments: [{ id: 'att-current', kind: 'image', path: 'E:/temp/current.png' }],
      text,
      createdAt: Date.now(),
    })

    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].content.length, 2, 'original envelope plus the separate meme recall block')
    assert.equal(prompts[0].content[0].text, text)
    const block = prompts[0].content[1].text
    assert.match(block, /^<qq-auto-meme-recall version="1" source="当前聊天梗图库" chat="private:/)
    assert.match(block, /图片：E:\/models\/qq-meme-gallery\/images\/private-one\.png/)
    assert.match(block, /相似度：0\.9100/)
    assert.match(block, /当次：/)
    assert.match(block, /前文：主人：你看这个/)
    assert.match(block, /后文：主人：哈哈哈/)
    assert.equal(calls.length, 2, 'one image query plus one text query')
    assert.equal(calls.every(call => call.chatKey === privateChat), true)
    assert.equal(calls.some(call => call.imagePath === 'E:/temp/current.png'), true)
    assert.equal(calls.some(call => call.query === '你还记得我之前发的这张图吗'), true)
    assert.equal(calls.find(call => call.imagePath !== undefined).minScore, 0.78)
    assert.equal(calls.find(call => call.query !== undefined).minScore, 0.50)
    assert.equal(calls.every(call => call.excludeMessageId === 'meme-current'), true)
    assert.equal(runtime.lastAutoMemeRecall.outcome, 'injected')
    assert.equal(runtime.lastAutoMemeRecall.trigger, 'immediate')
    assert.equal(runtime.lastAutoMemeRecall.chatKey, privateChat)
  })
})

test('meme recall failure is silent and no block is injected; non-immediate items skip it', async () => {
  await withRuntime({}, async ({ runtime, prompts }) => {
    installGalleryStub(runtime, async () => { throw new Error('simulated gallery outage') })
    const text = envelope('这张梗图是什么')
    await flush(runtime, {
      id: 'meme-error',
      kind: 'immediate',
      interrupt: true,
      chatKey: `private:${OWNER_QQ}`,
      messageId: 'meme-current',
      memeText: '这张梗图是什么',
      text,
      createdAt: Date.now(),
    })
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].content.length, 1, 'failure leaves the original envelope untouched')
    assert.equal(runtime.lastAutoMemeRecall.outcome, 'error')
    assert.match(runtime.lastAutoMemeRecall.error, /simulated gallery outage/)

    await runtime.domain.table('inbox').put(INBOX_KEY, { items: [] })
    await flush(runtime, { id: 'meme-notice', kind: 'immediate', text, createdAt: Date.now() })
    assert.equal(prompts.length, 2)
    assert.equal(prompts[1].content.length, 1, 'a non-addressed notice is not a normal QQ wake')
  })
})

test('qq_meme manual search forwards only the current chat and rejects digests and other-chat attachments', async () => {
  await withRuntime({}, async ({ runtime }) => {
    const calls = []
    installGalleryStub(runtime, async input => {
      calls.push(input)
      return { hits: [] }
    })
    runtime.currentInboundText = envelope('按图搜一下', { chatKey: 'group:20002', senderId: '30003', senderName: '群友' })
    const result = await runtime.memeSearch({ query: '戴墨镜的猫', limit: 3, minSimilarity: 0.3 })
    assert.equal(result.ok, true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].chatKey, 'group:20002')
    assert.equal(calls[0].query, '戴墨镜的猫')
    assert.equal(calls[0].topK, 3)
    assert.equal(calls[0].minSimilarity, 0.3)

    runtime.currentInboundText = [
      envelope('a', { chatKey: 'group:20002', senderId: '30003' }),
      envelope('b', { chatKey: 'group:30003', senderId: '30003' }),
    ].join('\n')
    await assert.rejects(runtime.memeSearch({ query: '戴墨镜的猫' }), /exactly one chat/)

    await runtime.domain.table('media').put('att-other-chat', {
      id: 'att-other-chat',
      kind: 'image',
      chatKey: `private:${OWNER_QQ}`,
      messageId: 'other',
      status: 'downloaded',
      path: 'E:/temp/other.png',
    })
    runtime.currentInboundText = envelope('按图搜一下', { chatKey: 'group:20002', senderId: '30003' })
    await assert.rejects(runtime.memeSearch({ attachmentId: 'att-other-chat' }), /belongs to another chat/)
  })
})

test('qq_meme is registered with search/status actions and config exposes the gallery defaults', async () => {
  const tools = buildTools({ config: {}, sessionId: 'meme-tool-test' })
  const tool = tools.find(candidate => candidate.name === 'qq_meme')
  assert.ok(tool)
  assert.deepEqual(tool.parameters.properties.action.enum, ['search', 'status'])
  assert.match(tool.description, /当前聊天的旧梗图库/)
  assert.match(tool.description, /绝不跨聊天/)
  const config = resolveConfig({})
  assert.equal(config.memeGalleryEnabled, true)
  assert.equal(config.memeGalleryDir, 'E:/models/qq-meme-gallery')
  assert.equal(config.memeGalleryCaptureAmbient, true)
  assert.equal(config.autoMemeRecallEnabled, true)
  assert.equal(config.autoMemeRecallTopK, 2)
  assert.equal(config.autoMemeRecallTimeoutMs, 15_000)
  assert.equal(config.autoMemeRecallImageMinScore, 0.78)
  assert.equal(config.autoMemeRecallTextMinScore, 0.50)
})

test('an un-addressed allowed group image is queued for the independent gallery after download', async () => {
  await withRuntime({}, async ({ runtime }) => {
    const ingests = []
    installGalleryStub(runtime, async () => ({ hits: [] }), async input => {
      ingests.push(input)
      return { added: input.images.length, skipped: 0 }
    })
    await runtime.domain.table('meta').put(META_KEY, { ...DEFAULT_META, seen: [] })
    await runtime.domain.table('buffer').put(BUFFER_KEY, { items: [] })
    runtime.started = true
    runtime.stopping = false
    runtime.client = {
      selfId: '10000',
      selfName: '铃',
      ready: true,
      stop: async () => {},
      call: async () => { throw new Error('OneBot call should not be needed for a direct data URL') },
    }
    runtime.schedulePump = () => {}
    await runtime.handleOneBotEvent({
      post_type: 'message',
      message_type: 'group',
      group_id: 100,
      group_name: '测试群',
      user_id: 20001,
      message_id: 'image-1',
      time: Math.floor(Date.now() / 1000),
      sender: { user_id: 20001, nickname: '小明' },
      message: [
        { type: 'text', data: { text: '看这个' } },
        { type: 'image', data: { summary: '动画表情', url: PNG_DATA_URL } },
      ],
    })
    await runtime.memeGalleryIngestChain
    assert.equal(ingests.length, 1)
    const captured = ingests[0]
    assert.equal(captured.chatKey, 'group:100')
    assert.equal(captured.senderId, '20001')
    assert.equal(captured.messageId, 'image-1')
    assert.match(captured.text, /看这个/)
    assert.equal(captured.images.length, 1)
    assert.equal((await stat(captured.images[0].path)).isFile(), true)
    assert.deepEqual(await readFile(captured.images[0].path), Buffer.from(PNG_BASE64, 'base64'))
    assert.equal(captured.contextBefore.length, 0)
  })
})
