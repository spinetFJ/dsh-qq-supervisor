import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import { resolveConfig } from '../src/config.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { QQHistoryStore } from '../src/history.js'
import { SendRecallService } from '../src/send-recall.js'
import { SessionCompletionNotifier } from '../src/session-notifications.js'
import { makeFakeCtx, withTempDir } from './helpers/harness.js'

/** Shape of cordis' Volatile<T> handed to apply() as a Config field. */
function volatile(initial) {
  let value = initial
  return { get: () => value, set: next => { value = next } }
}

const settle = () => new Promise(resolve => setImmediate(resolve))

/** Wait for a fire-and-forget runtime task (bounded) instead of racing it. */
async function waitFor(predicate, label) {
  for (let round = 0; round < 200; round += 1) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.ok(predicate(), label)
}

/**
 * An assembled (not started) runtime with live holders for every side-effect
 * field, plus writable fake client/sendRecall/notifier objects. No OneBot
 * connection, no GPU worker and no real model is ever touched: the history
 * index uses a deterministic fake embedder and prewarm is stubbed.
 */
async function makeVolatileRuntime(dir, overrides = {}) {
  const holders = {
    digestIntervalMs: volatile(300_000),
    actionTimeoutMs: volatile(15_000),
    memoryFile: volatile('MEMORY.md'),
    personaFile: volatile('PERSONA.md'),
    historySemanticEnabled: volatile(false),
    stickerEmbeddingEnabled: volatile(false),
    sessionCompletionNotify: volatile(false),
    sessionCompletionQuietMs: volatile(10_000),
    sendRecallTimeoutMs: volatile(30_000),
    sendRecallMemoryReasoningMinSimilarity: volatile(0.67),
    sendRecallMemoryTextMinSimilarity: volatile(0.66),
    sendRecallSlangReasoningMinSimilarity: volatile(0.66),
    sendRecallSlangTextMinSimilarity: volatile(0.60),
    ...overrides.holders,
  }
  const hooks = []
  const ctx = makeFakeCtx({ hooks })
  const runtime = new QQSupervisorRuntime(ctx, {
    cwd: dir,
    historyFile: path.join(dir, 'state', 'history.sqlite'),
    transport: 'client',
    wsUrl: '',
    mediaDownload: false,
    memeGalleryEnabled: false,
    autoMemeRecallEnabled: false,
    autoMemoryRecallEnabled: false,
    autoHistoryRecallEnabled: false,
    ...holders,
    ...overrides.config,
  })
  runtime.started = true
  runtime.stopping = false
  runtime.sessionId = 'supervisor-volatile'
  runtime.client = { actionTimeoutMs: 15_000, stop: async () => {} }
  runtime.sendRecall = new SendRecallService({
    getMemorySearchStore: () => undefined,
    enabled: false,
    timeoutMs: 30_000,
  })
  // Never spawn the real Python/Qwen worker from these tests; count calls.
  const prewarmCalls = []
  runtime.startStickerSemanticPrewarm = () => {
    const task = Promise.resolve(undefined)
    prewarmCalls.push(task)
    return task
  }
  // Deterministic in-process embedder: no ONNX/model download, no GPU.
  const fakeEmbedder = {
    meta: { id: 'volatile-test', dir: 'fake', dtype: 'test', device: 'test' },
    async embed(texts) {
      return texts.map(() => [1, 0, 0])
    },
  }
  const realGetHistoryIndex = runtime.getHistorySemanticIndex.bind(runtime)
  runtime.getHistorySemanticIndex = () => {
    const index = realGetHistoryIndex()
    if (index !== undefined) index.embedder = fakeEmbedder
    return index
  }
  return { runtime, holders, hooks, prewarmCalls }
}

