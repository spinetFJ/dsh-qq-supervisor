import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { QQSupervisorRuntime } from '../../src/runtime.js'
import { META_KEY } from '../../src/state.js'

/**
 * In-memory stand-in for cordis' storageDomain service.
 *
 * Tables are created on first access and entries keep the same identity as the
 * values put into them. `close()` is a no-op so runtime teardown stays silent.
 *
 * @returns {{ table: (name: string) => { get: (key: string) => unknown, put: (key: string, value: unknown) => Promise<void>, update: (key: string, change: (current: unknown) => unknown) => Promise<unknown>, entries: () => IterableIterator<[string, unknown]> }, close: () => Promise<void> }}
 */
export function fakeDomain() {
  const tables = new Map()
  const table = name => {
    if (!tables.has(name)) {
      const map = new Map()
      tables.set(name, {
        get: key => map.get(key),
        put: async (key, value) => { map.set(key, value) },
        update: async (key, change) => {
          const next = change(map.get(key))
          map.set(key, next)
          return next
        },
        entries: () => map.entries(),
      })
    }
    return tables.get(name)
  }
  return { table, close: async () => {} }
}

/**
 * Minimal cordis Context stub: services are spread onto the context and also
 * reachable through `get(name)`. Hook registrations are recorded for callers
 * that need to assert on middleware options or disposal.
 *
 * @param {{ services?: Record<string, any>, hooks?: Array<{ event: string, listener: Function, options?: unknown, removed: boolean }> }} [options]
 * @returns {Record<string, any>} fake context object
 */
export function makeFakeCtx({ services = {}, hooks = [] } = {}) {
  return {
    ...services,
    logger: { info() {}, warn() {}, error() {} },
    get(name) { return services[name] },
    on(event, listener, options) {
      const hook = { event, listener, options, removed: false }
      hooks.push(hook)
      return () => { hook.removed = true }
    },
  }
}

/**
 * Agent stub for a supervisor session that is already resident.
 *
 * @param {{ id: string, cwd: string, systemPrompt?: object, selections?: unknown[] }} options
 * @returns {object} fake agent object
 */
export function makeFakeAgent({ id, cwd, systemPrompt, selections }) {
  return {
    id,
    status: 'idle',
    session: { id, header: { id, cwd } },
    ctx: {
      effect(run) { return run() },
      tools: { register: () => () => {}, getAll: () => [] },
      systemPrompt: systemPrompt ?? { getSectionOrder: () => 0, section: () => () => {} },
    },
    model: {
      select(selection) { selections?.push(selection) },
    },
  }
}

/**
 * Services the supervisor runtime consumes, wired to a single resident agent.
 * Any other id resolves as a missing session.
 *
 * @param {{ agent: object, domain: object, agentId: string }} options
 * @returns {object} fake services object
 */
export function makeSupervisorServices({ agent, domain, agentId }) {
  return {
    storageDomain: { open: async () => domain },
    sessionController: {
      resolveAgent: async id => id === agentId ? { agent } : { error: { code: 'session/not-found' } },
      rename: async () => {},
      prompt: async () => ({ accepted: true }),
      cancel: async () => {},
    },
    agents: { get: id => id === agentId ? agent : undefined },
  }
}

/**
 * Run `fn` with a fresh temp directory that is removed afterwards.
 *
 * @template T
 * @param {(dir: string) => Promise<T> | T} fn
 * @param {string} [prefix]
 * @returns {Promise<T>}
 */
export async function withTempDir(fn, prefix = 'qq-harness-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

/**
 * Assemble (without starting) a QQSupervisorRuntime whose stored meta points at
 * an already-existing supervisor session backed by a fake agent.
 *
 * @param {{ dir: string, agentId: string, config?: object, systemPrompt?: object, hooks?: unknown[] }} options
 * @returns {Promise<{ runtime: QQSupervisorRuntime, agent: object, domain: object, hooks: unknown[], selections: unknown[] }>}
 */
export async function makeExistingSupervisorRuntime({ dir, agentId, config = {}, systemPrompt, hooks = [] }) {
  const domain = fakeDomain()
  await domain.table('meta').put(META_KEY, { supervisorSessionId: agentId, createdAt: 1, seen: [] })
  const selections = []
  const agent = makeFakeAgent({ id: agentId, cwd: dir, systemPrompt, selections })
  const services = makeSupervisorServices({ agent, domain, agentId })
  const ctx = makeFakeCtx({ services, hooks })
  const runtime = new QQSupervisorRuntime(ctx, {
    cwd: dir,
    historyFile: path.join(dir, 'history.sqlite'),
    transport: 'client',
    wsUrl: '',
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    sessionCompletionNotify: false,
    stickerEmbeddingEnabled: false,
    ...config,
  })
  return { runtime, agent, domain, hooks, selections }
}
