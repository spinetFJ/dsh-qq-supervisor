/**
 * Safety gate for Q-dsh's own hot reload/deployment.
 *
 * DSH's HMR profile reconciliation stops/replaces changed plugins without
 * waiting for active agent turns. A soft disable/enable cycle of this plugin
 * therefore removes the QQ persona and tools in the middle of a turn. This
 * module wraps the plugin-manager operations that can unload/replace our own
 * plugin: while the supervisor has an active turn or queued work they wait for
 * it to become idle (bounded), and only then apply.
 *
 * HMR generations can overlap: a new runtime may install its guard before the
 * old runtime's stop callback runs. The guard state therefore lives on the
 * plugin-manager object under a stable Symbol and has exactly one active
 * record; new generations replace the record without wrapping the previous
 * wrapper. The last active record restores the original prototype methods.
 */

export const QQ_SUPERVISOR_PACKAGE_NAME = '@local/dsh-qq-supervisor'
export const QQ_SUPERVISOR_ENTRY_ID = 'include:qq-supervisor'
export const QQ_SUPERVISOR_BUSY_RELOAD_CODE = 'QQ_SUPERVISOR_RELOAD_BUSY'
export const QQ_SUPERVISOR_SELF_RELOAD_CODE = 'QQ_SUPERVISOR_SELF_RELOAD_REFUSED'
export const QQ_SUPERVISOR_RELOAD_GUARD_DISPOSED = 'QQ_SUPERVISOR_RELOAD_GUARD_DISPOSED'

const RELOAD_METHODS = ['setPluginEnabled', 'setBundleEnabled', 'installBundle', 'removeBundle', 'updateBundle']
const GUARD_STATE = Symbol.for('dsh.qq-supervisor.reload-guard')
const WRAPPED_METHOD = Symbol.for('dsh.qq-supervisor.reload-guard.wrapper')
const UNWRAP_METHOD = Symbol.for('dsh.qq-supervisor.reload-guard.original')

export class SupervisorReloadGuardError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'SupervisorReloadGuardError'
    this.code = code
  }
}

function defaultMessage(reason, timeoutMs) {
  return `QQ 总控当前不空闲（${reason}）；已等待 ${Math.ceil(timeoutMs / 1000)} 秒仍未安全，拒绝卸载或重载 Q-dsh。插件/人格/工具保持原样，本轮不会被打断；等总控空闲且队列清空后重试。`
}

/**
 * The previous implementation wrapped the already-installed wrapper when two
 * HMR generations overlapped. In that state the own property can remain a
 * closed-over guard object after its runtime is gone. Recognize that legacy
 * wrapper so a newly loaded generation can reveal the original prototype
 * method again. New wrappers are identified by Symbol markers instead.
 */
function isLegacyQqGuardWrapper(fn) {
  let source
  try { source = Function.prototype.toString.call(fn) } catch { return false }
  return source.includes('waitForSafe') && source.includes('shouldGuard')
}

function installLegacyRecovery(manager) {
  const prototype = Object.getPrototypeOf(manager)
  for (const method of RELOAD_METHODS) {
    const own = Object.getOwnPropertyDescriptor(manager, method)
    if (own === undefined || typeof own.value !== 'function' || !own.configurable) continue
    if (own.value[WRAPPED_METHOD] === true && typeof own.value[UNWRAP_METHOD] === 'function') {
      manager[method] = own.value[UNWRAP_METHOD]
      continue
    }
    if (isLegacyQqGuardWrapper(own.value) && prototype !== null && typeof prototype[method] === 'function') {
      // The guard's wrapper was installed as an own property over a class
      // prototype method. Deleting the own property reveals the real method.
      delete manager[method]
    }
  }
}