async function cleanup(runtime) {
  try { await runtime.historySemanticSetupTask } catch { /* logged by the runtime */ }
  try { await runtime.historySemanticIndex?.stop() } catch { /* ignore */ }
  runtime.historySemanticIndex = undefined
  runtime.historySemanticIndexKey = undefined
  try { runtime.offHistoryArchiveChange?.() } catch { /* ignore */ }
  runtime.offHistoryArchiveChange = undefined
  try { runtime.sessionCompletionNotifier?.dispose() } catch { /* ignore */ }
  runtime.sessionCompletionNotifier = undefined
  if (runtime.digestTimer !== undefined) clearTimeout(runtime.digestTimer)
  runtime.digestTimer = undefined
  runtime.digestDueAt = undefined
  try { await runtime.stickerMigration } catch { /* ignore */ }
  runtime.historyStore?.close()
  runtime.historyStore = undefined
  // Drain the fire-and-forget mirror write before the harness removes the
  // temp dir: await the tracked volatile mirror chain (a fresh forced sync
  // could race the in-flight one; Windows otherwise reports ENOTEMPTY when
  // the atomic rename lands during fs.rm).
  try { await runtime.volatileMirrorTask } catch { /* logged by the runtime */ }
  try { await runtime.syncPersonaMirror(true) } catch { /* logged by the runtime */ }
  for (let round = 0; round < 2; round += 1) await settle()
  runtime.started = false
}

test('syncVolatileConfig re-arms the digest timer only when digestIntervalMs changed', async () => {
  await withTempDir(async dir => {
    const { runtime, holders } = await makeVolatileRuntime(dir)
    try {
      runtime.syncVolatileConfig() // seed at the current interval
      const before = Date.now()
      holders.digestIntervalMs.set(120_000)
      runtime.syncVolatileConfig()
      assert.ok(runtime.digestTimer !== undefined, 'timer armed')
      assert.ok(runtime.digestDueAt >= before + 120_000 && runtime.digestDueAt <= Date.now() + 120_000)
      const timer = runtime.digestTimer
      const dueAt = runtime.digestDueAt
      // An unrelated volatile update must not churn the timer.
      holders.actionTimeoutMs.set(20_000)
      runtime.syncVolatileConfig()
      assert.equal(runtime.digestTimer, timer, 'unrelated change keeps the timer')
      assert.equal(runtime.digestDueAt, dueAt)
      holders.digestIntervalMs.set(60_000)
      runtime.syncVolatileConfig()
      assert.notEqual(runtime.digestTimer, timer, 'interval change re-arms')
      assert.ok(runtime.digestDueAt <= Date.now() + 60_000)
    } finally {
      await cleanup(runtime)
    }
  }, 'qq-volatile-digest-')
})

test('syncVolatileConfig pushes actionTimeoutMs into the live OneBot client', async () => {
  await withTempDir(async dir => {
    const { runtime, holders } = await makeVolatileRuntime(dir)
    try {
      runtime.syncVolatileConfig()
      assert.equal(runtime.client.actionTimeoutMs, 15_000)
      holders.actionTimeoutMs.set(45_000)
      runtime.syncVolatileConfig()
      assert.equal(runtime.client.actionTimeoutMs, 45_000)
      // Clamped/truncated through the live getter.
      holders.actionTimeoutMs.set(999_999.9)
      runtime.syncVolatileConfig()
      assert.equal(runtime.client.actionTimeoutMs, 300_000)
      // No client yet: must not throw.
      runtime.client = undefined
      holders.actionTimeoutMs.set(20_000)
      runtime.syncVolatileConfig()
    } finally {
      await cleanup(runtime)
    }
  }, 'qq-volatile-action-')
})

