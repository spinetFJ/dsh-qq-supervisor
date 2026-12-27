import test from 'node:test'
import assert from 'node:assert/strict'

import { attachSessionToWorkspace, ensureWorkspace, workspaceMainDirectory, workspaceTitleForPath } from '../src/dsh/workspace.js'
import { forkSession } from '../src/dsh/sessions.js'

/**
 * DSH 0.4 registry shape: workspace records carry defaultEnvironmentId (no
 * path/status), environments.mainDirectory resolves it synchronously,
 * resolveBySession answers ownership, findByMainDirectory lists every
 * registration for a directory, and attachSession does not validate cwd —
 * a session owned by another workspace rejects with WORKSPACE_SESSION_OWNED
 * while this workspace's own members re-attach idempotently.
 */
function fakeRegistry({ existing, mainDirectory = 'C:\\work' } = {}) {
  const calls = { resolve: [], create: [], attach: [], resolveSession: [], findByMain: [] }
  const owners = new Map()
  const workspace = {
    id: 'workspace-1',
    title: 'QQ 总控',
    defaultEnvironmentId: 'env-main',
    sessionIds: [],
    async attachSession(id) {
      calls.attach.push(id)
      const owner = owners.get(id)
      if (owner !== undefined && owner !== workspace) {
        const error = new Error(`session ${id} is owned by another workspace`)
        error.code = 'WORKSPACE_SESSION_OWNED'
        throw error
      }
      if (!workspace.sessionIds.includes(id)) workspace.sessionIds.unshift(id)
      owners.set(id, workspace)
    },
  }
  if (existing) owners.set('owned-session', workspace)
  return {
    calls,
    workspace,
    owners,
    environments: {
      mainDirectory(environmentId) {
        return environmentId === 'env-main' ? mainDirectory : undefined
      },
    },
    resolveBySession(sessionId) {
      calls.resolveSession.push(sessionId)
      return owners.get(sessionId)
    },
    findByMainDirectory(dir) {
      calls.findByMain.push(dir)
      return existing && dir === mainDirectory ? [workspace] : []
    },
    async resolveByPath(path) {
      calls.resolve.push(path)
      return existing && path === mainDirectory ? workspace : undefined
    },
    async create(path, title) {
      calls.create.push([path, title])
      return workspace
    },
  }
}

test('ensureWorkspace reuses an existing workspace for the cwd', async () => {
  const registry = fakeRegistry({ existing: true })
  const workspace = await ensureWorkspace(registry, 'C:\\work', 'QQ 总控')
  assert.equal(workspace, registry.workspace)
  assert.deepEqual(registry.calls.resolve, ['C:\\work'])
  assert.deepEqual(registry.calls.create, [])
})

test('attachSessionToWorkspace creates and attaches when the workspace is missing', async () => {
  const registry = fakeRegistry({ existing: false })
  const ok = await attachSessionToWorkspace(registry, {
    cwd: 'C:\\work',
    sessionId: '8351cfc4-3b95-43db-9c1a-ad1ec195b290',
  })
  assert.equal(ok, true)
  assert.deepEqual(registry.calls.create, [['C:\\work', 'work']])
  assert.deepEqual(registry.calls.attach, ['8351cfc4-3b95-43db-9c1a-ad1ec195b290'])
})

test('new workspaces are titled after their directory unless an explicit title is given', async () => {
  const registry = fakeRegistry({ existing: false })
  await ensureWorkspace(registry, 'C:\\work\\小鱼的窝')
  assert.deepEqual(registry.calls.create, [['C:\\work\\小鱼的窝', '小鱼的窝']])
  assert.equal(workspaceTitleForPath('C:\\'), 'QQ 总控')
  const custom = fakeRegistry({ existing: false })
  await ensureWorkspace(custom, 'C:\\work\\小鱼的窝', '主人的工作室')
  assert.deepEqual(custom.calls.create, [['C:\\work\\小鱼的窝', '主人的工作室']])
})

test('attachSessionToWorkspace reports attachment failures without throwing', async () => {
  const messages = []
  const registry = fakeRegistry({ existing: true })
  registry.workspace.attachSession = async () => {
    const error = new Error('session abc is owned by another workspace')
    error.code = 'WORKSPACE_SESSION_OWNED'
    throw error
  }
  const ok = await attachSessionToWorkspace(registry, {
    cwd: 'C:\\work',
    sessionId: 'abc',
    log: message => messages.push(message),
  })
  assert.equal(ok, false)
  assert.equal(messages.length, 1)
  assert.match(messages[0], /could not attach supervisor session abc.*owned by another workspace/)
})

