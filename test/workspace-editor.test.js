import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { DEFAULT_CONFIG, resolveConfig } from '../src/config.js'
import { OWNER_QQ } from '../src/owner.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { INBOX_KEY, META_KEY } from '../src/state.js'
import { buildTools } from '../src/tools/index.js'
import {
  listWorkspaceFiles,
  normalizeWorkspaceRelativePath,
  readWorkspaceFile,
  writeWorkspaceFile,
} from '../src/workspace-editor.js'
import { WORKSPACE_ROUTE_PREFIX, createWorkspaceHandler } from '../src/workspace-route.js'

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-workspace-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

/** Shape of cordis' Volatile<T> handed to apply() as a Config field. */
function volatile(initial) {
  let value = initial
  return { get: () => value, set: next => { value = next } }
}

const VOLATILE_DEFAULTS = {
  personaPreset: DEFAULT_CONFIG.personaPreset,
  personaPrompt: DEFAULT_CONFIG.personaPrompt,
  personaDefaultPrompt: DEFAULT_CONFIG.personaDefaultPrompt,
  personaWhaleTsunderePrompt: DEFAULT_CONFIG.personaWhaleTsunderePrompt,
  personaWhaleLivePrompt: DEFAULT_CONFIG.personaWhaleLivePrompt,
  personaWhaleMusumePrompt: DEFAULT_CONFIG.personaWhaleMusumePrompt,
  operatingPrompt: DEFAULT_CONFIG.operatingPrompt,
  memoryPrompt: DEFAULT_CONFIG.memoryPrompt,
  stickerDir: DEFAULT_CONFIG.stickerDir,
}

function installFakeDomain(runtime) {
  const tables = new Map()
  runtime.domain = {
    table(name) {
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
          },
        })
      }
      return tables.get(name).api
    },
  }
  return { table: name => tables.get(name)?.map }
}

/** A runtime with live Config holders, a config editor and optional host services. */
function makeRuntime(dir, options = {}) {
  const raw = {
    cwd: dir,
    historyFile: path.join(dir, 'state', 'history.sqlite'),
    autoMemoryRecallEnabled: false,
    // Addressed wake tests use the owner chat; never touch the real gallery or
    // start its GPU worker from the unit-test process.
    memeGalleryEnabled: false,
    autoMemeRecallEnabled: false,
    ...options.config,
  }
  for (const [key, fallback] of Object.entries(VOLATILE_DEFAULTS)) {
    if (!(key in raw)) raw[key] = volatile(fallback)
  }
  const entry = {}
  const services = Object.assign({}, options.services)
  services.configEditor = {
    async edit(givenEntry, change) {
      if (givenEntry !== entry) throw new Error('edit received the wrong entry')
      const current = {}
      for (const key of Object.keys(VOLATILE_DEFAULTS)) current[key] = raw[key].get()
      const next = change(current)
      for (const key of Object.keys(VOLATILE_DEFAULTS)) {
        if (typeof next[key] === 'string') raw[key].set(next[key])
      }
    },
  }
  const listeners = new Map()
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    fiber: { entry },
    get(name) {
      if (name === 'configEditor') return services.configEditor
      return services[name]
    },
    on(name, handler) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(handler)
      return () => listeners.get(name)?.delete(handler)
    },
  }
  // Real Cordis contexts expose services both through ctx.get() and as
  // ctx.<service>; the session-start path uses ctx.sessionController directly.
  Object.assign(ctx, services)
  const runtime = new QQSupervisorRuntime(ctx, raw)
  runtime.sessionId = 'supervisor-test'
  installFakeDomain(runtime)
  return {
    runtime,
    raw,
    ctx,
    emit(name, payload) {
      for (const handler of [...(listeners.get(name) ?? [])]) handler(payload)
    },
  }
}

/** Minimal live Agent/Context shape needed by the supervisor attach helpers. */
function makeSupervisorAgent(id, cwd) {
  return {
    id,
    status: 'idle',
    session: { id, header: { id, cwd } },
    ctx: {
      effect(run) { return run() },
      tools: {
        register: () => () => {},
        getAll: () => [],
      },
      systemPrompt: {
        getSectionOrder: () => 0,
        section: () => () => {},
      },
    },
    model: { select() {} },
  }
}

/**
 * A small stand-in for DSH's Session controller + Workspace registry. It
 * models the 0.4 ownership rules: records carry defaultEnvironmentId (no
 * path/status), environments.mainDirectory resolves it synchronously,
 * resolveBySession answers per-session ownership, findByMainDirectory lists
 * every registration for a directory, and attachSession does not validate
 * cwd — a session owned by another workspace rejects with
 * WORKSPACE_SESSION_OWNED while this workspace's own members re-attach
 * idempotently. A workspace move still needs a new Session because ownership
 * is fixed at attach time, not because of a cwd check.
 */
