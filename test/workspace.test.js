import test from 'node:test'
import assert from 'node:assert/strict'

import { attachSessionToWorkspace, ensureWorkspace, workspaceTitleForPath } from '../src/dsh/workspace.js'

function fakeRegistry({ existing } = {}) {
  const calls = { resolve: [], create: [], attach: [] }
  const workspace = {
    title: 'QQ 总控',
    async attachSession(id) { calls.attach.push(id) },
  }
  return {
    calls,
    workspace,
    async resolveByPath(path) {
      calls.resolve.push(path)
      return existing ? workspace : undefined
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
  registry.workspace.attachSession = async () => { throw new Error('cwd differs') }
  const ok = await attachSessionToWorkspace(registry, {
    cwd: 'C:\\work',
    sessionId: 'abc',
    log: message => messages.push(message),
  })
  assert.equal(ok, false)
  assert.equal(messages.length, 1)
  assert.match(messages[0], /could not attach supervisor session abc.*cwd differs/)
})

test('attachSessionToWorkspace is a no-op without a usable registry', async () => {
  assert.equal(await attachSessionToWorkspace(undefined, { cwd: 'C:\\work', sessionId: 'abc' }), false)
  assert.equal(await attachSessionToWorkspace({}, { cwd: 'C:\\work', sessionId: 'abc' }), false)
  assert.equal(await attachSessionToWorkspace(fakeRegistry({ existing: true }), { cwd: 'C:\\work', sessionId: '' }), false)
})