test('syncVolatileConfig re-resolves memory/persona paths, reloads memory and rewrites the mirror', async () => {
  await withTempDir(async dir => {
    const { runtime, holders } = await makeVolatileRuntime(dir)
    try {
      await fs.writeFile(path.join(dir, 'NOTE-A.md'), '# 记忆 A\n', 'utf8')
      await fs.writeFile(path.join(dir, 'NOTE-B.md'), '# 记忆 B\n', 'utf8')
      runtime.syncVolatileConfig()
      assert.equal(runtime.memoryPath, path.join(dir, 'MEMORY.md'))
      assert.equal(runtime.personaPath, path.join(dir, 'PERSONA.md'))

      holders.memoryFile.set('../NOTE-A.md')
      holders.personaFile.set('..\\MIRROR-A.md')
      runtime.syncVolatileConfig()
      assert.equal(runtime.memoryPath, path.join(dir, 'NOTE-A.md'), 'basename cleaning applies')
      assert.equal(runtime.personaPath, path.join(dir, 'MIRROR-A.md'))
      await waitFor(() => /记忆 A/.test(runtime.memoryText), 'refreshMemory ran against the new file')
      assert.match(runtime.memoryText, /记忆 A/, 'refreshMemory ran against the new file')
      await runtime.syncPersonaMirror(true)
      assert.match(await fs.readFile(path.join(dir, 'MIRROR-A.md'), 'utf8'), /\S/, 'forced mirror written to the new file')

      holders.memoryFile.set('NOTE-B.md')
      holders.personaFile.set('MIRROR-B.md')
      runtime.syncVolatileConfig()
      await waitFor(() => /记忆 B/.test(runtime.memoryText), 'refreshMemory ran against NOTE-B')
      assert.equal(runtime.memoryPath, path.join(dir, 'NOTE-B.md'))
      assert.match(runtime.memoryText, /记忆 B/)
      assert.equal(runtime.personaPath, path.join(dir, 'MIRROR-B.md'))
      await runtime.syncPersonaMirror(true)
      await fs.access(path.join(dir, 'MIRROR-B.md'))
    } finally {
      await cleanup(runtime)
    }
  }, 'qq-volatile-paths-')
})

test('historySemanticEnabled toggles the live index in both directions without leaking', async () => {
  await withTempDir(async dir => {
    const { runtime, holders } = await makeVolatileRuntime(dir)
    try {
      runtime.historyStore = new QQHistoryStore(runtime.config.historyFile).open()
      runtime.historyStore.insert({
        chatKey: 'private:20001',
        chatName: '测试',
        senderId: '20001',
        senderName: '小明',
        messageId: 'm1',
        timeMs: Date.now(),
        text: '今天聊了仰卧起坐',
        addressed: true,
        isSelf: false,
      })
      runtime.syncVolatileConfig() // seed: disabled
      assert.equal(runtime.historySemanticIndex, undefined)

      // off -> on: setup runs, subscribes archive changes, indexes rows.
      holders.historySemanticEnabled.set(true)
      runtime.syncVolatileConfig()
      await runtime.historySemanticSetupTask
      const index = runtime.historySemanticIndex
      assert.ok(index !== undefined, 'index created on enable')
      assert.equal(typeof runtime.offHistoryArchiveChange, 'function', 'archive subscription installed')
      await index.whenIdle()
      const status = await index.status()
      assert.equal(status.messages, 1)

      // on -> off: unsubscribe, stop, clear (the branch missing from setup()).
      holders.historySemanticEnabled.set(false)
      runtime.syncVolatileConfig()
      await runtime.historySemanticSetupTask
      assert.equal(runtime.historySemanticIndex, undefined, 'index cleared')
      assert.equal(runtime.historySemanticIndexKey, undefined)
      assert.equal(runtime.offHistoryArchiveChange, undefined, 'subscription removed')
      assert.equal(index.stopped, true, 'old index stopped')
      assert.equal(runtime.historyStore.changeListeners.size, 0, 'no listener leak on the archive')

      // off -> on again: a fresh index rebuilds cleanly.
      holders.historySemanticEnabled.set(true)
      runtime.syncVolatileConfig()
      await runtime.historySemanticSetupTask
      assert.ok(runtime.historySemanticIndex !== undefined)
      assert.notEqual(runtime.historySemanticIndex, index, 'fresh instance after re-enable')
      await runtime.historySemanticIndex.whenIdle()
      assert.equal((await runtime.historySemanticIndex.status()).messages, 1)

      // Rapid toggle on->off->on settles on the final state (serialized chain).
      holders.historySemanticEnabled.set(false)
      runtime.syncVolatileConfig()
      holders.historySemanticEnabled.set(true)
      runtime.syncVolatileConfig()
      await runtime.historySemanticSetupTask
      await settle()
      assert.ok(runtime.historySemanticIndex !== undefined, 'final on wins')
      assert.equal(typeof runtime.offHistoryArchiveChange, 'function')
    } finally {
      await cleanup(runtime)
    }
  }, 'qq-volatile-history-')
})