function makeSessionWorkspaceServices(first) {
  const realFirst = path.resolve(first)
  const workspaces = new Map()
  const sessions = new Map()
  const owners = new Map()
  const createdRequests = []
  const promptCalls = []
  const archivedSessionIds = []
  const archiveCalls = []
  const oldAgent = makeSupervisorAgent('supervisor-test', realFirst)
  sessions.set(oldAgent.id, oldAgent)
  let environmentSeq = 0
  const mainDirectories = new Map()
  const makeWorkspace = (id, dir, title, createdAt) => {
    const environmentId = `env-${++environmentSeq}`
    mainDirectories.set(environmentId, dir)
    const workspace = {
      id,
      title,
      createdAt,
      defaultEnvironmentId: environmentId,
      sessionIds: [],
      async setTitle(next) { this.title = next },
      async attachSession(sessionId) {
        if (this.sessionIds.includes(sessionId)) return
        const owner = owners.get(sessionId)
        if (owner !== undefined && owner !== workspace) {
          const error = new Error(`session ${sessionId} is owned by workspace ${owner.id}`)
          error.code = 'WORKSPACE_SESSION_OWNED'
          throw error
        }
        this.sessionIds.unshift(sessionId)
        owners.set(sessionId, workspace)
      },
    }
    return workspace
  }
  const oldWorkspace = makeWorkspace('workspace-first', realFirst, 'QQ 总控', '2026-01-01T00:00:00.000Z')
  oldWorkspace.sessionIds.push(oldAgent.id)
  owners.set(oldAgent.id, oldWorkspace)
  workspaces.set(realFirst, oldWorkspace)
  // 0.4 allows several registrations per main directory; keep every record
  // in registration order so resolveByPath can return the first one.
  const registrations = [oldWorkspace]
  const registry = {
    archivedSessionIds,
    environments: {
      mainDirectory(environmentId) { return mainDirectories.get(environmentId) },
    },
    resolveBySession(sessionId) { return owners.get(sessionId) },
    findByMainDirectory(dir) {
      return registrations.filter(workspace => registry.environments.mainDirectory(workspace.defaultEnvironmentId) === dir)
    },
    async archiveSession(sessionId, options) {
      archiveCalls.push({ sessionId, options })
      if (!archivedSessionIds.includes(sessionId)) archivedSessionIds.push(sessionId)
    },
    async resolveByPath(cwd) {
      return registrations.find(workspace => registry.environments.mainDirectory(workspace.defaultEnvironmentId) === cwd)
    },
    async create(cwd, title) {
      const existing = registrations.find(workspace => registry.environments.mainDirectory(workspace.defaultEnvironmentId) === cwd)
      if (existing !== undefined) return existing
      const workspace = makeWorkspace(`workspace-${registrations.length + 1}`, cwd, title, new Date().toISOString())
      registrations.unshift(workspace)
      workspaces.set(cwd, workspace)
      return workspace
    },
  }
  const sessionController = {
    async create(request) {
      createdRequests.push(request)
      // The Host generates the session id when the request omits it; the fake
      // must do the same or every created session collides on "undefined".
      const id = request.sessionId !== undefined ? String(request.sessionId) : `session-created-${createdRequests.length}`
      const agent = makeSupervisorAgent(id, request.cwd)
      sessions.set(agent.id, agent)
      return { sessionId: agent.id, agentPreset: request.agentPreset }
    },
    async resolveAgent(sessionId) {
      const agent = sessions.get(sessionId)
      return agent === undefined ? { error: { code: 'session/not-found' } } : { agent }
    },
    async rename() {},
    async prompt(request) {
      promptCalls.push(request)
      return { accepted: true }
    },
  }
  return {
    services: {
      workspaceRegistry: registry,
      agents: { get: sessionId => sessions.get(sessionId) },
      sessionController,
    },
    workspaces,
    registrations,
    owners,
    sessions,
    createdRequests,
    promptCalls,
    archivedSessionIds,
    archiveCalls,
    oldAgent,
    oldWorkspace,
  }
}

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

test('workspace relative paths reject escapes and absolute spellings', () => {
  assert.equal(normalizeWorkspaceRelativePath('notes\\todo.md'), 'notes/todo.md')
  assert.equal(normalizeWorkspaceRelativePath('资料/说明.md'), '资料/说明.md')
  for (const bad of ['', '/etc/passwd', 'C:\\Windows\\win.ini', 'C:relative', '../outside', 'a/../../b', 'a//b', './a', 'a/\0b']) {
    assert.throws(() => normalizeWorkspaceRelativePath(bad), error => error.code === 'WORKSPACE_INVALID_PATH', bad)
  }
})

