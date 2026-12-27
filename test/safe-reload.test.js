import test from 'node:test'
import assert from 'node:assert/strict'

import {
  installSupervisorSelfReloadGuard,
  QQ_SUPERVISOR_BUSY_RELOAD_CODE,
  QQ_SUPERVISOR_ENTRY_ID,
  QQ_SUPERVISOR_PACKAGE_NAME,
  QQ_SUPERVISOR_RELOAD_GUARD_DISPOSED,
  QQ_SUPERVISOR_SELF_RELOAD_CODE,
} from '../src/safe-reload.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { INBOX_KEY } from '../src/state.js'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

function fakeManager() {
  const calls = []
  return {
    calls,
    async listPlugins() {
      return [{ entryId: QQ_SUPERVISOR_ENTRY_ID, moduleName: QQ_SUPERVISOR_PACKAGE_NAME }]
    },
    async setPluginEnabled(id, enabled) {
      calls.push(['plugin', id, enabled])
      return { application: 'applied', changed: true }
    },
    async setBundleEnabled(name, enabled) {
      calls.push(['bundle', name, enabled])
      return { application: 'applied', changed: true }
    },
    async installBundle(spec) {
      calls.push(['install', spec])
      return { application: 'applied', changed: true }
    },
    async removeBundle(name) {
      calls.push(['remove', name])
      return { application: 'applied', changed: true }
    },
    async updateBundle(name, version) {
      calls.push(['update', name, version])
      return { application: 'applied', changed: true }
    },
  }
}

test('the self-reload guard waits for idle, announces once, pauses dispatch only while applying, then restores', async () => {
  const manager = fakeManager()
  let busy = 'supervisor-turn-active'
  const events = []
  const dispose = installSupervisorSelfReloadGuard(manager, {
    waitTimeoutMs: 500,
    pollIntervalMs: 5,
    isBusy: () => busy,
    isSelfCaller: () => false,
    onQueued: reason => events.push(['queued', reason]),
    onApplyStart: () => { events.push(['apply-start', busy]); assert.equal(busy, undefined) },
    onApplyEnd: () => events.push(['apply-end']),
  })
  try {
    const applying = manager.setPluginEnabled(QQ_SUPERVISOR_ENTRY_ID, true)
    await delay(25)
    assert.equal(manager.calls.length, 0, 'the plugin manager must not run while active')
    assert.deepEqual(events, [['queued', 'supervisor-turn-active']])
    busy = undefined
    assert.deepEqual(await applying, { application: 'applied', changed: true })
    assert.deepEqual(manager.calls, [['plugin', QQ_SUPERVISOR_ENTRY_ID, true]])
    assert.deepEqual(events, [
      ['queued', 'supervisor-turn-active'],
      ['apply-start', undefined],
      ['apply-end'],
    ])
    assert.equal(typeof manager.setPluginEnabled, 'function')
  } finally {
    dispose()
  }
  assert.equal(manager.setPluginEnabled.name, 'setPluginEnabled', 'dispose restores the original method')
  assert.equal(manager.setPluginEnabled.toString().includes('waitForSafe'), false)
})

test('unrelated plugin operations pass through while the supervisor is busy', async () => {
  const manager = fakeManager()
  const dispose = installSupervisorSelfReloadGuard(manager, {
    isBusy: () => 'supervisor-turn-active',
    isSelfCaller: () => false,
    waitTimeoutMs: 20,
    pollIntervalMs: 5,
  })
  try {
    await manager.setPluginEnabled('include:some-other-plugin', true)
    await manager.setBundleEnabled('some-other-bundle', false)
    await manager.installBundle('some-other-package@1.0.0')
    assert.equal(manager.calls.length, 3)
  } finally {
    dispose()
  }
})

