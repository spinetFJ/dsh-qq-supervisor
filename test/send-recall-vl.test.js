import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'

import {
  QwenTextEmbedder,
  SEND_RECALL_DOCUMENT_PROMPT,
  SEND_RECALL_QUERY_PROMPT,
  sendRecallVlIndexPaths,
} from '../src/send-recall-vl.js'

test('send recall text embeddings reuse the shared worker with distinct document and query prompts', async () => {
  const calls = []
  const worker = {
    async embedTexts(texts, options) {
      calls.push({ texts, options })
      return texts.map((_, index) => [index + 1, 0])
    },
  }
  const embedder = new QwenTextEmbedder({ worker, modelDir: 'E:/models/qq-sticker-qwen3vl' })
  assert.equal(embedder.meta.id, 'Qwen3-VL-Embedding-2B/send-recall-v1')
  assert.equal(embedder.meta.dir, path.resolve('E:/models/qq-sticker-qwen3vl'))
  assert.deepEqual(await embedder.embed(['记忆块一', '记忆块二'], { query: false }), [[1, 0], [2, 0]])
  assert.deepEqual(calls[0], {
    texts: ['记忆块一', '记忆块二'],
    options: { prompt: SEND_RECALL_DOCUMENT_PROMPT },
  })
  await embedder.embed(['主人怎么说'], { query: true })
  assert.deepEqual(calls[1], {
    texts: ['主人怎么说'],
    options: { prompt: SEND_RECALL_QUERY_PROMPT },
  })
  assert.notEqual(SEND_RECALL_DOCUMENT_PROMPT, SEND_RECALL_QUERY_PROMPT)
})

test('send recall VL indexes use two new files and never reuse the manual BGE or sticker index paths', () => {
  const stickerIndex = path.join('E:', 'models', 'qq-sticker-vl', 'sticker-index.json')
  const paths = sendRecallVlIndexPaths(stickerIndex)
  assert.equal(path.basename(paths.memoryIndexFile), 'send-recall-memory-vl-index.json')
  assert.equal(path.basename(paths.slangIndexFile), 'send-recall-slang-vl-index.json')
  assert.equal(path.dirname(paths.memoryIndexFile), path.dirname(stickerIndex))
  const forbidden = new Set([
    path.basename(stickerIndex),
    'memory-semantic-index.json',
    'slang-semantic-index.json',
  ])
  assert.equal(forbidden.has(path.basename(paths.memoryIndexFile)), false)
  assert.equal(forbidden.has(path.basename(paths.slangIndexFile)), false)
  assert.notEqual(paths.memoryIndexFile, paths.slangIndexFile)
})
