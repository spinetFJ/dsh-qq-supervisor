import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const GUARD_FILE = fileURLToPath(import.meta.url)
const TEST_DIR = path.dirname(GUARD_FILE)
const PROJECT_ROOT = path.resolve(TEST_DIR, '..')

test('the full test suite never writes the default DSH semantic indexes', { timeout: 660_000 }, async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-supervisor-isolation-'))
  try {
    const stateDir = path.join(home, 'qq-supervisor')
    await fs.mkdir(stateDir, { recursive: true })
    const guardedFiles = ['memory-semantic-index.json', 'slang-semantic-index.json']
    const sentinel = '{"guard":"this default-DSH file must not be touched by tests"}\n'
    const before = new Map()
    for (const name of guardedFiles) {
      const file = path.join(stateDir, name)
      await fs.writeFile(file, sentinel, 'utf8')
      const stat = await fs.stat(file, { bigint: true })
      before.set(name, { mtimeNs: stat.mtimeNs, size: stat.size })
    }

    const testFiles = (await fs.readdir(TEST_DIR))
      .filter(name => name.endsWith('.test.js'))
      .map(name => path.join(TEST_DIR, name))
      .filter(file => path.resolve(file) !== path.resolve(GUARD_FILE))
      .sort()
    assert.ok(testFiles.length > 0, 'the isolation guard must run the other test files')

    const env = { ...process.env, DSH_HOME: home }
    delete env.NODE_TEST_CONTEXT
    const result = spawnSync(
      process.execPath,
      // Serial: the nested re-run must not fan out parallel test workers any
      // more than the outer run does (resource exhaustion crashed the host).
      ['--test', '--test-concurrency=1', '--test-reporter=dot', ...testFiles],
      {
        cwd: PROJECT_ROOT,
        env,
        encoding: 'utf8',
        timeout: 600_000,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      },
    )
    assert.equal(result.error, undefined, `isolated test run could not complete: ${result.error?.message ?? ''}`)
    assert.equal(
      result.status,
      0,
      `isolated test run failed:\n${result.stdout ?? ''}${result.stderr ?? ''}`,
    )

    for (const name of guardedFiles) {
      const file = path.join(stateDir, name)
      const stat = await fs.stat(file, { bigint: true })
      const original = before.get(name)
      assert.equal(stat.mtimeNs, original.mtimeNs, `${name} mtime changed; a test wrote the default DSH state`)
      assert.equal(stat.size, original.size, `${name} size changed; a test wrote the default DSH state`)
      assert.equal(await fs.readFile(file, 'utf8'), sentinel, `${name} content changed; a test wrote the default DSH state`)
    }
    assert.deepEqual(
      (await fs.readdir(stateDir)).sort(),
      [...guardedFiles].sort(),
      'tests created or removed files in the default DSH qq-supervisor state directory',
    )
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})