test('overlapping HMR generations share one wrapper and old disposers cannot disable the newer guard', async () => {
  const manager = fakeManager()
  let busyOld = 'old-generation-busy'
  let busyNew
  const events = []
  const disposeOld = installSupervisorSelfReloadGuard(manager, {
    isBusy: () => busyOld,
    waitTimeoutMs: 500,
    pollIntervalMs: 5,
    onQueued: () => events.push('old-queued'),
    onApplyStart: () => events.push('old-apply'),
  })
  const disposeNew = installSupervisorSelfReloadGuard(manager, {
    isBusy: () => busyNew,
    waitTimeoutMs: 500,
    pollIntervalMs: 5,
    onQueued: () => events.push('new-queued'),
    onApplyStart: () => events.push('new-apply'),
  })
  try {
    disposeOld()
    busyNew = 'new-generation-busy'
    const call = manager.setPluginEnabled(QQ_SUPERVISOR_ENTRY_ID, true)
    await delay(25)
    assert.equal(manager.calls.length, 0, 'the old busy state is irrelevant, the new guard is active')
    busyOld = undefined
    busyNew = undefined
    assert.deepEqual(await call, { application: 'applied', changed: true })
    assert.equal(manager.calls.length, 1)
    assert.deepEqual(events, ['new-queued', 'new-apply'])
  } finally {
    disposeNew()
  }
  assert.equal(manager.setPluginEnabled.name, 'setPluginEnabled')
  await manager.setPluginEnabled(QQ_SUPERVISOR_ENTRY_ID, true)
  assert.equal(manager.calls.length, 2, 'after the last generation stops, the original method works without a guard')
})

test('a stale legacy guard wrapper left by an HMR race is removed in favour of the prototype method', async () => {
  class PrototypeManager {
    constructor() { this.calls = [] }
    async listPlugins() { return [{ entryId: QQ_SUPERVISOR_ENTRY_ID, moduleName: QQ_SUPERVISOR_PACKAGE_NAME }] }
    async setPluginEnabled(id, enabled) {
      this.calls.push([id, enabled])
      return { application: 'applied', changed: true }
    }
  }
  const manager = new PrototypeManager()
  // Shape of the old implementation's wrapper: its source mentions both
  // helper names, and it was installed as an own property over the prototype.
  async function legacyGuardWrapper(...args) {
    const marker = ['waitForSafe', 'shouldGuard', args.length]
    throw new Error(`legacy guard disposed ${marker.join(',')}`)
  }
  Object.defineProperty(manager, 'setPluginEnabled', {
    value: legacyGuardWrapper,
    writable: true,
    configurable: true,
    enumerable: true,
  })
  const dispose = installSupervisorSelfReloadGuard(manager, { isBusy: () => undefined })
  try {
    assert.equal(Object.prototype.hasOwnProperty.call(manager, 'setPluginEnabled'), true, 'the new guard is installed')
    assert.notEqual(manager.setPluginEnabled, legacyGuardWrapper)
    assert.deepEqual(await manager.setPluginEnabled(QQ_SUPERVISOR_ENTRY_ID, true), { application: 'applied', changed: true })
    assert.deepEqual(manager.calls, [[QQ_SUPERVISOR_ENTRY_ID, true]])
  } finally {
    dispose()
  }
  assert.equal(manager.setPluginEnabled, PrototypeManager.prototype.setPluginEnabled, 'the prototype method is restored, not the stale wrapper')
})

test('self-reload from the active supervisor turn is refused immediately instead of deadlocking', async () => {
  const manager = fakeManager()
  const refusals = []
  const dispose = installSupervisorSelfReloadGuard(manager, {
    isBusy: () => 'supervisor-turn-active',
    isSelfCaller: () => true,
    waitTimeoutMs: 5000,
    pollIntervalMs: 5,
    onRefused: error => refusals.push(error.code),
  })
  try {
    const started = Date.now()
    await assert.rejects(
      manager.setPluginEnabled(QQ_SUPERVISOR_ENTRY_ID, false),
      error => error.code === QQ_SUPERVISOR_SELF_RELOAD_CODE
        && /不能.*卸载自己/.test(error.message),
    )
    assert.ok(Date.now() - started < 500, 'refused without waiting for its own turn')
    assert.equal(manager.calls.length, 0)
    assert.deepEqual(refusals, [QQ_SUPERVISOR_SELF_RELOAD_CODE])
  } finally {
    dispose()
  }
})

