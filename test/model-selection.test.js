import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { QQSupervisorRuntime } from '../src/runtime.js'
import { META_KEY } from '../src/state.js'

function fakeDomain() {
  const tables = new Map()
  const api = name => {
    if (!tables.has(name)) {
      const map = new Map()
      tables.set(name, {
        map,
        api: {
          get: key => map.get(key),
          put: async (key, value) => { map.set(key, value) },
          update: async (key, change) => {
            const next = change(map.get(key))
            map.set(key, next)
            return next
          },
          entries: () => map.entries(),
        },
      })
    }
    return tables.get(name).api
  }
  return { table: api, close: async () => {} }
}

test('starting/reloading an existing supervisor session keeps its owner-selected model', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-model-reload-'))
  const selections = []
  const agentId = 'session-existing-supervisor'
  const agent = {
    id: agentId,
    status: 'idle',
    session: { id: agentId, header: { id: agentId, cwd: dir } },
    ctx: {
      effect(run) { return run() },
      tools: { register: () => () => {}, getAll: () => [] },
      systemPrompt: { getSectionOrder: () => 0, section: () => () => {} },
    },
    model: { select(selection) { selections.push(selection) } },
  }
  const domain = fakeDomain()
  await domain.table('meta').put(META_KEY, {
    supervisorSessionId: agentId,
    createdAt: 1,
    seen: [],
  })
  const services = {
    storageDomain: { open: async () => domain },
    sessionController: {
      resolveAgent: async id => id === agentId ? { agent } : { error: { code: 'session/not-found' } },
      rename: async () => {},
      prompt: async () => ({ accepted: true }),
      cancel: async () => {},
    },
    agents: { get: id => id === agentId ? agent : undefined },
  }
  const ctx = {
    ...services,
    logger: { info() {}, warn() {}, error() {} },
    on() { return () => {} },
    get(name) { return services[name] },
  }
  const runtime = new QQSupervisorRuntime(ctx, {
    cwd: dir,
    historyFile: path.join(dir, 'history.sqlite'),
    transport: 'client',
    wsUrl: '',
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    sessionCompletionNotify: false,
    stickerEmbeddingEnabled: false,
  })
  try {
    await runtime.start()
    assert.equal(runtime.sessionId, agentId)
    assert.deepEqual(selections, [], 'reloading must not call agent.model.select on the existing supervisor session')
  } finally {
    await runtime.stop()
    await fs.rm(dir, { recursive: true, force: true })
  }
})
