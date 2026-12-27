import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { moveDirectoryContents, moveFileSafely } from '../src/fs-migrate.js'
import {
  listStickers,
  removeSticker,
  resolveSticker,
  sanitizeStickerName,
  saveSticker,
} from '../src/stickers.js'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-stickers-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

test('sticker names are reduced to a safe single filename stem', () => {
  assert.equal(sanitizeStickerName('  猫/狗/..\\\\笑死.png '), '笑死')
  assert.equal(sanitizeStickerName('a:b*c?"<>|.GIF'), 'abc')
  assert.equal(sanitizeStickerName('CON'), '_CON')
  assert.equal(sanitizeStickerName(' . . '), 'sticker')
  assert.equal(sanitizeStickerName('../../..'), 'sticker')
  assert.ok(Array.from(sanitizeStickerName('长'.repeat(200))).length <= 48)
})

test('stickers are saved, content-hash deduplicated, listed, resolved and removed by name', async () => {
  await withTempDir(async dir => {
    const first = await saveSticker(dir, { bytes: PNG, name: '笑死', maxBytes: 1024 * 1024, maxCount: 10 })
    assert.equal(first.file, '笑死.png')
    assert.equal(first.name, '笑死')
    assert.equal(first.mime, 'image/png')
    assert.equal(first.created, true)
    assert.deepEqual(await fs.readFile(first.path), PNG)

    await assert.rejects(
      saveSticker(dir, { bytes: PNG, name: '另一名字', maxBytes: 1024 * 1024, maxCount: 10 }),
      error => {
        assert.equal(error.name, 'StickerDuplicateError')
        assert.equal(error.code, 'STICKER_DUPLICATE')
        assert.equal(error.existing.name, '笑死')
        assert.equal(error.existing.file, '笑死.png')
        assert.equal(error.existing.path, first.path)
        assert.equal(error.sha256.length, 64)
        assert.match(error.message, /另一名字|sticker already exists/)
        assert.match(error.message, /笑死/)
        assert.match(error.message, /笑死\.png/)
        return true
      },
    )
    await assert.rejects(
      saveSticker(dir, { bytes: PNG, name: '笑死', maxBytes: 1024 * 1024, maxCount: 10 }),
      error => error.code === 'STICKER_DUPLICATE' && error.existing.name === '笑死',
    )
    assert.equal((await listStickers(dir)).total, 1, 'a duplicate under another or the same name writes nothing')

    const otherBytes = Buffer.concat([PNG, Buffer.from([0])])
    const different = await saveSticker(dir, { bytes: otherBytes, name: '笑死', maxBytes: 1024 * 1024, maxCount: 10 })
    assert.equal(different.created, true)
    assert.equal(different.file, '笑死-2.png')
    assert.notEqual(different.sha256, first.sha256)
    await assert.rejects(
      saveSticker(dir, { bytes: otherBytes, name: '另一个不同图的名字', maxBytes: 1024 * 1024, maxCount: 10 }),
      error => error.code === 'STICKER_DUPLICATE'
        && error.existing.name === '笑死-2'
        && error.existing.file === '笑死-2.png'
        && error.existing.path === different.path,
    )

    const all = await listStickers(dir)
    assert.equal(all.total, 2)
    assert.deepEqual(new Set(all.stickers.map(row => row.file)), new Set(['笑死.png', '笑死-2.png']))
    const filtered = await listStickers(dir, { query: '笑死-2' })
    assert.equal(filtered.total, 2)
    assert.deepEqual(filtered.stickers.map(row => row.file), ['笑死-2.png'])

    assert.equal((await resolveSticker(dir, '笑死')).file, '笑死.png')
    assert.equal((await resolveSticker(dir, '笑死.png')).file, '笑死.png')
    assert.equal((await resolveSticker(dir, '笑死-2')).file, '笑死-2.png')
    await assert.rejects(resolveSticker(dir, '../笑死.png'), /not a path/)
    await assert.rejects(resolveSticker(dir, '不存在'), /sticker not found/)
    await assert.rejects(saveSticker(dir, { bytes: Buffer.from('text'), name: 'x', maxBytes: 1024, maxCount: 10 }), /must be a PNG/)
    await assert.rejects(saveSticker(dir, { bytes: PNG, name: 'big', maxBytes: 4, maxCount: 10 }), /over the 4-byte/)

    const removed = await removeSticker(dir, '笑死-2')
    assert.equal(removed.file, '笑死-2.png')
    assert.equal((await listStickers(dir)).total, 1)
  })
})