test('a permanently busy supervisor produces a clear refusal after the bounded wait without invoking the manager', async () => {
  const manager = fakeManager()
  const refusals = []
  const dispose = installSupervisorSelfReloadGuard(manager, {
    isBusy: () => 'supervisor-queue-pending',
    isSelfCaller: () => false,
    waitTimeoutMs: 30,
    pollIntervalMs: 5,
    onRefused: error => refusals.push(error.code),
  })
  try {
    const started = Date.now()
    await assert.rejects(
      manager.setPluginEnabled(QQ_SUPERVISOR_ENTRY_ID, true),
      error => error.code === QQ_SUPERVISOR_BUSY_RELOAD_CODE
        && /supervisor-queue-pending/.test(error.message)
        && /拒绝卸载或重载/.test(error.message)
        && /保持原样/.test(error.message),
    )
    assert.ok(Date.now() - started >= 25)
    assert.equal(manager.calls.length, 0)
    assert.deepEqual(refusals, [QQ_SUPERVISOR_BUSY_RELOAD_CODE])
  } finally {
    dispose()
  }
})

test('a waiting guard is cancelled and its methods restored when the old runtime stops', async () => {
  const manager = fakeManager()
  const dispose = installSupervisorSelfReloadGuard(manager, {
    isBusy: () => 'supervisor-turn-active',
    isSelfCaller: () => false,
    waitTimeoutMs: 5000,
    pollIntervalMs: 5,
  })
  const waiting = manager.setPluginEnabled(QQ_SUPERVISOR_ENTRY_ID, true)
  await delay(15)
  dispose()
  await assert.rejects(waiting, error => error.code === QQ_SUPERVISOR_RELOAD_GUARD_DISPOSED)
  assert.equal(manager.calls.length, 0)
  assert.equal(manager.setPluginEnabled.toString().includes('waitForSafe'), false)
})

test('Q-dsh defers its own plugin-manager reload during an active turn and pauses inbox dispatch only once idle', async () => {
  const manager = fakeManager()
  const agent = {
    id: 'supervisor-self',
    status: 'running',
    inbox: { nextTurn: [], nextStep: [] },
  }
  const agents = {
    get(id) { return id === agent.id ? agent : undefined },
    currentInitiator() { return undefined },
  }
  const tables = new Map()
  const domain = {
    table(name) {
      if (!tables.has(name)) {
        const map = new Map()
        tables.set(name, {
          get: key => map.get(key),
          put: async (key, value) => { map.set(key, value) },
        })
      }
      return tables.get(name)
    },
  }
  let runtime
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get(name) {
      if (name === 'pluginManager') return manager
      if (name === 'agents') return agents
      return undefined
    },
    on() { return () => {} },
  }
  manager.setPluginEnabled = async function (id, enabled) {
    this.calls.push(['plugin', id, enabled, runtime.reloadPaused])
    return { application: 'applied', changed: true }
  }
  runtime = new QQSupervisorRuntime(ctx, { cwd: process.cwd(), autoMemoryRecallEnabled: false })
  runtime.sessionId = 'supervisor-self'
  runtime.domain = domain
  await domain.table('inbox').put(INBOX_KEY, { items: [] })
  runtime.currentQqTurn = 77
  assert.equal(runtime.installSelfReloadGuard(), true)
  try {
    const call = manager.setPluginEnabled(QQ_SUPERVISOR_ENTRY_ID, true)
    await delay(30)
    assert.equal(manager.calls.length, 0, 'active turn prevents the reload from starting')
    assert.equal(runtime.reloadPaused, false, 'dispatch is not paused while waiting for the turn to end')
    runtime.currentQqTurn = undefined
    agent.status = 'idle'
    await call
    assert.equal(manager.calls.length, 1)
    assert.equal(manager.calls[0][3], true, 'pump is paused when the plugin manager applies the reload')
    assert.equal(runtime.reloadPaused, false, 'the old runtime releases its guard flag if it survives the operation')
    assert.equal(runtime.lastSelfReloadGuard.outcome, 'queued')
    assert.equal(runtime.lastSelfReloadGuard.reason, 'supervisor-turn-active')
  } finally {
    runtime.offSelfReloadGuard?.()
  }
})

