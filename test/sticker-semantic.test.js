import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { saveSticker, removeSticker } from '../src/stickers.js'
import {
  StickerSemanticIndex,
  normalizeStickerVector,
  stickerCosineSimilarity,
  stickerNameMatchBonus,
} from '../src/sticker-semantic.js'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-sticker-semantic-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

function fakeEmbedder(vectorsByFile, textVectors = {}) {
  const calls = { images: [], texts: [], warmups: 0, stopped: false }
  return {
    calls,
    async warmup() {
      calls.warmups += 1
      return { device: 'test-device', dimension: 2 }
    },
    async embedImages(items) {
      calls.images.push(items.map(item => item.id))
      return items.map(item => {
        const vectors = vectorsByFile[item.id]
        if (vectors === undefined) throw new Error(`no fake image vector for ${item.id}`)
        return { id: item.id, frames: vectors.map((_, index) => index), vectors }
      })
    },
    async embedTexts(texts) {
      calls.texts.push(texts)
      return texts.map(text => {
        const vector = textVectors[text]
        if (vector === undefined) throw new Error(`no fake text vector for ${text}`)
        return vector
      })
    },
    async stop() {
      calls.stopped = true
    },
  }
}

test('sticker vector math normalizes and rejects invalid vectors', () => {
  assert.deepEqual(normalizeStickerVector([3, 4]), [0.6, 0.8])
  assert.equal(stickerCosineSimilarity([1, 0], [1, 0]), 1)
  assert.equal(stickerCosineSimilarity([1, 0], [0, 1]), 0)
  assert.equal(stickerCosineSimilarity([1], [1, 0]), 0)
  assert.equal(stickerNameMatchBonus(' 比心 ', '比心'), 0.12)
  assert.equal(stickerNameMatchBonus('生气近一点', '生气'), 0.06)
  assert.equal(stickerNameMatchBonus('比耶', '比心'), 0)
  assert.throws(() => normalizeStickerVector([]), /empty or not finite/)
  assert.throws(() => normalizeStickerVector([0, 0]), /zero length/)
  assert.throws(() => normalizeStickerVector([1, Number.NaN]), /empty or not finite/)
})

test('sticker semantic index builds, reuses, updates and awards max-frame score', async () => {
  await withTempDir(async dir => {
    const stickers = path.join(dir, 'stickers')
    await saveSticker(stickers, { bytes: PNG, name: '比心', maxBytes: 1024 * 1024, maxCount: 10 })
    await saveSticker(stickers, { bytes: Buffer.concat([PNG, Buffer.from([0])]), name: '生气', maxBytes: 1024 * 1024, maxCount: 10 })

    const vectors = {
      '比心.png': [[1, 0, 0]],
      '生气.png': [[0, 1, 0], [0, 0.5, 0.5]],
      '新图.png': [[0, 0, 1]],
    }
    const embedder = fakeEmbedder(vectors, {
      比心: [1, 0, 0],
      生气: [0, 1, 0],
      新图: [0, 0, 1],
      生气近一点: [0.1, 0.9, 0.1],
    })
    const indexFile = path.join(dir, 'vectors', 'sticker-index.json')
    const index = new StickerSemanticIndex({
      directory: stickers,
      indexFile,
      embedder,
      modelDir: path.join(dir, 'model'),
      modelId: 'test-model',
      maxFrames: 3,
    })

    const first = await index.search({ query: '比心', limit: 5 })
    assert.equal(first.indexed, 2)
    assert.equal(first.hits.length, 2)
    assert.equal(first.hits[0].name, '比心')
    assert.equal(first.hits[0].score, 1)
    assert.equal(first.hits[0].similarity, 1)
    assert.equal(first.hits[0].nameMatch, 'exact')
    assert.equal(first.hits[0].frames, 1)
    assert.deepEqual(embedder.calls.images.flat(), ['生气.png', '比心.png'])

    const saved = JSON.parse(await fs.readFile(indexFile, 'utf8'))
    assert.equal(saved.format, 'qq-sticker-vectors')
    assert.equal(saved.version, 1)
    assert.equal(saved.modelId, 'test-model')
    assert.equal(saved.entries.length, 2)
    assert.equal(saved.entries.find(entry => entry.file === '生气.png').vectors.length, 2)
    const stored = saved.entries.find(entry => entry.file === '比心.png').vectors[0]
    assert.ok(Math.abs(stored.reduce((sum, value) => sum + value * value, 0) - 1) < 1e-5)

    const second = await index.search({ query: '生气', limit: 5 })
    assert.equal(second.hits[0].name, '生气')
    assert.equal(second.hits[0].score, 1)
    assert.equal(second.hits[0].frames, 2)
    assert.equal(embedder.calls.images.length, 2, 'a second search reuses the hash-matched vectors')

    const filtered = await index.search({ query: '生气近一点', limit: 1, minScore: 0.98 })
    assert.equal(filtered.matched, 1)
    assert.equal(filtered.hits[0].name, '生气')

    await saveSticker(stickers, { bytes: Buffer.concat([PNG, Buffer.from([0, 0])]), name: '新图', maxBytes: 1024 * 1024, maxCount: 10 })
    const third = await index.search({ query: '新图', limit: 5 })
    assert.equal(third.indexed, 3)
    assert.equal(third.hits[0].name, '新图')
    assert.equal(third.hits[0].score, 1)
    assert.deepEqual(embedder.calls.images.at(-1), ['新图.png'])

    await removeSticker(stickers, '比心')
    const fourth = await index.search({ query: '比心', limit: 5 })
    assert.equal(fourth.indexed, 2)
    assert.ok(fourth.hits.every(hit => hit.name !== '比心'))
    assert.equal(embedder.calls.images.length, 3, 'removal prunes the index without re-embedding survivors')

    const onDisk = JSON.parse(await fs.readFile(indexFile, 'utf8'))
    assert.deepEqual(onDisk.entries.map(entry => entry.file), ['新图.png', '生气.png'])
    await index.stop()
    assert.equal(embedder.calls.stopped, true)
  })
})