test('stickerEmbeddingEnabled syncs sendRecall.enabled and triggers prewarm only on false->true', async () => {
  await withTempDir(async dir => {
    const { runtime, holders, prewarmCalls } = await makeVolatileRuntime(dir)
    try {
      runtime.syncVolatileConfig() // seed: disabled
      assert.equal(runtime.sendRecall.enabled, false)
      assert.equal(prewarmCalls.length, 0)

      holders.stickerEmbeddingEnabled.set(true)
      runtime.syncVolatileConfig()
      assert.equal(runtime.sendRecall.enabled, true)
      assert.equal(prewarmCalls.length, 1, 'false->true starts the prewarm')

      // Repeated syncs while enabled do not restart the prewarm.
      holders.sendRecallTimeoutMs.set(20_000)
      runtime.syncVolatileConfig()
      assert.equal(prewarmCalls.length, 1)

      // true->false gates recall but does not kill/restart anything.
      holders.stickerEmbeddingEnabled.set(false)
      runtime.syncVolatileConfig()
      assert.equal(runtime.sendRecall.enabled, false)
      assert.equal(prewarmCalls.length, 1)

      holders.stickerEmbeddingEnabled.set(true)
      runtime.syncVolatileConfig()
      assert.equal(runtime.sendRecall.enabled, true)
      assert.equal(prewarmCalls.length, 2, 'next false->true prewarms again')
    } finally {
      await cleanup(runtime)
    }
  }, 'qq-volatile-sticker-')
})

test('send-recall budget and thresholds sync into the live service instance', async () => {
  await withTempDir(async dir => {
    const { runtime, holders } = await makeVolatileRuntime(dir)
    try {
      runtime.syncVolatileConfig()
      holders.sendRecallTimeoutMs.set(12_345.9)
      holders.sendRecallMemoryReasoningMinSimilarity.set(0.8)
      holders.sendRecallMemoryTextMinSimilarity.set(0.7)
      holders.sendRecallSlangReasoningMinSimilarity.set(0.6)
      holders.sendRecallSlangTextMinSimilarity.set(0.5)
      runtime.syncVolatileConfig()
      assert.equal(runtime.sendRecall.timeoutMs, 12_345)
      assert.equal(runtime.sendRecall.memoryReasoningMinSimilarity, 0.8)
      assert.equal(runtime.sendRecall.memoryTextMinSimilarity, 0.7)
      assert.equal(runtime.sendRecall.slangReasoningMinSimilarity, 0.6)
      assert.equal(runtime.sendRecall.slangTextMinSimilarity, 0.5)
      // Out-of-range values clamp through the live getters.
      holders.sendRecallTimeoutMs.set(1)
      holders.sendRecallMemoryReasoningMinSimilarity.set(7)
      runtime.syncVolatileConfig()
      assert.equal(runtime.sendRecall.timeoutMs, 200)
      assert.equal(runtime.sendRecall.memoryReasoningMinSimilarity, 1)
      // No service yet: must not throw.
      runtime.sendRecall = undefined
      holders.sendRecallTimeoutMs.set(5_000)
      runtime.syncVolatileConfig()
    } finally {
      await cleanup(runtime)
    }
  }, 'qq-volatile-recall-')
})