test('attachSessionToWorkspace is a no-op without a usable registry', async () => {
  assert.equal(await attachSessionToWorkspace(undefined, { cwd: 'C:\\work', sessionId: 'abc' }), false)
  assert.equal(await attachSessionToWorkspace({}, { cwd: 'C:\\work', sessionId: 'abc' }), false)
  assert.equal(await attachSessionToWorkspace(fakeRegistry({ existing: true }), { cwd: 'C:\\work', sessionId: '' }), false)
})

test('attachSessionToWorkspace treats an already-owned session as attached without re-attaching', async () => {
  const registry = fakeRegistry({ existing: true })
  const ok = await attachSessionToWorkspace(registry, { cwd: 'C:\\work', sessionId: 'owned-session' })
  assert.equal(ok, true)
  assert.deepEqual(registry.calls.resolveSession, ['owned-session'])
  assert.deepEqual(registry.calls.attach, [], 'ownership alone counts; attachSession must not run again')
  assert.deepEqual(registry.calls.create, [])
})

test('workspaceMainDirectory reads the 0.4 environments lookup and falls back safely', () => {
  const registry = fakeRegistry({ existing: true })
  assert.equal(workspaceMainDirectory(registry, registry.workspace, 'C:\\fallback'), 'C:\\work')
  // A 0.3-style record with only `path` no longer supplies the directory.
  assert.equal(workspaceMainDirectory(registry, { path: 'C:\\legacy' }, 'C:\\fallback'), 'C:\\fallback')
  assert.equal(workspaceMainDirectory(undefined, registry.workspace, 'C:\\fallback'), 'C:\\fallback')
  assert.equal(workspaceMainDirectory(registry, undefined, 'C:\\fallback'), 'C:\\fallback')
  const throwing = { environments: { mainDirectory() { throw new Error('environments unavailable') } } }
  assert.equal(workspaceMainDirectory(throwing, registry.workspace, 'C:\\fallback'), 'C:\\fallback')
})

/** Minimal 0.4 sessionController fork surface recording both fork paths. */
function fakeForkController({ sourceOrigin } = {}) {
  const calls = { fork: [], forkSession: [] }
  return {
    calls,
    async fork(request) {
      calls.fork.push(request)
      return { sessionId: 'child-plain' }
    },
    async forkSession(sessionId, plan) {
      const planned = plan({ header: { id: sessionId, origin: sourceOrigin } })
      calls.forkSession.push({ sessionId, planned })
      return { sessionId: 'child-side' }
    },
  }
}

test('forkSession passes ordinary forks through to controller.fork unchanged', async () => {
  const controller = fakeForkController()
  const request = { sessionId: 'source-1', atSeq: 7, allowMigration: true }
  const result = await forkSession(controller, request)
  assert.deepEqual(result, { sessionId: 'child-plain' })
  assert.deepEqual(controller.calls.fork, [request])
  assert.deepEqual(controller.calls.forkSession, [])
})

test('forkSession routes side forks through controller.forkSession with an exact cut and side meta', async () => {
  const controller = fakeForkController()
  const result = await forkSession(controller, { sessionId: 'source-1', atSeq: 7, origin: 'side', allowMigration: true })
  assert.deepEqual(result, { sessionId: 'child-side' })
  assert.deepEqual(controller.calls.fork, [], 'the removed origin field must never reach controller.fork')
  assert.equal(controller.calls.forkSession.length, 1)
  const call = controller.calls.forkSession[0]
  assert.equal(call.sessionId, 'source-1')
  assert.deepEqual(call.planned.cut, { kind: 'exact', seq: 7 })
  assert.deepEqual(call.planned.meta, { origin: 'side', parentSession: 'source-1' })
})

test('forkSession defaults a side fork without atSeq to the latest completed turn', async () => {
  const controller = fakeForkController()
  await forkSession(controller, { sessionId: 'source-1', origin: 'side' })
  assert.deepEqual(controller.calls.forkSession[0].planned.cut, { kind: 'latest-completed-turn' })
  assert.deepEqual(controller.calls.forkSession[0].planned.meta, { origin: 'side', parentSession: 'source-1' })
})

test('forkSession rejects subagent and side sources inside the plan, and non-side origins outright', async () => {
  for (const sourceOrigin of ['subagent', 'side']) {
    const controller = fakeForkController({ sourceOrigin })
    await assert.rejects(
      forkSession(controller, { sessionId: 'source-1', origin: 'side' }),
      /cannot be the source of a side conversation/,
    )
    assert.deepEqual(controller.calls.forkSession, [], 'a rejected plan never completes a fork')
  }
  const controller = fakeForkController()
  await assert.rejects(
    forkSession(controller, { sessionId: 'source-1', origin: 'rewind' }),
    /origin must be "side" when provided/,
  )
  assert.deepEqual(controller.calls.fork, [])
  assert.deepEqual(controller.calls.forkSession, [])
})
