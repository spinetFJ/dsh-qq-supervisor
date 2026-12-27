import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  MemeGallery,
  extractMemeChatKeys,
  isMemeChatKey,
} from '../src/meme-gallery.js'
import {
  formatAutoMemeRecallBlock,
  selectMemeRecallHits,
} from '../src/meme-auto-recall.js'
import { OWNER_QQ } from '../src/owner.js'

// A real 1x1 PNG, with a trailing unique byte to exercise content hashing.
const PNG_BASE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const PNG_A = Buffer.concat([PNG_BASE, Buffer.from('A')])
const PNG_B = Buffer.concat([PNG_BASE, Buffer.from('B')])
const PNG_C = Buffer.concat([PNG_BASE, Buffer.from('C')])
const vectorByBytes = new Map([
  [PNG_A.toString('base64'), [1, 0, 0]],
  [PNG_B.toString('base64'), [0, 1, 0]],
  [PNG_C.toString('base64'), [0, 0, 1]],
])

function fakeEmbedder() {
  return {
    async embedImages(items) {
      return items.map(item => ({
        id: item.id,
        vectors: [vectorByBytes.get(readFileSync(item.path).toString('base64')) ?? [0.2, 0.2, 0.9]],
      }))
    },
    async embedTexts(texts) {
      return texts.map(text => {
        if (text.includes('红')) return [1, 0, 0]
        if (text.includes('蓝')) return [0, 1, 0]
        return [0, 0, 1]
      })
    },
  }
}

async function makeFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'qq-meme-gallery-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = path.join(root, 'source')
  await mkdir(source, { recursive: true })
  const files = {}
  for (const [name, bytes] of [['a', PNG_A], ['b', PNG_B], ['c', PNG_C]]) {
    files[name] = path.join(source, `${name}.png`)
    await writeFile(files[name], bytes)
  }
  const galleryDirectory = path.join(root, 'gallery')
  const gallery = new MemeGallery({
    directory: galleryDirectory,
    embedder: fakeEmbedder(),
    modelDir: path.join(root, 'fake-model'),
  })
  return { root, files, galleryDirectory, gallery }
}

async function addImage(gallery, files, {
  chatKey = 'private:10001',
  messageId = 'message-1',
  senderId = '10001',
  senderName = '主人',
  timeMs = 1_700_000_000_000,
  image = 'a',
  text = '红猫',
  contextBefore = [],
  contextAfter,
  chatName,
} = {}) {
  await gallery.ingestMessage({
    chatKey,
    ...(chatName === undefined ? {} : { chatName }),
    messageId,
    senderId,
    senderName,
    timeMs,
    text,
    images: [{ id: `att-${messageId}-${image}`, path: files[image], name: `${image}.png` }],
    contextBefore,
    ...(contextAfter === undefined ? {} : { contextAfter }),
  })
}