test('workspace files list, read, create and update with revision checks', async () => {
  await withTempDir(async dir => {
    await fs.mkdir(path.join(dir, 'nested'), { recursive: true })
    await fs.writeFile(path.join(dir, 'a.txt'), 'hello 世界', 'utf8')
    await fs.writeFile(path.join(dir, 'binary.dat'), Buffer.from([1, 0, 2, 3]))
    await fs.writeFile(path.join(dir, 'nested', 'note.md'), 'note', 'utf8')

    const listing = await listWorkspaceFiles(dir, { maxEditableBytes: 4 })
    assert.deepEqual(listing.files.map(file => file.path), ['a.txt', 'binary.dat', 'nested/note.md'])
    assert.equal(listing.files.find(file => file.path === 'a.txt').editable, false)
    assert.equal(listing.files.find(file => file.path === 'a.txt').reason, 'too-large')
    assert.equal(listing.files.find(file => file.path === 'binary.dat').reason, 'binary')
    assert.equal(listing.files.find(file => file.path === 'nested/note.md').editable, true)

    const first = await readWorkspaceFile(dir, 'a.txt')
    assert.equal(first.content, 'hello 世界')
    assert.equal(first.bytes, Buffer.byteLength('hello 世界'))
    await assert.rejects(readWorkspaceFile(dir, 'binary.dat'), error => error.code === 'WORKSPACE_FILE_BINARY')
    await assert.rejects(readWorkspaceFile(dir, 'missing.txt'), error => error.code === 'WORKSPACE_FILE_NOT_FOUND')
    await assert.rejects(readWorkspaceFile(dir, 'a.txt', { maxBytes: 2 }), error => error.code === 'WORKSPACE_FILE_TOO_LARGE')

    const updated = await writeWorkspaceFile(dir, 'a.txt', 'changed', first.revision)
    assert.equal(updated.content, 'changed')
    assert.notEqual(updated.revision, first.revision)
    assert.equal(await fs.readFile(path.join(dir, 'a.txt'), 'utf8'), 'changed')
    await assert.rejects(
      writeWorkspaceFile(dir, 'a.txt', 'stale edit', first.revision),
      error => error.code === 'WORKSPACE_CONFLICT' && error.currentRevision === updated.revision,
    )
    assert.equal(await fs.readFile(path.join(dir, 'a.txt'), 'utf8'), 'changed')

    const created = await writeWorkspaceFile(dir, 'new/deep/file.md', 'created', null)
    assert.equal(created.path, 'new/deep/file.md')
    assert.equal(await fs.readFile(path.join(dir, 'new', 'deep', 'file.md'), 'utf8'), 'created')
    await assert.rejects(
      writeWorkspaceFile(dir, 'new/deep/file.md', 'overwrite', null),
      error => error.code === 'WORKSPACE_CONFLICT',
    )
    await assert.rejects(
      writeWorkspaceFile(dir, '../escape.txt', 'nope', null),
      error => error.code === 'WORKSPACE_INVALID_PATH',
    )
    await assert.rejects(
      writeWorkspaceFile(dir, 'new.txt', 'x'.repeat(8), null, { maxBytes: 4 }),
      error => error.code === 'WORKSPACE_FILE_TOO_LARGE',
    )
    assert.equal((await fs.stat(path.join(dir, 'nested', 'note.md'))).isFile(), true)
  })
})

test('the workspace API keeps memory live and writes PERSONA.md back into the active slot', async () => {
  await withTempDir(async dir => {
    await fs.writeFile(path.join(dir, 'MEMORY.md'), '# old memory\n', 'utf8')
    const { runtime, raw } = makeRuntime(dir, { config: { personaPreset: volatile('whale-live') } })
    await runtime.syncPersonaMirror(true)

    const state = await runtime.workspaceState()
    assert.equal(state.root, dir)
    assert.equal(state.files[0].path, 'MEMORY.md')
    assert.equal(state.files[1].path, 'PERSONA.md')

    const memory = await runtime.workspaceReadFile('MEMORY.md')
    assert.equal(memory.kind, 'memory')
    assert.match(memory.content, /old memory/)
    const savedMemory = await runtime.workspaceWriteFile({
      path: 'MEMORY.md', content: '# new memory\n', expectedRevision: memory.revision,
    })
    assert.equal(savedMemory.kind, 'memory')
    assert.equal(savedMemory.refreshed, true)
    assert.equal(runtime.memoryText, '# new memory\n')
    assert.equal(await fs.readFile(path.join(dir, 'MEMORY.md'), 'utf8'), '# new memory\n')
    await assert.rejects(
      runtime.workspaceWriteFile({ path: 'MEMORY.md', content: 'stale', expectedRevision: memory.revision }),
      error => error.code === 'WORKSPACE_CONFLICT',
    )

    const persona = await runtime.workspaceReadFile('PERSONA.md')
    assert.equal(persona.kind, 'persona')
    const savedPersona = await runtime.workspaceWriteFile({
      path: 'PERSONA.md', content: '新的人格设定\n', expectedRevision: persona.revision,
    })
    assert.equal(savedPersona.kind, 'persona')
    assert.equal(savedPersona.applied, true)
    assert.equal(savedPersona.preset, 'whale-live')
    assert.equal(raw.personaPreset.get(), 'whale-live')
    assert.equal(raw.personaWhaleLivePrompt.get(), '新的人格设定')
    assert.equal(runtime.personaPromptText(), '新的人格设定')
    assert.equal(await fs.readFile(path.join(dir, 'PERSONA.md'), 'utf8'), '新的人格设定\n')
    await assert.rejects(
      runtime.workspaceWriteFile({ path: 'PERSONA.md', content: '   ', expectedRevision: savedPersona.revision }),
      error => error.code === 'WORKSPACE_INVALID_CONTENT',
    )

    const note = await runtime.workspaceWriteFile({ path: 'notes/todo.md', content: 'do it\n', expectedRevision: null })
    assert.equal(note.kind, 'file')
    assert.equal(await fs.readFile(path.join(dir, 'notes', 'todo.md'), 'utf8'), 'do it\n')
    await assert.rejects(runtime.workspaceReadFile('binary.png'), error => error.code === 'WORKSPACE_FILE_NOT_FOUND')
  })
})

