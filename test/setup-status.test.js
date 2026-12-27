import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'

import { Config } from '../src/config.js'
import { INBOX_KEY, BUFFER_KEY } from '../src/state.js'
import { WORKSPACE_ROUTE_PREFIX, createWorkspaceHandler } from '../src/workspace-route.js'
import { makeExistingSupervisorRuntime, withTempDir } from './helpers/harness.js'

/** Same owner-peer HTTP scaffolding as workspace-editor.test.js. */
function ownerServer(handler, peer = { principal: { kind: 'owner' } }) {
  return http.createServer((request, response) => { void handler(request, response, peer) })
}

async function withHttpServer(server, fn) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`)
  } finally {
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
  }
}

/**
 * A harness runtime dressed with fake subsystem state. The memory store is a
 * stub so status never touches the real embedding model directory; the
 * history index stays disabled/uninitialized (status-only paths).
 */
async function makeStatusRuntime(dir, config = {}) {
  const assembled = await makeExistingSupervisorRuntime({
    dir,
    agentId: 'supervisor-status',
    config: {
      autoMemoryRecallEnabled: false,
      memeGalleryEnabled: false,
      autoMemeRecallEnabled: false,
      historySemanticEnabled: false,
      ...config,
    },
  })
  const { runtime, domain } = assembled
  // The harness assembles without starting; wire the fake domain and session
  // id the way start()/ensureSupervisor() would.
  runtime.domain = domain
  runtime.sessionId = 'supervisor-status'
  runtime.client = {
    state: { mode: 'client', status: 'ready', ready: true, url: 'ws://127.0.0.1:1/ws', pendingActions: 0 },
  }
  runtime.historyStore = { archiveStats: () => ({ messages: 7, maxRowId: 9 }) }
  runtime.memorySearchStore = { status: async () => ({ indexed: false, chunks: 0 }) }
  runtime.memorySearchStoreKey = 'setup-status-test'
  runtime.sessionCompletionNotifier = { dispose() {} }
  runtime.offSelfReloadGuard = () => {}
  await domain.table('inbox').put(INBOX_KEY, { items: [{ id: 'pending-1' }] })
  await domain.table('buffer').put(BUFFER_KEY, { items: [{ id: 'buffered-1' }, { id: 'buffered-2' }] })
  return assembled
}

test('GET setup-status returns the owner-only aggregate snapshot', async () => {
  await withTempDir(async dir => {
    await fs.writeFile(path.join(dir, 'MEMORY.md'), 'hello', 'utf8')
    const { runtime } = await makeStatusRuntime(dir)
    const handler = createWorkspaceHandler(runtime)
    const server = ownerServer(handler)
    await withHttpServer(server, async base => {
      const response = await fetch(`${base}${WORKSPACE_ROUTE_PREFIX}/setup-status`)
      assert.equal(response.status, 200)
      assert.match(response.headers.get('content-type'), /application\/json/)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      const status = await response.json()
      assert.equal(status.ok, true)

      // liveFields is the authoritative client edit-gating signal: exactly
      // the volatile Config schema fields, no more and no less.
      const expectedVolatile = Object.entries(Config.dict)
        .filter(([, node]) => node?.meta?.volatile === true)
        .map(([key]) => key)
      assert.ok(Array.isArray(status.liveFields))
      assert.deepEqual([...status.liveFields].sort(), [...expectedVolatile].sort())
      for (const key of ['personaPreset', 'digestAfterSendIntervalMs', 'styleGateEnabled']) {
        assert.ok(status.liveFields.includes(key), `${key} is a live field`)
      }
      assert.equal(status.liveFields.includes('transport'), false, 'baked fields are not live')
      assert.equal(status.liveFields.includes('listenPort'), false, 'baked fields are not live')

      assert.equal(status.onebot.ready, true)
      assert.equal(status.onebot.status, 'ready')
      assert.deepEqual(status.backlog, { inbox: 1, bufferedGroupMessages: 2 })
      assert.equal(status.workspace.root, dir)
      assert.equal(status.workspace.sessionId, 'supervisor-status')
      assert.deepEqual(Object.keys(status.persona).sort(), ['custom', 'id', 'name'])
      assert.equal(status.persona.id, 'default')
      assert.equal(status.persona.custom, false)
      assert.deepEqual(status.worker, { prewarmRunning: false, workerCreated: false, indexCreated: false })
      assert.deepEqual(status.archive, { messages: 7, maxRowId: 9 })
      assert.equal(status.historySemantic.enabled, false)
      assert.equal(status.memory.indexed, false)
      assert.deepEqual(status.memeGallery, { created: false })
      assert.equal(status.sessionId, 'supervisor-status')
      assert.deepEqual(status.reloadGuard, { installed: true, paused: false })
      assert.equal(status.notifierInstalled, true)
      // Envelope-gated subsystems must not appear at all over HTTP.
      assert.equal('localDocs' in status, false)

      // Existing workspace routes keep working next to the new suffix.
      const stateResponse = await fetch(`${base}${WORKSPACE_ROUTE_PREFIX}/state`)
      assert.equal(stateResponse.status, 200)
      const state = await stateResponse.json()
      assert.equal(state.ok, true)
      assert.equal(state.files[0].path, 'MEMORY.md')

      const fileResponse = await fetch(`${base}${WORKSPACE_ROUTE_PREFIX}/file?path=MEMORY.md`)
      assert.equal(fileResponse.status, 200)
      const file = await fileResponse.json()
      assert.equal(file.ok, true)
      assert.equal(file.kind, 'memory')
      assert.equal(file.content, 'hello')

      const unknownResponse = await fetch(`${base}${WORKSPACE_ROUTE_PREFIX}/nope`)
      assert.equal(unknownResponse.status, 404)
      assert.equal((await unknownResponse.json()).error.code, 'NOT_FOUND')
    })
  })
})

test('setup-status rejects non-owner peers with 403 FORBIDDEN', async () => {
  await withTempDir(async dir => {
    const { runtime } = await makeStatusRuntime(dir)
    const handler = createWorkspaceHandler(runtime)
    const server = ownerServer(handler, { principal: { kind: 'guest' } })
    await withHttpServer(server, async base => {
      const response = await fetch(`${base}${WORKSPACE_ROUTE_PREFIX}/setup-status`)
      assert.equal(response.status, 403)
      const body = await response.json()
      assert.equal(body.ok, false)
      assert.equal(body.error.code, 'FORBIDDEN')
    })
  })
})

test('setup-status is GET-only: POST answers 405 with allow: GET', async () => {
  await withTempDir(async dir => {
    const { runtime } = await makeStatusRuntime(dir)
    const handler = createWorkspaceHandler(runtime)
    const server = ownerServer(handler)
    await withHttpServer(server, async base => {
      const response = await fetch(`${base}${WORKSPACE_ROUTE_PREFIX}/setup-status`, { method: 'POST' })
      assert.equal(response.status, 405)
      assert.equal(response.headers.get('allow'), 'GET')
      const body = await response.json()
      assert.equal(body.ok, false)
      assert.equal(body.error.code, 'METHOD_NOT_ALLOWED')
    })
  })
})

test('runtime.setupStatus() aggregates fake subsystem state without starting anything', async () => {
  await withTempDir(async dir => {
    const { runtime } = await makeStatusRuntime(dir)
    const status = await runtime.setupStatus()
    assert.ok(Array.isArray(status.liveFields))
    assert.ok(status.liveFields.length > 0)
    assert.equal(status.onebot.mode, 'client')
    assert.deepEqual(status.backlog, { inbox: 1, bufferedGroupMessages: 2 })
    assert.equal(status.workspace.root, dir)
    assert.deepEqual(status.persona, { id: 'default', name: status.persona.name, custom: false })
    assert.equal('text' in status.persona, false, 'the persona full text never ships in the snapshot')
    assert.deepEqual(status.archive, { messages: 7, maxRowId: 9 })
    assert.deepEqual(status.memeGallery, { created: false })
    assert.deepEqual(status.reloadGuard, { installed: true, paused: false })
    assert.equal(status.notifierInstalled, true)
    assert.equal(status.sessionId, 'supervisor-status')
    assert.equal('clientInitError' in status, false, 'init errors only appear when they exist')
    assert.equal('sessionInitError' in status, false)
  })
})

test('runtime.setupStatus() reports an unstarted runtime with null placeholders', async () => {
  await withTempDir(async dir => {
    const { runtime } = await makeExistingSupervisorRuntime({
      dir,
      agentId: 'supervisor-idle',
      config: { memeGalleryEnabled: false, autoMemeRecallEnabled: false, historySemanticEnabled: false },
    })
    runtime.sessionId = undefined
    const status = await runtime.setupStatus()
    assert.equal(status.onebot, null)
    assert.equal(status.archive, null)
    assert.equal(status.sessionId, null)
    assert.deepEqual(status.backlog, { inbox: 0, bufferedGroupMessages: 0 })
    assert.deepEqual(status.worker, { prewarmRunning: false, workerCreated: false, indexCreated: false })
    assert.deepEqual(status.memeGallery, { created: false })
    assert.deepEqual(status.reloadGuard, { installed: false, paused: false })
    assert.equal(status.notifierInstalled, false)
    assert.ok(Array.isArray(status.liveFields))
  })
})

test('runtime.setupStatus() is best-effort: one broken subsystem never sinks the snapshot', async () => {
  await withTempDir(async dir => {
    const { runtime } = await makeStatusRuntime(dir)
    runtime.client = { get state() { throw new Error('onebot exploded') } }
    runtime.historyStore = { archiveStats() { throw new Error('archive exploded') } }
    runtime.workspaceStatus = async () => { throw new Error('workspace exploded') }
    runtime.historySemanticStatus = async () => { throw new Error('history index exploded') }
    runtime.memorySearchStatus = async () => { throw new Error('memory exploded') }
    runtime.effectivePersona = () => { throw new Error('persona exploded') }
    runtime.backlog = () => { throw new Error('backlog exploded') }
    const status = await runtime.setupStatus()
    assert.deepEqual(status.onebot, { error: 'onebot exploded' })
    assert.deepEqual(status.archive, { error: 'archive exploded' })
    assert.deepEqual(status.workspace, { error: 'workspace exploded' })
    assert.deepEqual(status.historySemantic, { error: 'history index exploded' })
    assert.deepEqual(status.memory, { error: 'memory exploded' })
    assert.deepEqual(status.persona, { error: 'persona exploded' })
    assert.deepEqual(status.backlog, { error: 'backlog exploded' })
    // Healthy entries survive untouched.
    assert.ok(Array.isArray(status.liveFields))
    assert.ok(status.liveFields.includes('personaPreset'))
    assert.deepEqual(status.worker, { prewarmRunning: false, workerCreated: false, indexCreated: false })
    assert.deepEqual(status.memeGallery, { created: false })
    assert.equal(status.sessionId, 'supervisor-status')
    assert.deepEqual(status.reloadGuard, { installed: true, paused: false })
    assert.equal(status.notifierInstalled, true)
  })
})

test('setup-status surfaces init errors and reflects live worker/guard flags', async () => {
  await withTempDir(async dir => {
    const { runtime } = await makeStatusRuntime(dir)
    runtime.clientInitError = 'transport is "client" but wsUrl is empty'
    runtime.sessionInitError = 'boom'
    runtime.stickerSemanticPrewarm = Promise.resolve()
    runtime.stickerEmbeddingWorker = {}
    runtime.stickerSemantic = {}
    runtime.memeGallery = {}
    runtime.reloadPaused = true
    const status = await runtime.setupStatus()
    assert.equal(status.clientInitError, 'transport is "client" but wsUrl is empty')
    assert.equal(status.sessionInitError, 'boom')
    assert.deepEqual(status.worker, { prewarmRunning: true, workerCreated: true, indexCreated: true })
    assert.deepEqual(status.memeGallery, { created: true })
    assert.deepEqual(status.reloadGuard, { installed: true, paused: true })
  })
})