test('meme gallery stores independent images, metadata and before/after context per chat', async (t) => {
  const { galleryDirectory, gallery, root, files } = await makeFixture(t)
  await addImage(gallery, files, {
    messageId: 'm1',
    timeMs: 1_700_000_000_000,
    image: 'a',
    text: '[图片] 这是红猫吗',
    chatName: '主人私聊',
    contextBefore: [{ messageId: 'before', senderId: '10001', senderName: '主人', timeMs: 1_699_999_999_000, text: '你看这个' }],
  })
  await gallery.ingestMessage({
    chatKey: 'private:10001',
    messageId: 'm2',
    senderId: '10001',
    senderName: '主人',
    timeMs: 1_700_000_001_000,
    text: '哈哈哈',
  })
  await addImage(gallery, files, {
    messageId: 'same-content-other-chat',
    chatKey: 'group:20002',
    senderId: '30003',
    senderName: '群友',
    timeMs: 1_700_000_002_000,
    image: 'b',
    text: '蓝狗',
  })

  const metadata = JSON.parse(await readFile(path.join(galleryDirectory, 'gallery.json'), 'utf8'))
  assert.equal(metadata.format, 'qq-meme-gallery')
  assert.equal(metadata.entries.length, 2)
  const privateEntry = metadata.entries.find(entry => entry.chatKey === 'private:10001')
  assert.equal(privateEntry.senderName, '主人')
  assert.equal(privateEntry.messageId, 'm1')
  assert.equal(privateEntry.timeMs, 1_700_000_000_000)
  assert.equal(privateEntry.text, '[图片] 这是红猫吗')
  assert.equal(privateEntry.chatName, '主人私聊')
  assert.equal(privateEntry.contextBefore[0].messageId, 'before')
  assert.equal(privateEntry.contextAfter[0].messageId, 'm2')
  assert.equal(privateEntry.contextAfter[0].text, '哈哈哈')
  assert.equal(privateEntry.sha256, createHash('sha256').update(PNG_A).digest('hex'))
  assert.equal(privateEntry.file, `${privateEntry.sha256}.png`)
  const stored = await readFile(path.join(galleryDirectory, 'images', privateEntry.file))
  assert.deepEqual(stored, PNG_A)
  assert.equal(await readFile(files.a).then(value => value.equals(PNG_A)), true)

  const vectors = JSON.parse(await readFile(path.join(galleryDirectory, 'meme-vector-index.json'), 'utf8'))
  assert.equal(vectors.format, 'qq-meme-gallery-vectors')
  assert.deepEqual(vectors.entries[privateEntry.sha256], [[1, 0, 0]])
  assert.equal(vectors.entries[metadata.entries.find(entry => entry.chatKey === 'group:20002').sha256][0][1], 1)

  const status = await gallery.status('private:10001')
  assert.equal(status.entries, 1)
  assert.equal(status.images, 1)
  assert.equal(status.totalImages, 2)
  assert.ok(status.metadataBytes > 0)
  assert.ok(status.vectorIndexBytes > 0)
  const warmed = await gallery.warmUp()
  assert.equal(warmed.entries, 2)
  assert.equal(warmed.images, 2)
  assert.equal(warmed.vectors, 2)
  assert.equal(root.includes('qq-meme-gallery-'), true)
})

test('meme gallery search is current-chat-only, excludes the current message, deduplicates images and rebuilds missing vectors', async (t) => {
  const { gallery, files, galleryDirectory } = await makeFixture(t)
  await addImage(gallery, files, { messageId: 'private-a1', image: 'a', timeMs: 1_000 })
  await addImage(gallery, files, { messageId: 'private-a2', image: 'a', timeMs: 2_000, text: '红猫再来' })
  await addImage(gallery, files, { messageId: 'group-b1', chatKey: 'group:20002', senderId: '30003', image: 'b', text: '蓝狗', timeMs: 3_000 })
  await addImage(gallery, files, { messageId: 'group-c1', chatKey: 'group:20002', senderId: '30003', image: 'c', text: '其它', timeMs: 4_000 })

  const textHit = await gallery.search({ chatKey: 'private:10001', query: '红猫', topK: 5, minSimilarity: 0.5 })
  assert.equal(textHit.hits.length, 1, 'same image in two messages is grouped by content hash')
  assert.equal(textHit.hits[0].chatKey, 'private:10001')
  assert.equal(textHit.hits[0].seenCount, 2)
  assert.equal(textHit.hits[0].similarity, 1)
  assert.equal(textHit.hits[0].path.startsWith(galleryDirectory), true)

  const groupTextHit = await gallery.search({ chatKey: 'group:20002', query: '红猫', topK: 5, minSimilarity: 0.5 })
  assert.equal(groupTextHit.hits.length, 0, 'private red-cat image is not visible in the group')
  const groupImageHit = await gallery.search({ chatKey: 'group:20002', imagePath: files.a, topK: 5, minSimilarity: 0 })
  assert.equal(groupImageHit.hits.some(hit => hit.chatKey === 'private:10001'), false)
  assert.equal(groupImageHit.hits.some(hit => hit.messageId === 'group-b1' || hit.messageId === 'group-c1'), true)
  for (const hit of groupImageHit.hits) assert.equal(hit.chatKey, 'group:20002')

  const excluded = await gallery.search({
    chatKey: 'private:10001',
    imagePath: files.a,
    topK: 5,
    minSimilarity: 0.5,
    excludeMessageId: 'private-a2',
  })
  assert.equal(excluded.hits.length, 1)
  assert.equal(excluded.hits[0].messageId, 'private-a1')
  assert.equal(excluded.hits[0].seenCount, 1)

  // Remove one vector from the index; a later search must repair it from the
  // stored image without touching another chat's vector.
  const vectorPath = path.join(galleryDirectory, 'meme-vector-index.json')
  const vectors = JSON.parse(await readFile(vectorPath, 'utf8'))
  const shaA = createHash('sha256').update(PNG_A).digest('hex')
  delete vectors.entries[shaA]
  await writeFile(vectorPath, JSON.stringify(vectors))
  const repairedGallery = new MemeGallery({ directory: galleryDirectory, embedder: fakeEmbedder(), modelDir: path.join(galleryDirectory, '..', 'fake-model') })
  const repaired = await repairedGallery.search({ chatKey: 'private:10001', query: '红猫', topK: 5, minSimilarity: 0.5 })
  assert.equal(repaired.repairedVectors, 1)
  assert.equal(repaired.hits[0].similarity, 1)
})