function makeRecord(manager, state, options) {
  const entryId = options.entryId ?? QQ_SUPERVISOR_ENTRY_ID
  const packageName = options.packageName ?? QQ_SUPERVISOR_PACKAGE_NAME
  const waitTimeoutMs = Number.isFinite(options.waitTimeoutMs) && options.waitTimeoutMs >= 0 ? options.waitTimeoutMs : 120_000
  const pollIntervalMs = Number.isFinite(options.pollIntervalMs) && options.pollIntervalMs >= 5 ? options.pollIntervalMs : 250
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  const record = {
    disposed: false,
    options,
    state,
    active() { return !record.disposed && state.active === record && manager[GUARD_STATE] === state },
  }

  const refuse = (code, message) => {
    const error = new SupervisorReloadGuardError(code, message)
    try { options.onRefused?.(error) } catch { /* guards must not hide the actual refusal */ }
    throw error
  }

  record.selfEntry = async id => {
    if (id === entryId) return true
    if (typeof manager.listPlugins !== 'function') return false
    try {
      const rows = await manager.listPlugins()
      return Array.isArray(rows) && rows.some(row => row?.entryId === id && row?.moduleName === packageName)
    } catch {
      return false
    }
  }

  record.shouldGuard = async (method, args) => {
    switch (method) {
      case 'setPluginEnabled':
        return await record.selfEntry(args[0])
      case 'setBundleEnabled':
      case 'removeBundle':
      case 'updateBundle':
        return args[0] === packageName
      case 'installBundle':
        return typeof args[0] === 'string' && args[0].includes('dsh-qq-supervisor')
      default:
        return false
    }
  }

  record.waitForSafe = async () => {
    const startedAt = Date.now()
    let announced = false
    for (;;) {
      if (!record.active()) {
        refuse(QQ_SUPERVISOR_RELOAD_GUARD_DISPOSED, 'Q-dsh 重载安全闸已不是当前生效的一代；本次重载取消，插件保持当前状态。')
      }
      if (options.isSelfCaller?.() === true) {
        refuse(QQ_SUPERVISOR_SELF_RELOAD_CODE, 'QQ 总控正在自己的回合里请求重载 Q-dsh；不能在行动中卸载自己。插件保持原样，本轮结束后再重试，不能边回复边换插件。')
      }
      const reason = options.isBusy?.()
      if (!reason) return
      if (!announced) {
        announced = true
        try { options.onQueued?.(reason) } catch { /* logging is optional */ }
      }
      const elapsed = Date.now() - startedAt
      if (elapsed >= waitTimeoutMs) {
        refuse(QQ_SUPERVISOR_BUSY_RELOAD_CODE, options.busyMessage?.(reason, waitTimeoutMs) ?? defaultMessage(reason, waitTimeoutMs))
      }
      await sleep(Math.min(pollIntervalMs, Math.max(1, waitTimeoutMs - elapsed)))
    }
  }

  record.handle = async (method, receiver, args, original) => {
    let pause = false
    try {
      if (!record.active()) {
        refuse(QQ_SUPERVISOR_RELOAD_GUARD_DISPOSED, 'Q-dsh 重载安全闸已不是当前生效的一代；本次重载取消，插件保持当前状态。')
      }
      if (!(await record.shouldGuard(method, args))) return await original.apply(receiver, args)
      await record.waitForSafe()
      if (!record.active()) {
        refuse(QQ_SUPERVISOR_RELOAD_GUARD_DISPOSED, 'Q-dsh 重载安全闸已不是当前生效的一代；本次重载取消，插件保持当前状态。')
      }
      options.onApplyStart?.()
      pause = true
      return await original.apply(receiver, args)
    } finally {
      if (pause) {
        try { options.onApplyEnd?.() } catch { /* never hide the manager outcome */ }
      }
    }
  }

  return record
}

/**
 * Install (or activate this runtime's generation of) a guard around
 * plugin-manager operations that can replace Q-dsh. It is intentionally only
 * around plugin-manager mutations; reads pass through. The returned disposer
 * only tears down the shared wrapper if this record is still the active one.
 *
 * @param {any} pluginManager
 * @param {{
 *   entryId?: string,
 *   packageName?: string,
 *   isBusy?: () => string | undefined,
 *   isSelfCaller?: () => boolean,
 *   waitTimeoutMs?: number,
 *   pollIntervalMs?: number,
 *   onQueued?: (reason: string) => void,
 *   onApplyStart?: () => void,
 *   onApplyEnd?: () => void,
 *   onRefused?: (error: SupervisorReloadGuardError) => void,
 * }} [options]
 * @returns {() => void}
 */
export function installSupervisorSelfReloadGuard(pluginManager, options = {}) {
  if (pluginManager === null || typeof pluginManager !== 'object') return () => {}
  let state = pluginManager[GUARD_STATE]
  if (state === undefined || state === null || typeof state !== 'object') {
    installLegacyRecovery(pluginManager)
    state = { active: null, originals: new Map(), wrappers: new Map() }
    for (const method of RELOAD_METHODS) {
      const original = pluginManager[method]
      if (typeof original !== 'function') continue
      const wrapper = async function (...args) {
        const current = pluginManager[GUARD_STATE]
        const active = current?.active
        if (active === undefined || active === null) return await original.apply(this, args)
        return await active.handle(method, this, args, original)
      }
      wrapper[WRAPPED_METHOD] = true
      wrapper[UNWRAP_METHOD] = original
      state.originals.set(method, original)
      state.wrappers.set(method, wrapper)
      pluginManager[method] = wrapper
    }
    Object.defineProperty(pluginManager, GUARD_STATE, {
      value: state,
      configurable: true,
      writable: true,
      enumerable: false,
    })
  }

  const record = makeRecord(pluginManager, state, options)
  const previous = state.active
  if (previous !== null && previous !== undefined) previous.disposed = true
  state.active = record

  return () => {
    if (record.disposed && state.active !== record) return
    record.disposed = true
    if (pluginManager[GUARD_STATE] !== state || state.active !== record) return
    state.active = null
    for (const method of RELOAD_METHODS) {
      const wrapper = state.wrappers.get(method)
      const original = state.originals.get(method)
      if (wrapper !== undefined && original !== undefined && pluginManager[method] === wrapper) {
        pluginManager[method] = original
      }
    }
    delete pluginManager[GUARD_STATE]
  }
}
