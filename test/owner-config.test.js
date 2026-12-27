import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { OWNER_ENV, normalizeOwnerQq, resolveOwnerQq } from '../src/owner.js'

test('owner QQ configuration accepts valid env/file values and rejects missing or malformed values', async () => {
  assert.equal(normalizeOwnerQq(' 123456789 \n'), '123456789')
  assert.throws(() => normalizeOwnerQq('0123456'), /invalid owner QQ/)
  assert.throws(() => normalizeOwnerQq('abc'), /invalid owner QQ/)
  assert.throws(() => normalizeOwnerQq(''), /invalid owner QQ/)

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-owner-'))
  try {
    const file = path.join(dir, 'owner-qq.txt')
    await fs.writeFile(file, '123456789\n', 'utf8')
    assert.equal(resolveOwnerQq({ env: {}, file }), '123456789')
    assert.equal(resolveOwnerQq({ env: { [OWNER_ENV]: ' 987654321 ' }, file }), '987654321')
    assert.throws(() => resolveOwnerQq({ env: { [OWNER_ENV]: 'bad' }, file }), /invalid owner QQ/)
    await fs.writeFile(file, 'not-a-qq\n', 'utf8')
    assert.throws(() => resolveOwnerQq({ env: {}, file }), /invalid owner QQ/)
    await assert.rejects(
      async () => resolveOwnerQq({ env: {}, file: path.join(dir, 'missing.txt') }),
      /owner-qq\.txt.*owner numeric QQ/,
    )
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
