import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { StickerEmbeddingWorker } from '../src/sticker-semantic.js'

// Explicit opt-in to the real spawn/kill path: this test uses the Node
// executable as a stand-in "python" (no GPU model), so it is safe under the
// test-mode worker guard.
process.env.QQ_TEST_ALLOW_GPU = '1'

// Uses the Node executable as a stand-in "python" running a script that stays
// alive, so the test exercises the real spawn/kill/wait path without loading any
// GPU model.
test('worker.stop kills the worker process and waits for it to exit before returning', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-worker-stop-'))
  try {
    const sleepScript = path.join(dir, 'sleep.cjs')
    await fs.writeFile(sleepScript, 'setInterval(() => {}, 1000)\n', 'utf8')
    const worker = new StickerEmbeddingWorker({
      pythonPath: process.execPath,
      workerScript: sleepScript,
      modelDir: dir,
      device: 'cpu',
      log: () => {},
    })
    // Spawn the child through a request the sleep script will never answer.
    const pending = worker.request({ op: 'ping' }, { timeoutMs: 400 }).catch(() => {})
    let child
    for (let i = 0; i < 100 && child === undefined; i += 1) {
      child = worker.child
      if (child === undefined) await new Promise(resolve => setTimeout(resolve, 30))
    }
    assert.ok(child, 'the worker child process spawned')
    await worker.stop()
    assert.equal(worker.child, undefined)
    assert.ok(child.exitCode !== null || child.signalCode !== null,
      'stop() returned only after the worker process actually exited')
    await worker.stop() // idempotent once the child is gone
    await pending
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