test('relocateWorkspaceFromSettings migrates plugin files and activates a new session in the target workspace', async () => {
  await withTempDir(async dir => {
    const first = path.join(dir, 'first')
    const second = path.join(dir, 'second')
    await fs.mkdir(first, { recursive: true })
    await fs.mkdir(second, { recursive: true })
    await fs.writeFile(path.join(first, 'MEMORY.md'), 'memory to move', 'utf8')
    await fs.mkdir(path.join(first, '.qq-stickers'), { recursive: true })
    await fs.writeFile(path.join(first, '.qq-stickers', 'cat.png'), Buffer.from('cat'))
    const realFirst = await fs.realpath(first)
    const realSecond = await fs.realpath(second)
    const env = makeSessionWorkspaceServices(realFirst)
    const { runtime } = makeRuntime(realFirst, { services: env.services })

    env.oldAgent.status = 'running'
    await assert.rejects(
      runtime.relocateWorkspaceFromSettings(realSecond),
      error => error.code === 'WORKSPACE_BUSY',
    )
    assert.equal(runtime.workspaceRoot, realFirst)
    env.oldAgent.status = 'idle'

    const result = await runtime.relocateWorkspaceFromSettings(realSecond)
    assert.equal(result.sessionRebound, true)
    assert.equal(result.previousSessionId, 'supervisor-test')
    assert.notEqual(result.sessionId, 'supervisor-test')
    assert.equal(runtime.sessionId, result.sessionId)
    assert.equal(result.cwd, realSecond)
    assert.equal(result.root, realSecond)
    assert.equal(result.migration.to, realSecond)
    assert.equal(runtime.workspaceRoot, realSecond)
    assert.equal(await fs.readFile(path.join(second, 'MEMORY.md'), 'utf8'), 'memory to move')
    assert.equal(await fs.readFile(path.join(second, '.qq-stickers', 'cat.png'), 'utf8'), 'cat')
    const newAgent = env.sessions.get(result.sessionId)
    assert.equal(newAgent.session.header.cwd, realSecond)
    assert.deepEqual(env.createdRequests.map(request => request.cwd), [realSecond])
    assert.deepEqual(env.workspaces.get(realSecond).sessionIds, [result.sessionId])
    assert.deepEqual(env.oldWorkspace.sessionIds, ['supervisor-test'])
    assert.equal(runtime.domain.table('meta').get(META_KEY).supervisorSessionId, result.sessionId)
    assert.equal(runtime.attachments.has(newAgent), true)
    assert.deepEqual(env.archivedSessionIds, [], 'a blank fallback does not archive the un-copied source history')

    const reused = await runtime.relocateWorkspaceFromSettings(realSecond)
    assert.equal(reused.reused, true)
    assert.equal(reused.sessionId, result.sessionId)
    assert.equal(env.createdRequests.length, 1)

    runtime.abort = new AbortController()
    await runtime.domain.table('inbox').put(INBOX_KEY, {
      items: [{ id: 'route-after-switch', kind: 'immediate', text: 'route after switch', createdAt: Date.now() }],
    })
    runtime.schedulePump()
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.deepEqual(env.promptCalls.map(request => request.sessionId), [result.sessionId])
    assert.equal(runtime.domain.table('inbox').get(INBOX_KEY).items.length, 0)

    await assert.rejects(
      runtime.relocateWorkspaceFromSettings(path.join(dir, 'missing')),
      error => error.code === 'WORKSPACE_DIRECTORY_NOT_FOUND',
    )
    await assert.rejects(runtime.relocateWorkspaceFromSettings('   '), error => error.code === 'WORKSPACE_INVALID_PATH')
  })
})