test('the sticker cache refuses identical content before the count limit and still enforces the limit for new content', async () => {
  await withTempDir(async dir => {
    await saveSticker(dir, { bytes: PNG, name: '一', maxBytes: 1024 * 1024, maxCount: 1 })
    await assert.rejects(
      saveSticker(dir, { bytes: PNG, name: '一', maxBytes: 1024 * 1024, maxCount: 1 }),
      error => error.code === 'STICKER_DUPLICATE',
    )
    await assert.rejects(
      saveSticker(dir, { bytes: Buffer.concat([PNG, Buffer.from([1])]), name: '二', maxBytes: 1024 * 1024, maxCount: 1 }),
      /limit 1/,
    )
  })
})

test('directory migration deduplicates equal files and keeps conflicting files', async () => {
  await withTempDir(async dir => {
    const source = path.join(dir, 'old')
    const target = path.join(dir, 'new')
    await fs.mkdir(path.join(source, 'nested'), { recursive: true })
    await fs.mkdir(target, { recursive: true })
    await fs.writeFile(path.join(source, 'same.txt'), 'same')
    await fs.writeFile(path.join(target, 'same.txt'), 'same')
    await fs.writeFile(path.join(source, 'diff.txt'), 'from old')
    await fs.writeFile(path.join(target, 'diff.txt'), 'in new')
    await fs.writeFile(path.join(source, 'nested', 'one.txt'), 'nested')
    await fs.writeFile(path.join(target, 'keep.txt'), 'keep')

    const stats = await moveDirectoryContents(source, target)
    assert.equal(stats.movedFiles, 2)
    assert.equal(stats.deduplicated, 1)
    assert.equal(stats.renamed, 1)
    assert.deepEqual(stats.errors, [])
    assert.equal(await fs.readFile(path.join(target, 'same.txt'), 'utf8'), 'same')
    assert.equal(await fs.readFile(path.join(target, 'diff.txt'), 'utf8'), 'in new')
    assert.equal(await fs.readFile(path.join(target, 'diff.qq-moved-1.txt'), 'utf8'), 'from old')
    assert.equal(await fs.readFile(path.join(target, 'nested', 'one.txt'), 'utf8'), 'nested')
    assert.equal(await fs.readFile(path.join(target, 'keep.txt'), 'utf8'), 'keep')
    await assert.rejects(fs.stat(path.join(source, 'diff.txt')))
    await assert.rejects(fs.stat(path.join(source, 'nested')))
  })
})

test('moving a state file backs up a different destination and is idempotent', async () => {
  await withTempDir(async dir => {
    const source = path.join(dir, 'old', 'MEMORY.md')
    const target = path.join(dir, 'new', 'MEMORY.md')
    await fs.mkdir(path.dirname(source), { recursive: true })
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(source, 'old supervisor memory')
    await fs.writeFile(target, 'project memory')
    const moved = await moveFileSafely(source, target)
    assert.equal(moved.moved, true)
    assert.match(moved.backedUp, /MEMORY\.qq-backup-.*\.md$/)
    assert.equal(await fs.readFile(target, 'utf8'), 'old supervisor memory')
    assert.equal(await fs.readFile(moved.backedUp, 'utf8'), 'project memory')
    await assert.rejects(fs.stat(source))
    const same = await moveFileSafely(target, target)
    assert.equal(same.skipped, true)
  })
})