test('Q-dsh treats a pending supervisor inbox/queue as busy until it clears', async () => {
  const manager = fakeManager()
  const agent = { id: 'supervisor-self', status: 'idle', inbox: { nextTurn: [{ id: 'queued-1' }], nextStep: [] } }
  const agents = {
    get(id) { return id === agent.id ? agent : undefined },
    currentInitiator() { return undefined },
  }
  const tables = new Map()
  const domain = {
    table(name) {
      if (!tables.has(name)) {
        const map = new Map()
        tables.set(name, { get: key => map.get(key), put: async (key, value) => { map.set(key, value) } })
      }
      return tables.get(name)
    },
  }
  let runtime
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get(name) {
      if (name === 'pluginManager') return manager
      if (name === 'agents') return agents
      return undefined
    },
    on() { return () => {} },
  }
  manager.setPluginEnabled = async function (id, enabled) {
    this.calls.push(['plugin', id, enabled, runtime.reloadPaused])
    return { application: 'applied', changed: true }
  }
  runtime = new QQSupervisorRuntime(ctx, { cwd: process.cwd(), autoMemoryRecallEnabled: false })
  runtime.sessionId = 'supervisor-self'
  runtime.domain = domain
  await domain.table('inbox').put(INBOX_KEY, { items: [] })
  runtime.installSelfReloadGuard()
  try {
    const call = manager.setPluginEnabled(QQ_SUPERVISOR_ENTRY_ID, true)
    await delay(30)
    assert.equal(manager.calls.length, 0, 'queued DSH prompt blocks reload even if status is idle')
    agent.inbox.nextTurn = []
    await domain.table('inbox').put(INBOX_KEY, { items: [{ id: 'pending-qq' }] })
    await delay(280)
    assert.equal(manager.calls.length, 0, 'pending Q-dsh inbox also blocks reload')
    await domain.table('inbox').put(INBOX_KEY, { items: [] })
    await call
    assert.equal(manager.calls.length, 1)
    assert.equal(runtime.lastSelfReloadGuard.outcome, 'queued')
  } finally {
    runtime.offSelfReloadGuard?.()
  }
})

test('a pending next-step (steering) queue alone also blocks the self-reload', async () => {
  const manager = fakeManager()
  const agent = { id: 'supervisor-self', status: 'idle', inbox: { nextTurn: [], nextStep: [{ id: 'steer-1' }] } }
  const agents = {
    get(id) { return id === agent.id ? agent : undefined },
    currentInitiator() { return undefined },
  }
  const tables = new Map()
  const domain = {
    table(name) {
      if (!tables.has(name)) {
        const map = new Map()
        tables.set(name, { get: key => map.get(key), put: async (key, value) => { map.set(key, value) } })
      }
      return tables.get(name)
    },
  }
  let runtime
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get(name) {
      if (name === 'pluginManager') return manager
      if (name === 'agents') return agents
      return undefined
    },
    on() { return () => {} },
  }
  manager.setPluginEnabled = async function (id, enabled) {
    this.calls.push(['plugin', id, enabled, runtime.reloadPaused])
    return { application: 'applied', changed: true }
  }
  runtime = new QQSupervisorRuntime(ctx, { cwd: process.cwd(), autoMemoryRecallEnabled: false })
  runtime.sessionId = 'supervisor-self'
  runtime.domain = domain
  await domain.table('inbox').put(INBOX_KEY, { items: [] })
  runtime.installSelfReloadGuard()
  try {
    const call = manager.setPluginEnabled(QQ_SUPERVISOR_ENTRY_ID, true)
    await delay(30)
    assert.equal(manager.calls.length, 0, 'a steering item in nextStep counts as pending work')
    agent.inbox.nextStep = []
    await call
    assert.equal(manager.calls.length, 1)
  } finally {
    runtime.offSelfReloadGuard?.()
  }
})