test('qq_workspace creates a genuinely new empty workspace without moving the supervisor', async () => {
  await withTempDir(async dir => {
    const first = path.join(dir, 'first')
    await fs.mkdir(first, { recursive: true })
    await fs.writeFile(path.join(first, 'MEMORY.md'), 'supervisor memory', 'utf8')
    await fs.mkdir(path.join(first, '.qq-stickers'), { recursive: true })
    await fs.writeFile(path.join(first, '.qq-stickers', 'cat.png'), Buffer.from('cat'))
    const realFirst = await fs.realpath(first)
    const target = path.join(dir, 'new-parent', '小鱼的窝')
    const env = makeSessionWorkspaceServices(realFirst)
    const { runtime } = makeRuntime(realFirst, { services: env.services })
    env.oldAgent.status = 'running'
    const tool = buildTools(runtime).find(candidate => candidate.name === 'qq_workspace')
    assert.ok(tool)
    assert.equal((await tool.execute({}, { agent: env.oldAgent })).root, realFirst)

    const result = await tool.execute({ path: target }, { agent: env.oldAgent, signal: new AbortController().signal })
    const realTarget = await fs.realpath(target)
    assert.equal((await fs.stat(target)).isDirectory(), true)
    assert.equal(result.state, 'created')
    assert.equal(result.created, true)
    assert.equal(result.workspaceCreated, true)
    assert.equal(result.createdDirectory, true)
    assert.equal(result.title, '小鱼的窝')
    assert.equal(result.path, realTarget)
    assert.equal(result.workspaceId, env.workspaces.get(realTarget).id)
    assert.equal(result.supervisorWorkspaceRoot, realFirst)
    assert.equal(result.supervisorSessionId, 'supervisor-test')
    assert.equal(env.workspaces.get(realTarget).title, '小鱼的窝')
    assert.deepEqual(env.workspaces.get(realTarget).sessionIds, [], 'the new workspace starts empty')
    assert.deepEqual(env.oldWorkspace.sessionIds, ['supervisor-test'], 'the old workspace keeps the supervisor')
    assert.equal(runtime.workspaceRoot, realFirst, 'the supervisor stays in its original workspace')
    assert.equal(runtime.sessionId, 'supervisor-test')
    assert.equal(env.createdRequests.length, 0)
    assert.equal(env.archivedSessionIds.length, 0)
    assert.equal(await fs.readFile(path.join(first, 'MEMORY.md'), 'utf8'), 'supervisor memory')
    assert.deepEqual(await fs.readdir(target), [], 'the new workspace directory is fresh and empty')

    const namedTarget = path.join(dir, '学习角')
    const named = await tool.execute({ path: namedTarget, title: '学习角 2026' }, { agent: env.oldAgent })
    const realNamed = await fs.realpath(namedTarget)
    assert.equal(named.state, 'created')
    assert.equal(named.title, '学习角 2026')
    assert.equal(env.workspaces.get(realNamed).title, '学习角 2026')
    assert.equal(runtime.workspaceRoot, realFirst)
  })
})

test('qq_workspace refuses existing workspaces and cannot rename the current one', async () => {
  await withTempDir(async dir => {
    const first = await fs.realpath(dir)
    const env = makeSessionWorkspaceServices(first)
    const { runtime } = makeRuntime(first, { services: env.services })
    const tool = buildTools(runtime).find(candidate => candidate.name === 'qq_workspace')
    const workspaceCount = env.workspaces.size

    await assert.rejects(
      tool.execute({ path: first }, { agent: env.oldAgent }),
      error => error.code === 'WORKSPACE_ALREADY_EXISTS',
    )
    await assert.rejects(
      tool.execute({ title: '小鱼的窝' }, { agent: env.oldAgent }),
      /path is required when creating a new workspace/,
    )
    assert.equal(env.workspaces.size, workspaceCount)
    assert.equal(env.oldWorkspace.title, 'QQ 总控')
    assert.equal(runtime.workspaceRoot, first)
    assert.equal(runtime.sessionId, 'supervisor-test')
    assert.deepEqual(env.oldWorkspace.sessionIds, ['supervisor-test'])
  })
})

test('dsh_sessions create attaches its new session to the workspace for its cwd', async () => {
  await withTempDir(async dir => {
    const first = await fs.realpath(dir)
    const second = path.join(dir, 'new-chat-workspace')
    await fs.mkdir(second, { recursive: true })
    const realSecond = await fs.realpath(second)
    const env = makeSessionWorkspaceServices(first)
    const { runtime } = makeRuntime(first, { services: env.services })
    const tool = buildTools(runtime).find(candidate => candidate.name === 'dsh_sessions')
    const exec = { agent: env.oldAgent, signal: new AbortController().signal }

    const inExisting = await tool.execute({
      action: 'create', cwd: first, agent_preset: 'chat', title: '工作区联调测试',
    }, exec)
    assert.equal(inExisting.workspaceId, 'workspace-first')
    assert.equal(inExisting.workspaceTitle, 'QQ 总控')
    assert.equal(inExisting.title, '工作区联调测试')
    assert.equal(inExisting.workspaceError, undefined)
    assert.ok(env.oldWorkspace.sessionIds.includes(inExisting.sessionId))

    const inNew = await tool.execute({
      action: 'create', cwd: realSecond, agent_preset: 'chat', title: '新工作区里的会话',
    }, exec)
    assert.equal(inNew.workspaceTitle, 'new-chat-workspace')
    assert.equal(inNew.workspaceError, undefined)
    assert.deepEqual(env.workspaces.get(realSecond).sessionIds, [inNew.sessionId])
    assert.equal(env.workspaces.get(realSecond).title, 'new-chat-workspace')
  })
})

test('relocating to the same directory repairs a missing workspace binding with a new session', async () => {
  await withTempDir(async dir => {
    const first = await fs.realpath(dir)
    const env = makeSessionWorkspaceServices(first)
    // Simulate the state left by workspace migration through the old code:
    // files and workingDirectory are here, but the workspace accounts no session.
    env.oldWorkspace.sessionIds = []
    env.owners.delete('supervisor-test')
    const { runtime } = makeRuntime(first, { services: env.services })
    const result = await runtime.relocateWorkspaceFromSettings(first)
    assert.equal(result.sessionRebound, true)
    assert.equal(result.migration, undefined)
    assert.notEqual(result.sessionId, 'supervisor-test')
    assert.equal(runtime.sessionId, result.sessionId)
    assert.deepEqual(env.createdRequests.map(request => request.cwd), [first])
    assert.deepEqual(env.oldWorkspace.sessionIds, [result.sessionId])
  })
})

