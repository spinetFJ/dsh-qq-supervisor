import test from 'node:test'
import assert from 'node:assert/strict'

import { CUA_GUIDANCE_V1, CUA_GUIDANCE_V1_META } from '../src/cua-guidance-v1.js'
import { LIVE_TOOL_ORIGINALS_V1 } from '../src/live-tool-originals-v1.js'
import { DEFAULT_OPERATING_PROMPT } from '../src/prompt.js'
import {
  CUA_SECTION_NAME,
  REMOVED_SUPERVISOR_SECTIONS,
  SUPERVISOR_DISABLED_TOOL_NAMES,
  WITHDRAWN_SUPERVISOR_SECTIONS,
  applyToolSurfaceSlimming,
  installSupervisorToolSurfaceOverlay,
  slimSupervisorPromptAssembly,
} from '../src/supervisor-surface.js'
import { openQqToolkit } from '../src/toolkit-content.js'

test('Computer Use is gone from the supervisor toolkit and every-turn prompt', () => {
  // The old frozen source stays as an archival reference only; it is no longer
  // imported by the runtime/toolkit and is not model-visible.
  assert.equal(CUA_GUIDANCE_V1.length, 16542)
  assert.equal(CUA_GUIDANCE_V1_META.chars, 16542)
  assert.equal(CUA_GUIDANCE_V1_META.sha256, '353a3c12e9d450014adf64e5ce60cf75ff58201580d61803ac7af3f9dd47f3c4')

  const root = openQqToolkit('')
  assert.deepEqual(root.categories.map(category => category.name), ['send', 'chat', 'workspace', 'memory', 'dsh', 'tools'])
  assert.ok(!JSON.stringify(root).includes('computer'))
  for (const path of ['computer', 'computer/dsh-cua', 'dsh/computer_use', 'tools/cua_run_code', 'cua_run_code', 'dsh-cua']) {
    const opened = openQqToolkit(path)
    assert.equal(opened.kind, 'error', `${path} must not resolve to a dangling manual or category`)
    assert.equal(opened.code, 'TOOLKIT_UNKNOWN_PATH')
    assert.ok(!JSON.stringify(opened.available).includes('cua'))
  }
  assert.ok(root.categories.flatMap(category => category.entries).every(entry => !/cua|computer_use|dsh-cua/i.test(entry.path)))

  // Neither the root nor any retained category may point at the removed CUA
  // tool/manual. Other toolkit categories remain intact.
  let pages = 1
  for (const category of root.categories) {
    const directory = openQqToolkit(category.name)
    assert.equal(directory.kind, 'directory')
    pages += 1
    for (const entry of category.entries) {
      const manual = openQqToolkit(entry.path)
      assert.equal(manual.kind, 'manual', `${entry.path} still opens`)
      assert.doesNotMatch(manual.manual, /cua_run_code|\bcua\b|Computer Use|computer-use|computer\/dsh-cua|CUA_FORBIDDEN|电脑操作/i, `${entry.path} still mentions disabled Computer Use`)
      pages += 1
    }
  }
  assert.ok(pages > 40, 'all retained toolkit pages are covered')

  assert.ok(!DEFAULT_OPERATING_PROMPT.includes('cua_run_code'))
  assert.ok(!DEFAULT_OPERATING_PROMPT.includes('Computer Use'))
  assert.ok(!DEFAULT_OPERATING_PROMPT.includes('电脑操作'))
  assert.ok(!DEFAULT_OPERATING_PROMPT.includes('computer='))
  assert.ok(!DEFAULT_OPERATING_PROMPT.includes(CUA_GUIDANCE_V1.slice(0, 500)))
})

