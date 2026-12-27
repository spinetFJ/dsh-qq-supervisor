import test from 'node:test'
import assert from 'node:assert/strict'

import { cuaDisabledDenial } from '../src/computer-use.js'
import { QQSupervisorRuntime } from '../src/runtime.js'

test('the supervisor Computer Use guard denies cua_run_code and raw cua for the supervisor only', () => {
  const context = { sessionId: 'supervisor-1' }
  for (const name of ['cua_run_code', 'cua']) {
    const denied = cuaDisabledDenial({ name, agent: { id: 'supervisor-1' } }, context)
    assert.equal(denied.info.code, 'CUA_DISABLED')
    assert.equal(denied.info.name, 'CuaDisabledError')
    assert.match(denied.reason, /Computer Use is disabled for the QQ supervisor/)
    assert.match(denied.reason, /cua_run_code is not available in this session/)
  }
  assert.equal(cuaDisabledDenial({ name: 'cua_run_code', agent: { id: 'gui-session' } }, context), undefined)
  assert.equal(cuaDisabledDenial({ name: 'cua', agent: { id: 'gui-session' } }, context), undefined)
  assert.equal(cuaDisabledDenial({ name: 'read', agent: { id: 'supervisor-1' } }, context), undefined)
  assert.equal(cuaDisabledDenial({ name: 'cua_run_code' }, context), undefined)
  assert.equal(cuaDisabledDenial({ name: 'cua_run_code', agent: { id: 'supervisor-1' } }, { sessionId: undefined }), undefined)
  assert.equal(cuaDisabledDenial({ name: 'cua_run_code', agent: { id: 'supervisor-1' } }, {}), undefined)
})

test('runtime installs a monotonic tools.guard that denies supervisor CUA and allows other agents', () => {
  let registered
  let disposed = 0
  const tools = {
    guard(guard) {
      registered = guard
      return () => { disposed++ }
    },
  }
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get(name) { return name === 'tools' ? tools : undefined },
    tools,
  }
  const runtime = new QQSupervisorRuntime(ctx, {})
  runtime.sessionId = 'supervisor-1'
  runtime.installComputerUseGuard()
  runtime.installComputerUseGuard()
  assert.equal(typeof registered, 'function')
  assert.equal(registered({ name: 'cua_run_code', agent: { id: 'supervisor-1' } }).info.code, 'CUA_DISABLED')
  assert.equal(registered({ name: 'cua', agent: { id: 'supervisor-1' } }).info.code, 'CUA_DISABLED')
  assert.equal(registered({ name: 'cua_run_code', agent: { id: 'gui-session' } }), undefined)
  assert.equal(registered({ name: 'read', agent: { id: 'supervisor-1' } }), undefined)
  runtime.offToolGuard()
  assert.equal(disposed, 1)
})