test('same-directory relocation reuses the session when a second registration for the directory owns it', async () => {
  await withTempDir(async dir => {
    const first = await fs.realpath(dir)
    const env = makeSessionWorkspaceServices(first)
    // 0.4: several workspaces may share one main directory. resolveByPath
    // returns the first registration, whose account does NOT contain the
    // supervisor; ownership must still be found through resolveBySession.
    const secondRegistration = await env.services.workspaceRegistry.create(first, '同目录的第二个工作区')
    assert.equal(secondRegistration, env.oldWorkspace, 'create reuses the first registration for the same directory')
    const extra = {
      id: 'workspace-extra',
      title: '同目录的第二个工作区',
      defaultEnvironmentId: 'env-extra',
      sessionIds: ['supervisor-test'],
      async attachSession() {},
    }
    env.registrations.push(extra)
    env.owners.set('supervisor-test', extra)
    env.oldWorkspace.sessionIds = []
    const registry = env.services.workspaceRegistry
    const baseMainDirectory = registry.environments.mainDirectory
    registry.environments.mainDirectory = environmentId => environmentId === 'env-extra' ? first : baseMainDirectory(environmentId)
    const { runtime } = makeRuntime(first, { services: env.services })
    const result = await runtime.relocateWorkspaceFromSettings(first)
    assert.equal(result.reused, true, 'resolveBySession finds the owning registration even when resolveByPath misses it')
    assert.equal(result.sessionId, 'supervisor-test')
    assert.equal(env.createdRequests.length, 0)
    const status = await runtime.workspaceStatus()
    assert.equal(status.workspaceId, 'workspace-extra', 'workspaceStatus prefers the session\'s own workspace account')
    assert.equal(status.title, '同目录的第二个工作区')
  })
})

test('qq_workspace rejects a directory that already has any registration, not just the first', async () => {
  await withTempDir(async dir => {
    const first = path.join(dir, 'first')
    const shared = path.join(dir, 'shared')
    await fs.mkdir(first, { recursive: true })
    await fs.mkdir(shared, { recursive: true })
    const realFirst = await fs.realpath(first)
    const realShared = await fs.realpath(shared)
    const env = makeSessionWorkspaceServices(realFirst)
    const { runtime } = makeRuntime(realFirst, { services: env.services })
    const tool = buildTools(runtime).find(candidate => candidate.name === 'qq_workspace')
    // Register two workspaces for one directory directly through the fake
    // registry internals (0.4 permits this even though create() reuses).
    const registry = env.services.workspaceRegistry
    const firstRegistration = await registry.create(realShared, '共享目录甲')
    const extra = {
      id: 'workspace-shared-2',
      title: '共享目录乙',
      defaultEnvironmentId: 'env-shared-2',
      sessionIds: [],
      async attachSession() {},
    }
    env.registrations.push(extra)
    const baseMainDirectory = registry.environments.mainDirectory
    registry.environments.mainDirectory = environmentId => environmentId === 'env-shared-2' ? realShared : baseMainDirectory(environmentId)
    assert.equal(registry.findByMainDirectory(realShared).length, 2)
    await assert.rejects(
      tool.execute({ path: realShared }, { agent: env.oldAgent }),
      error => error.code === 'WORKSPACE_ALREADY_EXISTS'
        && /已有一个从该目录启动的 DSH workspace/.test(error.message)
        && error.workspaceId === firstRegistration.id,
    )
    assert.equal(registry.findByMainDirectory(realShared).length, 2, 'nothing was renamed, reused or replaced')
  })
})

