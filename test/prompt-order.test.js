import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  QQ_OPERATING_PROMPT_ORDER,
  QQ_PERSONA_PREFIX_ORDER,
  QQSupervisorRuntime,
} from '../src/runtime.js'
import { META_KEY } from '../src/state.js'
import { OPERATING_PROMPT_V1 } from '../src/operating-prompt-v1.js'

/** Shape of cordis' Volatile<T> handed to apply() as a Config field. */
function volatile(initial) {
  let value = initial
  return { get: () => value, set: next => { value = next } }
}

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

/** Subset of the DSH SystemPrompt contract needed by the attach path. */
function makePromptRecorder() {
  const sections = []
  const canonicalOrders = {
    HARNESS_IDENTITY: -1000,
    DEPLOYMENT_PERSONA_PREFIX: 0,
  }
  return {
    sections,
    getSectionOrder(name) { return canonicalOrders[name] },
    section(definition) {
      assert.ok(Number.isFinite(definition.order), 'a section must carry a finite order')
      const entry = { ...definition }
      sections.push(entry)
      return () => {
        const index = sections.indexOf(entry)
        if (index >= 0) sections.splice(index, 1)
      }
    },
  }
}

function effectiveByName(sections) {
  // DSH resolves sections by name across scopes: the nearest/latest
  // registration wins, independent of its order.
  const byName = new Map()
  for (const section of sections) byName.set(section.name, section)
  return [...byName.values()]
}

function sortedForAssembly(sections) {
  // DSH SystemPrompt sorts ascending by order, then by section name.
  return [...sections].sort((a, b) => {
    if (a.order !== b.order) return a.order - b.order
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  })
}

test('supervisor persona registers before DSH harness identity; operating and memory-off behavior stay intact', async () => {
  assert.equal(QQ_PERSONA_PREFIX_ORDER, -2000)
  assert.ok(QQ_PERSONA_PREFIX_ORDER < -1000)
  assert.equal(QQ_OPERATING_PROMPT_ORDER, 9000)

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-prompt-order-'))
  const agentId = 'session-prompt-order'
  const prompt = makePromptRecorder()
  const presetFallback = {
    name: 'deployment:persona-prefix',
    order: prompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
    text: '旧的 preset 静态人格回退',
    interpolate: false,
  }
  const harnessIdentity = {
    name: 'harness:identity',
    order: prompt.getSectionOrder('HARNESS_IDENTITY'),
    text: 'You are an AI agent powered by DeepSeek Harness.',
  }
  prompt.sections.push(presetFallback, harnessIdentity)

  const agent = {
    id: agentId,
    status: 'idle',
    session: { id: agentId, header: { id: agentId, cwd: dir } },
    ctx: {
      effect(run) { return run() },
      tools: { register: () => () => {}, getAll: () => [] },
      systemPrompt: prompt,
    },
    model: { select() {} },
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
  const memoryPrompt = volatile('记忆区\n{{memory}}')
  const runtime = new QQSupervisorRuntime(ctx, {
    cwd: dir,
    historyFile: path.join(dir, 'history.sqlite'),
    transport: 'client',
    wsUrl: '',
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    sessionCompletionNotify: false,
    stickerEmbeddingEnabled: false,
    memoryPrompt,
  })

  try {
    await runtime.start()
    assert.equal(runtime.sessionId, agentId)
    assert.equal(runtime.attachments.has(agent), true)

    const personaEntries = prompt.sections.filter(section => section.name === 'deployment:persona-prefix')
    const persona = personaEntries[personaEntries.length - 1]
    assert.equal(personaEntries.length, 2, 'the preset fallback was present and the supervisor registered the override')
    assert.equal(persona.order, QQ_PERSONA_PREFIX_ORDER)
    assert.ok(persona.order < -1000)
    assert.equal(persona.retirement, 'QQ 总控插件已停用，之前的人格提示词不再适用。')
    assert.equal(persona.interpolate, false)

    const operatingEntries = prompt.sections.filter(section => section.name === 'qq-supervisor:operating')
    assert.equal(operatingEntries.length, 1)
    const operating = operatingEntries[0]
    assert.equal(operating.order, 9000)
    assert.equal(operating.retirement, 'QQ 总控插件已停用，其操作规则和总控工具不再适用。')
    assert.equal(operating.interpolate, false)

    assert.equal(prompt.sections.filter(section => section.name === 'harness:identity').length, 1)
    assert.equal(prompt.sections.find(section => section.name === 'harness:identity'), harnessIdentity)
    assert.equal(harnessIdentity.order, -1000)
    assert.equal(harnessIdentity.text, 'You are an AI agent powered by DeepSeek Harness.')

    const effective = effectiveByName(prompt.sections)
    const effectivePersona = effective.find(section => section.name === 'deployment:persona-prefix')
    assert.equal(effectivePersona, persona, 'same-name agent-scope registration still overrides the preset fallback')
    assert.notEqual(effectivePersona, presetFallback)
    assert.equal(effectivePersona.text(), runtime.personaPromptText())

    const ordered = sortedForAssembly(effective)
    assert.equal(ordered[0].name, 'deployment:persona-prefix')
    assert.equal(ordered[1].name, 'harness:identity')
    assert.equal(ordered.findIndex(section => section.name === 'qq-supervisor:operating'), 2)

    runtime.memoryText = '只应在记忆开启时出现的秘密记忆'
    let operatingText = operating.text()
    assert.match(operatingText, /记忆区/)
    assert.match(operatingText, /只应在记忆开启时出现的秘密记忆/)

    memoryPrompt.set('')
    operatingText = operating.text()
    assert.match(operatingText, /每轮核心：QQ、权限与路由/)
    assert.ok(!operatingText.includes('记忆区'))
    assert.ok(!operatingText.includes('只应在记忆开启时出现的秘密记忆'))
    assert.ok(operatingText.length < 4000, 'the assembled operating section is now the concise core, not the old long tail')
    assert.ok(operatingText.length < OPERATING_PROMPT_V1.length / 2)
  } finally {
    await runtime.stop()
    await fs.rm(dir, { recursive: true, force: true })
  }
})