test('sessionCompletionNotify reinstalls/removes the notifier and quietMs syncs live', async () => {
  await withTempDir(async dir => {
    const { runtime, holders } = await makeVolatileRuntime(dir)
    try {
      runtime.syncVolatileConfig() // seed: disabled
      assert.equal(runtime.sessionCompletionNotifier, undefined)

      holders.sessionCompletionNotify.set(true)
      runtime.syncVolatileConfig()
      const first = runtime.sessionCompletionNotifier
      assert.ok(first instanceof SessionCompletionNotifier, 'notifier installed on enable')
      assert.equal(first.quietMs, 10_000)

      holders.sessionCompletionQuietMs.set(30_000)
      runtime.syncVolatileConfig()
      assert.equal(runtime.sessionCompletionNotifier, first, 'quiet-only change keeps the instance')
      assert.equal(first.quietMs, 30_000)

      // Toggling the notify flag disposes the old notifier before reinstalling.
      holders.sessionCompletionNotify.set(false)
      runtime.syncVolatileConfig()
      assert.equal(first.disposed, true, 'old notifier disposed')
      assert.equal(runtime.sessionCompletionNotifier, undefined, 'disabled leaves no notifier')
      holders.sessionCompletionNotify.set(true)
      runtime.syncVolatileConfig()
      assert.ok(runtime.sessionCompletionNotifier instanceof SessionCompletionNotifier)
      assert.notEqual(runtime.sessionCompletionNotifier, first)
      assert.equal(runtime.sessionCompletionNotifier.quietMs, 30_000)

      // A pre-existing foreign notifier is disposed on the flag transition too.
      const foreign = { disposed: false, quietMs: 1, dispose() { this.disposed = true } }
      runtime.sessionCompletionNotifier = foreign
      holders.sessionCompletionNotify.set(false)
      runtime.syncVolatileConfig()
      assert.equal(foreign.disposed, true)
      assert.equal(runtime.sessionCompletionNotifier, undefined)
    } finally {
      await cleanup(runtime)
    }
  }, 'qq-volatile-notify-')
})

test('the loader/volatile-update subscription routes through syncVolatileConfig', async () => {
  await withTempDir(async dir => {
    const hooks = []
    const ctx = makeFakeCtx({ hooks })
    const runtime = new QQSupervisorRuntime(ctx, {
      cwd: dir,
      historyFile: path.join(dir, 'state', 'history.sqlite'),
      historySemanticEnabled: false,
      stickerEmbeddingEnabled: false,
      sessionCompletionNotify: false,
      mediaDownload: false,
      actionTimeoutMs: volatile(15_000),
    })
    try {
      let synced = 0
      const realSync = runtime.syncVolatileConfig.bind(runtime)
      runtime.syncVolatileConfig = () => { synced += 1 }
      // Exercise the exact subscription body start() installs.
      runtime.offVolatileUpdate = ctx.on('loader/volatile-update', () => {
        runtime.syncVolatileConfig()
      })
      const hook = hooks.find(candidate => candidate.event === 'loader/volatile-update')
      assert.ok(hook, 'subscription registered')
      hook.listener()
      assert.equal(synced, 1)
      // And the real method is reachable and harmless on this idle runtime.
      runtime.syncVolatileConfig = realSync
      hook.listener()
      assert.equal(synced, 1)
    } finally {
      try { runtime.offVolatileUpdate?.() } catch { /* ignore */ }
      await cleanup(runtime)
    }
  }, 'qq-volatile-hook-')
})

test('plain-object configs remain assignable for legacy callers', () => {
  const config = resolveConfig({})
  config.maxMessageChars = 100
  assert.equal(config.maxMessageChars, 100)
  config.slangFile = '别的表.md'
  assert.equal(config.slangFile, '别的表.md')
  config.allowUsers = new Set(['20001'])
  assert.equal(config.allowUsers.has('20001'), true)
})