test('relocating copies the previous supervisor history into a session at the target cwd', async () => {
  await withTempDir(async dir => {
    const first = path.join(dir, 'first')
    const second = path.join(dir, 'second')
    await fs.mkdir(first, { recursive: true })
    await fs.mkdir(second, { recursive: true })
    const realFirst = await fs.realpath(first)
    const realSecond = await fs.realpath(second)
    const env = makeSessionWorkspaceServices(realFirst)
    let forkedChildId
    let forkCalls = 0
    let setupCalls = 0
    let released = 0
    let disposedHandles = 0
    const readRanges = []
    env.archivedSessionIds.push('already-archived')
    // 0.4 cold observation: persistedEventCount marks the stored prefix; the
    // deprecated events array also contains an in-memory interrupted-turn
    // closer (seq 2) that must never become a fork boundary.
    const storedEvents = [
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'turn/end', seq: 1, time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    const sessionQuery = {
      async observeSession(sessionId) {
        assert.equal(sessionId, 'supervisor-test')
        return {
          header: { id: sessionId, agentPreset: 'qq-supervisor', cwd: realFirst },
          persistedEventCount: 2,
          cursor: 2,
          events: [
            ...storedEvents,
            { type: 'turn/end', seq: 2, time: 3, data: { turn: 2, reason: { kind: 'interrupted' } } },
          ],
          data: {
            async readEvents(from, to) {
              readRanges.push([from, to])
              return storedEvents.slice(from, to)
            },
            async fork(childId, options) {
              forkCalls += 1
              forkedChildId = childId
              assert.equal(options.at, 1)
              assert.equal(options.meta.cwd, realSecond)
              assert.equal(options.meta.agentPreset, 'qq-supervisor')
              return { childId, meta: options.meta }
            },
          },
          [Symbol.dispose]() { released += 1 },
        }
      },
      async listSessions() {
        return [
          { header: { id: 'supervisor-test', agentPreset: 'qq-supervisor' } },
          { header: { id: 'older-session', agentPreset: 'qq-supervisor' } },
          { header: { id: 'already-archived', agentPreset: 'qq-supervisor' } },
          { header: { id: 'unrelated-agent', agentPreset: 'standard' } },
        ]
      },
    }
    env.services.sessionController.agents = {
      async composeAgent(presetId) {
        assert.equal(presetId, 'qq-supervisor')
        return {
          agentPreset: presetId,
          async setup() { setupCalls += 1 },
        }
      },
    }
    env.services.agents.createFromData = async (data, options) => {
      assert.equal(options.mode, undefined, '0.4 createFromData no longer takes mode')
      assert.deepEqual(Object.keys(options).sort(), ['setup'], 'options carry only agentOptions/setup')
      const agent = makeSupervisorAgent(data.childId, data.meta.cwd)
      env.sessions.set(agent.id, agent)
      await options.setup?.(agent.ctx, agent)
      return { agent, async dispose() { disposedHandles += 1 } }
    }
    const { runtime } = makeRuntime(realFirst, { services: { ...env.services, sessionQuery } })
    const result = await runtime.relocateWorkspaceFromSettings(realSecond)
    assert.equal(result.historyCopied, true)
    assert.equal(result.sessionId, forkedChildId)
    assert.equal(runtime.sessionId, forkedChildId)
    assert.equal(forkCalls, 1)
    assert.equal(setupCalls, 1)
    assert.equal(released, 1)
    assert.deepEqual(readRanges, [[0, 2]], 'only the stored prefix is read; the synthetic closer is excluded')
    assert.equal(disposedHandles, 0, 'the createFromData handle owns the adopted agent and must not be disposed')
    assert.equal(env.createdRequests.length, 0)
    const forked = env.sessions.get(result.sessionId)
    assert.equal(forked.session.header.cwd, realSecond)
    assert.deepEqual(env.workspaces.get(realSecond).sessionIds, [result.sessionId])
    assert.equal(runtime.attachments.has(forked), true)
    assert.equal(runtime.domain.table('meta').get(META_KEY).supervisorSessionId, result.sessionId)
    assert.deepEqual(result.archivedSessions.slice().sort(), ['older-session', 'supervisor-test'])
    assert.deepEqual(env.archivedSessionIds.slice().sort(), ['already-archived', 'older-session', 'supervisor-test'])
    assert.equal(env.archiveCalls.length, 2)
    assert.equal(env.archiveCalls.every(call => call.options?.stopActivity === true), true)
  })
})

test('qq_cd keeps the same supervisor session and does not attempt to rehome it', async () => {
  await withTempDir(async dir => {
    const first = path.join(dir, 'first')
    const second = path.join(dir, 'second')
    await fs.mkdir(first, { recursive: true })
    await fs.mkdir(second, { recursive: true })
    await fs.writeFile(path.join(first, 'MEMORY.md'), 'memory to move', 'utf8')
    const realFirst = await fs.realpath(first)
    const realSecond = await fs.realpath(second)
    const env = makeSessionWorkspaceServices(realFirst)
    let current = realFirst
    const workingDirectory = {
      get: () => current,
      async set(agent, target) {
        assert.equal(agent, env.oldAgent)
        current = path.resolve(target)
        return current
      },
    }
    const { runtime } = makeRuntime(realFirst, {
      services: { ...env.services, workingDirectory },
    })
    const result = await runtime.changeWorkingDirectory(env.oldAgent, realSecond)
    assert.equal(result.cwd, realSecond)
    assert.equal(runtime.sessionId, 'supervisor-test')
    assert.equal(env.createdRequests.length, 0)
    assert.equal(env.workspaces.get(realSecond), undefined)
    assert.equal(await fs.readFile(path.join(second, 'MEMORY.md'), 'utf8'), 'memory to move')
  })
})

test('an addressed wakeup cancels a running supervisor turn and then steers the new message', async () => {
  await withTempDir(async dir => {
    const root = await fs.realpath(dir)
    const env = makeSessionWorkspaceServices(root)
    const events = []
    env.oldAgent.status = 'running'
    env.services.sessionController.cancel = async (request) => {
      events.push(['cancel', request.sessionId])
      env.oldAgent.status = 'idle'
      return { accepted: true }
    }
    const prompt = env.services.sessionController.prompt.bind(env.services.sessionController)
    env.services.sessionController.prompt = async (request) => {
      events.push(['prompt', request.sessionId, request.mode, request.content?.[0]?.text])
      return await prompt(request)
    }
    const { runtime } = makeRuntime(root, { services: env.services })
    runtime.abort = new AbortController()
    const qqWakeup = `<qq-message chat="private:${OWNER_QQ}" sender_id="${OWNER_QQ}" addressed="true">new wakeup</qq-message>`
    await runtime.domain.table('inbox').put(INBOX_KEY, {
      items: [{ id: 'wakeup-1', kind: 'immediate', interrupt: true, text: qqWakeup, createdAt: Date.now() }],
    })
    runtime.schedulePump()
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.deepEqual(events, [
      ['cancel', 'supervisor-test'],
      ['prompt', 'supervisor-test', 'steer', qqWakeup],
    ])
    assert.equal(runtime.domain.table('inbox').get(INBOX_KEY).items.length, 0)
    assert.equal(runtime.currentInboundText, qqWakeup)

    events.length = 0
    env.oldAgent.status = 'running'
    await runtime.domain.table('inbox').put(INBOX_KEY, {
      items: [{ id: 'notice-1', kind: 'immediate', interrupt: false, text: 'approval notice', createdAt: Date.now() }],
    })
    runtime.schedulePump()
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.deepEqual(events, [['prompt', 'supervisor-test', 'steer', 'approval notice']])
    assert.equal(runtime.currentInboundText, qqWakeup, 'a steered system notice does not erase the running owner envelope')

    events.length = 0
    env.oldAgent.status = 'idle'
    await runtime.domain.table('inbox').put(INBOX_KEY, {
      items: [{ id: 'notice-2', kind: 'immediate', interrupt: false, text: 'session completion notice', createdAt: Date.now() }],
    })
    runtime.schedulePump()
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.deepEqual(events, [['prompt', 'supervisor-test', 'steer', 'session completion notice']])
    assert.equal(runtime.currentInboundText, 'session completion notice', 'a notice that starts a turn is non-owner for privileged QQ tools')
  })
})

test('the workspace HTTP route is owner-only and maps validation and conflicts to JSON errors', async () => {
  await withTempDir(async dir => {
    await fs.writeFile(path.join(dir, 'MEMORY.md'), 'hello', 'utf8')
    const { runtime } = makeRuntime(dir)
    const handler = createWorkspaceHandler(runtime)
    const server = ownerServer(handler)
    await withHttpServer(server, async base => {
      const stateResponse = await fetch(`${base}${WORKSPACE_ROUTE_PREFIX}/state`)
      assert.equal(stateResponse.status, 200)
      const state = await stateResponse.json()
      assert.equal(state.ok, true)
      assert.equal(state.files[0].path, 'MEMORY.md')

      const fileResponse = await fetch(`${base}${WORKSPACE_ROUTE_PREFIX}/file?path=MEMORY.md`)
      const file = await fileResponse.json()
      assert.equal(file.ok, true)
      assert.equal(file.kind, 'memory')
      assert.equal(file.content, 'hello')

      const saveResponse = await fetch(`${base}${WORKSPACE_ROUTE_PREFIX}/file`, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ path: 'MEMORY.md', content: 'updated', expectedRevision: file.revision }),
      })
      assert.equal(saveResponse.status, 200)
      const saved = await saveResponse.json()
      assert.equal(saved.content, 'updated')
      assert.equal(await fs.readFile(path.join(dir, 'MEMORY.md'), 'utf8'), 'updated')

      const conflictResponse = await fetch(`${base}${WORKSPACE_ROUTE_PREFIX}/file`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: 'MEMORY.md', content: 'stale', expectedRevision: file.revision }),
      })
      assert.equal(conflictResponse.status, 409)
      const conflict = await conflictResponse.json()
      assert.equal(conflict.ok, false)
      assert.equal(conflict.error.code, 'WORKSPACE_CONFLICT')

      const mediaTypeResponse = await fetch(`${base}${WORKSPACE_ROUTE_PREFIX}/file`, {
        method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}',
      })
      assert.equal(mediaTypeResponse.status, 415)

      const badBodyResponse = await fetch(`${base}${WORKSPACE_ROUTE_PREFIX}/file`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: 'not json',
      })
      assert.equal(badBodyResponse.status, 400)
      assert.equal((await badBodyResponse.json()).error.code, 'BAD_REQUEST')

      const missingPathResponse = await fetch(`${base}${WORKSPACE_ROUTE_PREFIX}/file?path=nope.txt`)
      assert.equal(missingPathResponse.status, 404)
      assert.equal((await missingPathResponse.json()).error.code, 'WORKSPACE_FILE_NOT_FOUND')
    })

    const forbiddenServer = ownerServer(handler, { principal: { kind: 'guest' } })
    await withHttpServer(forbiddenServer, async base => {
      const response = await fetch(`${base}${WORKSPACE_ROUTE_PREFIX}/state`)
      assert.equal(response.status, 403)
      assert.equal((await response.json()).error.code, 'FORBIDDEN')
    })
  })
})

test('editor limits and configured workspace defaults are resolved', () => {
  const config = resolveConfig({})
  assert.equal(config.memoryFile, 'MEMORY.md')
  assert.equal(config.personaFile, 'PERSONA.md')
  assert.equal(config.mediaDir, '.qq-media')
  assert.equal(config.stickerDir, '.qq-stickers')
  assert.equal(config.memoryMaxBytes, 262_144)
  assert.equal(config.personaMaxBytes, 65_536)
  assert.equal(config.cwd, path.join(os.homedir(), 'Q-dsh-workspace'))
})