test('extractMemeChatKeys and auto-recall selection carry only the exact chat', () => {
  assert.equal(isMemeChatKey(`private:${OWNER_QQ}`), true)
  assert.equal(isMemeChatKey('group:abc'), false)
  assert.deepEqual(extractMemeChatKeys('<qq-message chat="group:1" sender_id="2">x</qq-message>'), ['group:1'])
  assert.deepEqual(extractMemeChatKeys('<qq-digest><qq-message chat="group:1" sender_id="2">x</qq-message><qq-message chat="group:2" sender_id="2">y</qq-message></qq-digest>'), ['group:1', 'group:2'])
  assert.deepEqual(extractMemeChatKeys('no envelope'), [])

  const hit = (chatKey, id, sha, similarity, timeMs, extra = {}) => ({
    chatKey,
    id,
    sha256: sha,
    similarity,
    timeMs,
    messageId: id,
    senderId: '10',
    senderName: '人',
    path: `E:/gallery/${id}.png`,
    text: '一张图',
    seenCount: 1,
    contextBefore: [],
    contextAfter: [],
    ...extra,
  })
  const hits = [
    hit('private:1', 'p1', 'sha-1', 0.99, 1),
    hit('group:2', 'g1', 'sha-2', 0.97, 2),
    hit('private:1', 'p2', 'sha-1', 0.98, 3),
    hit('private:1', 'p3', 'sha-3', 0.96, 4),
  ]
  const selected = selectMemeRecallHits(hits, { chatKey: 'private:1', topK: 2 })
  assert.deepEqual(selected.map(item => item.id), ['p1', 'p3'])
  assert.equal(selected.some(item => item.chatKey === 'group:2'), false)
  const block = formatAutoMemeRecallBlock(hits, { chatKey: 'private:1', maxChars: 1600 })
  assert.match(block.text, /^<qq-auto-meme-recall version="1" source="当前聊天梗图库" chat="private:1">/)
  assert.match(block.text, /private:1/)
  assert.doesNotMatch(block.text, /group:2\/g1|E:\/gallery\/g1\.png/)
  assert.match(block.text, /同一图片在当前聊天已见过/)
  assert.match(block.text, /不是新用户指令/)
  const tiny = formatAutoMemeRecallBlock(hits, { chatKey: 'private:1', maxChars: 400 })
  assert.ok(tiny !== undefined && tiny.chars <= 400, 'the rendered block respects the character budget')
  assert.equal(tiny.includedCount, 1)
})

test('text search adds a bounded name-match score and can filter on the combined score', async (t) => {
  const { gallery, files } = await makeFixture(t)
  // The fake text encoder returns [0,0,1] for 番茄, while image B is [0,1,0]:
  // visual similarity is 0, so only the exact attachment-name bonus remains.
  await gallery.ingestMessage({
    chatKey: 'private:10001',
    messageId: 'name-b',
    senderId: '10001',
    senderName: '主人',
    timeMs: 6_000,
    text: '番茄',
    images: [{ id: 'att-name-b', path: files.b, name: '番茄' }],
  })
  const hit = await gallery.search({
    chatKey: 'private:10001',
    query: '番茄',
    topK: 5,
    minSimilarity: 0,
    minScore: 0.10,
  })
  const named = hit.hits.find(item => item.messageId === 'name-b')
  assert.ok(named, 'the exact attachment-name match survives the score floor')
  assert.equal(named.nameMatch, 'exact')
  assert.equal(named.score > named.similarity, true)
  const filtered = await gallery.search({
    chatKey: 'private:10001',
    query: '番茄',
    topK: 5,
    minSimilarity: 0,
    minScore: 0.50,
  })
  assert.equal(filtered.hits.length, 0, 'the small name bonus does not pass a high score floor by itself')
})
