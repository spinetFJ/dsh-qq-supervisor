import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { QQSupervisorRuntime } from '../src/runtime.js'
import { buildStickerTool } from '../src/tools/sticker.js'
import { listStickers } from '../src/stickers.js'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-sticker-dedupe-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

test('qq_sticker save deduplicates both path and attachment sources by content hash', async () => {
  await withTempDir(async dir => {
    await fs.mkdir(path.join(dir, 'src'), { recursive: true })
    const sameFile = path.join(dir, 'src', 'a.png')
    const sameOtherPath = path.join(dir, 'src', 'b.png')
    const differentFile = path.join(dir, 'src', 'different.png')
    await fs.writeFile(sameFile, PNG)
    await fs.writeFile(sameOtherPath, PNG)
    await fs.writeFile(differentFile, Buffer.concat([PNG, Buffer.from([0])]))

    const runtime = new QQSupervisorRuntime(
      { logger: { info() {}, warn() {}, error() {} } },
      { cwd: dir, stickerMaxBytes: 1024 * 1024, stickerMaxCount: 10 },
    )
    runtime.sessionId = 'supervisor-self'
    const tool = buildStickerTool(runtime)
    const exec = { agent: { id: 'supervisor-self' }, signal: new AbortController().signal }

    const first = await runtime.stickerSave({ path: 'src/a.png', name: '满足' })
    assert.equal(first.created, true)
    assert.equal(first.file, '满足.png')

    await assert.rejects(
      runtime.stickerSave({ path: 'src/b.png', name: '主人一笑' }),
      error => {
        assert.equal(error.code, 'STICKER_DUPLICATE')
        assert.equal(error.existing.name, '满足')
        assert.equal(error.existing.file, '满足.png')
        assert.equal(error.existing.path, first.path)
        assert.match(error.message, /满足/)
        assert.match(error.message, /满足\.png/)
        return true
      },
    )
    assert.equal((await listStickers(runtime.stickerRoot())).total, 1)

    let downloaded = sameOtherPath
    runtime.downloadAttachments = async ids => ({
      results: [{ id: ids[0], ok: true, path: downloaded, name: 'attachment.png' }],
    })
    await assert.rejects(
      runtime.stickerSave({ attachmentId: 'att-same', name: '附件同图' }),
      error => error.code === 'STICKER_DUPLICATE'
        && error.existing.name === '满足'
        && error.existing.path === first.path,
    )
    assert.equal((await listStickers(runtime.stickerRoot())).total, 1)

    await assert.rejects(
      tool.execute({ action: 'save', path: 'src/b.png', name: '主人一笑' }, exec),
      error => error.code === 'STICKER_DUPLICATE'
        && /sticker already exists/.test(error.message)
        && /满足/.test(error.message)
        && /满足\.png/.test(error.message),
    )

    downloaded = differentFile
    const different = await runtime.stickerSave({ attachmentId: 'att-different', name: '不同图' })
    assert.equal(different.created, true)
    assert.equal(different.file, '不同图.png')
    assert.equal((await listStickers(runtime.stickerRoot())).total, 2)
  })
})