test('sticker semantic index rebuilds incompatible or changed model state', async () => {
  await withTempDir(async dir => {
    const stickers = path.join(dir, 'stickers')
    await saveSticker(stickers, { bytes: PNG, name: '猫', maxBytes: 1024 * 1024, maxCount: 10 })
    const indexFile = path.join(dir, 'sticker-index.json')
    await fs.writeFile(indexFile, JSON.stringify({
      format: 'qq-sticker-vectors',
      version: 1,
      modelId: 'old-model',
      modelDir: path.resolve(dir, 'old-model'),
      maxFrames: 3,
      directory: stickers,
      entries: [{ file: '猫.png', name: '猫', sha256: 'x', vectors: [[1, 0, 0]] }],
    }))

    const embedder = fakeEmbedder({ '猫.png': [[0.2, 0.98]] }, { 猫: [0, 1] })
    const index = new StickerSemanticIndex({
      directory: stickers,
      indexFile,
      embedder,
      modelDir: path.join(dir, 'new-model'),
      modelId: 'new-model',
    })
    try {
      const result = await index.search({ query: '猫', limit: 1 })
      assert.equal(result.hits[0].name, '猫')
      assert.equal(result.hits[0].score, 1)
      assert.equal(result.hits[0].similarity, 0.9798)
      assert.equal(result.hits[0].nameMatch, 'exact')
      assert.deepEqual(embedder.calls.images, [['猫.png']])
      const saved = JSON.parse(await fs.readFile(indexFile, 'utf8'))
      assert.equal(saved.modelId, 'new-model')
      assert.equal(path.resolve(saved.modelDir), path.resolve(dir, 'new-model'))
    } finally {
      await index.stop()
    }
  })
})

test('sticker semantic warmUp loads the index and resident worker; a failed warmup keeps lazy search available', async () => {
  await withTempDir(async dir => {
    const stickers = path.join(dir, 'stickers')
    await saveSticker(stickers, { bytes: PNG, name: '猫', maxBytes: 1024 * 1024, maxCount: 10 })
    const embedder = fakeEmbedder({ '猫.png': [[1, 0]] }, { 猫: [1, 0] })
    const index = new StickerSemanticIndex({
      directory: stickers,
      indexFile: path.join(dir, 'vectors.json'),
      embedder,
      modelId: 'test-model',
    })
    try {
      const info = await index.warmUp()
      assert.deepEqual(info, {
        model: 'test-model',
        indexed: 1,
        vectors: 1,
        device: 'test-device',
        dimension: 2,
      })
      assert.equal(embedder.calls.warmups, 1)
      const result = await index.search({ query: '猫', limit: 1 })
      assert.equal(result.hits[0].name, '猫')
      assert.equal(embedder.calls.warmups, 1, 'a later search reuses the resident warm worker')
    } finally {
      await index.stop()
    }

    const broken = fakeEmbedder({ '猫.png': [[1, 0]] }, { 猫: [1, 0] })
    broken.warmup = async () => { throw new Error('simulated warmup load failure') }
    const fallback = new StickerSemanticIndex({
      directory: stickers,
      indexFile: path.join(dir, 'fallback.json'),
      embedder: broken,
      modelId: 'test-model',
    })
    try {
      await assert.rejects(fallback.warmUp(), /simulated warmup load failure/)
      const result = await fallback.search({ query: '猫', limit: 1 })
      assert.equal(result.hits[0].name, '猫', 'lazy search still works after a warmup failure')
    } finally {
      await fallback.stop()
    }
  })
})

test('an empty sticker directory returns no hits without asking for a text vector', async () => {
  await withTempDir(async dir => {
    const embedder = fakeEmbedder({}, {})
    const index = new StickerSemanticIndex({
      directory: path.join(dir, 'empty'),
      indexFile: path.join(dir, 'index.json'),
      embedder,
    })
    const result = await index.search({ query: '比耶' })
    assert.equal(result.indexed, 0)
    assert.equal(result.matched, 0)
    assert.deepEqual(result.hits, [])
    assert.deepEqual(embedder.calls.images, [])
    assert.deepEqual(embedder.calls.texts, [])
    await index.stop()
  })
})