test('the system-prompt waterfall empties the supervisor CUA section so DSH withdraws admitted instructions, and leaves other agents intact', () => {
  assert.equal(CUA_SECTION_NAME, 'computer-use:dsh-cua')
  assert.equal(REMOVED_SUPERVISOR_SECTIONS.has(CUA_SECTION_NAME), false)
  assert.ok(WITHDRAWN_SUPERVISOR_SECTIONS.has(CUA_SECTION_NAME))

  const agent = { id: 'supervisor' }
  const otherAgent = { id: 'ordinary' }
  for (const text of [
    CUA_GUIDANCE_V1,
    '## 电脑操作（Computer Use）\n- 需要操作桌面时用 cua_run_code。',
    'The CUA instructions no longer apply.',
  ]) {
    const assembly = {
      sections: [
        { name: CUA_SECTION_NAME, order: 3000, text },
        { name: 'harness:identity', order: -1000, text: 'identity' },
      ],
    }
    const filtered = slimSupervisorPromptAssembly(assembly, { agent }, agent)
    assert.deepEqual(filtered.sections.map(section => section.name), [CUA_SECTION_NAME, 'harness:identity'])
    assert.equal(filtered.sections[0], assembly.sections[0], 'the live section object is reused for the DSH admission diff')
    assert.equal(filtered.sections[0].text, '', 'empty text is what makes DSH withdraw a previously admitted section')
    assert.equal(filtered.sections[0].interpolate, false)
    assert.equal(filtered.sections[1].text, 'identity')
  }

  const retiredAssembly = {
    sections: [{ name: CUA_SECTION_NAME, order: 3000, text: 'The CUA instructions no longer apply.', retire: true }],
  }
  slimSupervisorPromptAssembly(retiredAssembly, { agent }, agent)
  assert.equal(retiredAssembly.sections[0].text, 'The CUA instructions no longer apply.', 'an already retired section is left for DSH')

  const otherAssembly = {
    sections: [
      { name: CUA_SECTION_NAME, order: 3000, text: CUA_GUIDANCE_V1 },
      { name: 'harness:identity', order: -1000, text: 'identity' },
    ],
  }
  slimSupervisorPromptAssembly(otherAssembly, { agent: otherAgent }, agent)
  assert.deepEqual(otherAssembly.sections.map(section => section.name), [CUA_SECTION_NAME, 'harness:identity'])
  assert.equal(otherAssembly.sections[0].text, CUA_GUIDANCE_V1, 'the ordinary agent still receives the full CUA guidance')
  assert.equal(otherAssembly.sections[0].interpolate, undefined, 'the other agent section is not touched at all')
})

function stripDescriptions(value) {
  if (Array.isArray(value)) return value.map(stripDescriptions)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => key !== 'description')
      .map(([key, item]) => [key, stripDescriptions(item)]))
  }
  return value
}

test('text slimming for retained tools preserves all schema constraints, property presence, required/enum/type/default and execute callbacks', () => {
  const targets = ['pwsh', 'plugin_manager', 'schedule_create', 'schedule_edit', 'qq_chat', 'dsh_sessions']
  let before = 0
  let after = 0
  for (const name of targets) {
    const original = LIVE_TOOL_ORIGINALS_V1[name]
    const execute = async () => ({ ok: true })
    const output = { schema: {}, render: () => [] }
    const definition = {
      name,
      description: original.description,
      parameters: original.parameters,
      execute,
      output,
      host: 'independent',
      customCallback: () => 'preserved',
    }
    const slim = applyToolSurfaceSlimming(definition)
    assert.equal(slim.name, name)
    assert.equal(slim.execute, execute)
    assert.equal(slim.output, output)
    assert.equal(slim.host, definition.host)
    assert.equal(slim.customCallback, definition.customCallback)
    assert.deepEqual(slim.parameters.required, original.parameters.required, `${name} required unchanged`)
    assert.deepEqual(Object.keys(slim.parameters.properties), Object.keys(original.parameters.properties), `${name} property set unchanged`)
    assert.deepEqual(stripDescriptions(slim.parameters), stripDescriptions(original.parameters), `${name} schema constraints unchanged`)
    assert.equal(original.description, LIVE_TOOL_ORIGINALS_V1[name].description, `${name} frozen original is not mutated`)
    assert.ok(slim.description.length <= original.description.length, `${name} description does not grow`)
    before += original.description.length + JSON.stringify(original.parameters).length
    after += slim.description.length + JSON.stringify(slim.parameters).length
  }
  assert.ok(after < before * 0.75, `model-visible target text should shrink materially: ${before} -> ${after}`)

  const qqChat = applyToolSurfaceSlimming({ ...LIVE_TOOL_ORIGINALS_V1.qq_chat, name: 'qq_chat', execute: () => {} })
  assert.equal(qqChat.description, LIVE_TOOL_ORIGINALS_V1.qq_chat.description)
  assert.match(qqChat.description, /action="send"/)
  assert.match(qqChat.description, /发送风格硬闸默认关闭/)
  assert.match(qqChat.description, /styleGateEnabled/)
  assert.doesNotMatch(qqChat.description, /STYLE_TOO_LONG|STYLE_TOO_MANY/)
  assert.deepEqual(qqChat.parameters.required, ['action'])
  assert.ok(qqChat.parameters.properties.allow_long !== undefined)
  assert.ok(JSON.stringify(qqChat.parameters).length < JSON.stringify(LIVE_TOOL_ORIGINALS_V1.qq_chat.parameters).length)

  const cua = applyToolSurfaceSlimming({ ...LIVE_TOOL_ORIGINALS_V1.cua_run_code, name: 'cua_run_code', execute: () => {} })
  assert.equal(cua.description, LIVE_TOOL_ORIGINALS_V1.cua_run_code.description, 'CUA no longer needs a toolkit pointer because the supervisor never receives it')
})

test('schedule target overrides describe the 0.4 caller-workspace semantics', () => {
  for (const name of ['schedule_create', 'schedule_edit']) {
    const original = LIVE_TOOL_ORIGINALS_V1[name]
    const slim = applyToolSurfaceSlimming({
      name,
      description: original.description,
      parameters: original.parameters,
      execute: async () => ({ ok: true }),
    })
    const target = slim.parameters.properties.target.description
    assert.match(target, /caller's workspace/, `${name} target names the caller's workspace`)
    assert.match(target, /composed preset/, `${name} target names the composed preset`)
    assert.match(target, /cwd when/, `${name} target keeps the cwd fallback for workspace-less callers`)
    assert.doesNotMatch(target, /current cwd\/preset/, `${name} drops the 0.3 cwd/preset wording`)
    assert.equal(original.parameters.properties.target.description.includes("caller's workspace"), false, 'the frozen original is not mutated')
  }
})

test('supervisor-only overlay hides CUA tools, keeps other tools slimmed, leaves other agents untouched, and restores safely', () => {
  class FakeTools {
    constructor(definitions) {
      this.definitions = definitions
      this.root = {
        getAll: scope => { this.lastAllScope = scope; return this.definitions },
        get: (name, scope) => { this.lastGetScope = scope; return this.definitions.find(item => item.name === name) },
      }
    }
    getAll(scope) { return this.root.getAll(scope) }
    get(name, scope) { return this.root.get(name, scope) }
    selectRoot(_scope) { return this.root }
  }
  const execute = async () => ({ ok: true })
  const output = { schema: {}, render: () => [] }
  const cua = { ...LIVE_TOOL_ORIGINALS_V1.cua_run_code, name: 'cua_run_code', execute, output }
  const rawCua = { ...LIVE_TOOL_ORIGINALS_V1.cua_run_code, name: 'cua', description: 'raw cua', execute, output }
  const pwsh = { ...LIVE_TOOL_ORIGINALS_V1.pwsh, name: 'pwsh', execute, output }
  const read = { name: 'read', description: 'read', parameters: { type: 'object', properties: {} }, execute, output }
  const service = new FakeTools([cua, rawCua, pwsh, read])
  const originalGetAll = service.getAll
  const originalGet = service.get
  const originalRootGet = service.root.get
  const agent = { id: 'supervisor' }
  const otherAgent = { id: 'other' }

  assert.deepEqual([...SUPERVISOR_DISABLED_TOOL_NAMES], ['cua_run_code', 'cua'])
  const disposeOld = installSupervisorToolSurfaceOverlay(service, agent)
  const active = service.getAll(agent)
  assert.deepEqual(active.map(item => item.name), ['pwsh', 'read'])
  assert.equal(service.get('cua_run_code', agent), undefined, 'get hides cua_run_code for the supervisor')
  assert.equal(service.get('cua', agent), undefined, 'get hides the raw cua tool for the supervisor')
  assert.equal(service.selectRoot(agent).get('cua_run_code', agent), undefined, 'execution root lookup hides cua_run_code')
  assert.equal(service.selectRoot(agent).get('cua', agent), undefined, 'execution root lookup hides raw cua')
  assert.equal(active.find(item => item.name === 'read'), read, 'unlisted tools are untouched')

  const pwshVisible = active.find(item => item.name === 'pwsh')
  assert.equal(pwshVisible.execute, execute)
  assert.equal(pwshVisible.output, output)
  assert.equal(pwshVisible.description.length < pwsh.description.length, true)
  assert.equal(service.get('pwsh', agent), pwshVisible, 'get and getAll return the exact same declaration object')
  assert.equal(service.selectRoot(agent).get('pwsh', agent), pwshVisible, 'execution root.get returns the declared clone')
  assert.deepEqual(service.getAll(otherAgent).map(item => item.name), ['cua_run_code', 'cua', 'pwsh', 'read'])
  assert.equal(service.get('cua_run_code', otherAgent), cua, 'other agents still see cua_run_code')
  assert.equal(service.get('cua', otherAgent), rawCua, 'other agents still see raw cua')
  assert.equal(service.selectRoot(otherAgent).get('cua_run_code', otherAgent), cua)
  assert.equal(service.get('pwsh', otherAgent), pwsh, 'other agents are not slimmed either')
  assert.equal(cua.description, LIVE_TOOL_ORIGINALS_V1.cua_run_code.description, 'definition itself is not mutated')

  const disposeNew = installSupervisorToolSurfaceOverlay(service, agent)
  disposeOld()
  assert.equal(service.getAll(agent).some(item => item.name === 'cua_run_code'), false, 'old generation disposer cannot reveal CUA again')
  assert.equal(service.getAll(agent).find(item => item.name === 'pwsh').description.length < pwsh.description.length, true)
  disposeNew()
  assert.equal(service.getAll, originalGetAll)
  assert.equal(service.get, originalGet)
  assert.equal(service.root.get, originalRootGet)
  assert.deepEqual(service.getAll(agent).map(item => item.name), ['cua_run_code', 'cua', 'pwsh', 'read'])
  assert.equal(service.get('cua_run_code', agent), cua)
})
