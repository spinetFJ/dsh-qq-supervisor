import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  DEFAULT_PERSONA,
  ensurePersonaFile,
  personaForPrompt,
  personaPath,
  readPersona,
} from '../src/persona.js'
import {
  PERSONA_PRESETS,
  PERSONA_PRESET_IDS,
  PERSONA_PROMPT_FIELDS,
  findPersonaPreset,
  listPersonaPresets,
  matchPresetId,
  presetText,
} from '../src/personas.js'
import { Config, DEFAULT_CONFIG, resolveConfig } from '../src/config.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { buildTools } from '../src/tools/index.js'

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-persona-'))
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

const PROMPT_DEFAULTS = {
  personaPrompt: DEFAULT_CONFIG.personaPrompt,
  personaDefaultPrompt: DEFAULT_CONFIG.personaDefaultPrompt,
  personaWhaleTsunderePrompt: DEFAULT_CONFIG.personaWhaleTsunderePrompt,
  personaWhaleLivePrompt: DEFAULT_CONFIG.personaWhaleLivePrompt,
  personaWhaleMusumePrompt: DEFAULT_CONFIG.personaWhaleMusumePrompt,
  operatingPrompt: DEFAULT_CONFIG.operatingPrompt,
  memoryPrompt: DEFAULT_CONFIG.memoryPrompt,
}

/** A runtime with the Config references and a fake configEditor that persists patches. */
function makeRuntime(dir, initial = {}) {
  const raw = { cwd: dir, personaPreset: volatile(initial.personaPreset ?? 'default') }
  for (const [key, fallback] of Object.entries(PROMPT_DEFAULTS)) {
    raw[key] = volatile(initial[key] ?? fallback)
  }
  const entry = {}
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    fiber: { entry },
    get(name) {
      if (name !== 'configEditor') return undefined
      return {
        async edit(givenEntry, change) {
          if (givenEntry !== entry) throw new Error('edit received the wrong entry')
          const current = { cwd: raw.cwd, personaPreset: raw.personaPreset.get() }
          for (const key of Object.keys(PROMPT_DEFAULTS)) current[key] = raw[key].get()
          const next = change(current)
          for (const key of ['personaPreset', ...Object.keys(PROMPT_DEFAULTS)]) {
            if (typeof next[key] === 'string') raw[key].set(next[key])
          }
        },
      }
    },
  }
  const runtime = new QQSupervisorRuntime(ctx, raw)
  runtime.sessionId = 'supervisor-test'
  return { runtime, raw, ctx }
}

test('persona presets are well-formed and include whale-girl options', () => {
  const ids = PERSONA_PRESETS.map(preset => preset.id)
  assert.equal(new Set(ids).size, ids.length)
  assert.ok(ids.includes('default'))
  assert.deepEqual(PERSONA_PRESET_IDS, ids)
  const whales = PERSONA_PRESETS.filter(preset => preset.id.startsWith('whale-'))
  assert.ok(whales.length >= 3)
  for (const preset of PERSONA_PRESETS) {
    assert.ok(presetText(preset).trim().length > 50, preset.id)
  }
  for (const preset of whales) {
    assert.match(presetText(preset), /鲸鱼娘/)
    assert.equal(preset.license, 'MIT', preset.id)
    assert.match(preset.source ?? '', /^https:\/\/github\.com\//)
  }
  assert.equal(findPersonaPreset('鲸鱼娘 · 深海女仆')?.id, 'whale-musume')
  assert.equal(findPersonaPreset('no-such-preset'), undefined)
  assert.equal(matchPresetId(presetText(findPersonaPreset('whale-live'))), 'whale-live')
  assert.equal(matchPresetId('这是一段自定义人格'), 'custom')
  const listed = listPersonaPresets()
  assert.equal(listed.length, PERSONA_PRESETS.length)
  assert.equal('text' in listed[0], false)
})

test('persona, operating and memory prompt fields are all volatile Config fields', () => {
  const validated = Config({})
  assert.equal(typeof validated.personaPreset.get, 'function')
  assert.equal(validated.personaPreset.get(), 'default')
  assert.equal(typeof validated.personaPrompt.get, 'function')
  assert.equal(validated.personaPrompt.get(), '')
  for (const [id, field] of Object.entries(PERSONA_PROMPT_FIELDS)) {
    assert.equal(typeof validated[field].get, 'function', `${field} is volatile`)
    assert.equal(validated[field].get(), presetText(findPersonaPreset(id)), field)
  }
  assert.equal(typeof validated.operatingPrompt.get, 'function')
  assert.match(validated.operatingPrompt.get(), /## 每轮核心：QQ、权限与路由/)
  assert.equal(typeof validated.memoryPrompt.get, 'function')
  assert.match(validated.memoryPrompt.get(), /\{\{memory\}\}/)
  assert.equal(Config({ personaPreset: 'whale-live' }).personaPreset.get(), 'whale-live')
  assert.throws(() => Config({ personaPreset: 'not-a-preset' }))

  const preset = volatile('default')
  const prompt = volatile('')
  const defaultPrompt = volatile('默认槽位文本')
  const operating = volatile('操作规则文本')
  const memory = volatile('记忆模板 {{memory}}')
  const config = resolveConfig({
    cwd: 'C:\\work',
    personaPreset: preset,
    personaPrompt: prompt,
    personaDefaultPrompt: defaultPrompt,
    operatingPrompt: operating,
    memoryPrompt: memory,
  })
  assert.equal(config.personaPreset, 'default')
  assert.equal(config.personaPrompt, '')
  assert.equal(config.personaDefaultPrompt, '默认槽位文本')
  assert.equal(config.operatingPrompt, '操作规则文本')
  assert.equal(config.memoryPrompt, '记忆模板 {{memory}}')
  preset.set('whale-live')
  prompt.set('新的人格')
  defaultPrompt.set('改过的默认槽位')
  operating.set('改过的操作规则')
  memory.set('改过的记忆模板')
  assert.equal(config.personaPreset, 'whale-live')
  assert.equal(config.personaPrompt, '新的人格')
  assert.equal(config.personaDefaultPrompt, '改过的默认槽位')
  assert.equal(config.operatingPrompt, '改过的操作规则')
  assert.equal(config.memoryPrompt, '改过的记忆模板')
})

test('PERSONA.md stays a mirror of the settings-driven persona', async () => {
  await withTempDir(async dir => {
    const file = await ensurePersonaFile(dir, 'PERSONA.md')
    assert.equal(file, path.join(dir, 'PERSONA.md'))
    assert.equal(await readPersona(dir, 'PERSONA.md'), DEFAULT_PERSONA)
    assert.equal(personaPath(dir, '../evil.md'), path.join(dir, 'evil.md'))

    const { runtime } = makeRuntime(dir)
    await runtime.syncPersonaMirror(true)
    await runtime.personaUse('whale-live')
    assert.equal(await readPersona(dir, 'PERSONA.md'), `${presetText(findPersonaPreset('whale-live'))}`)
    assert.equal((await fs.stat(file)).isFile(), true)

    await fs.writeFile(file, '手动修改不应生效\n', 'utf8')
    assert.match(runtime.personaPromptText(), /鲸鱼娘/)
  })
})

test('personaForPrompt bounds the injected persona and notes truncation', () => {
  assert.equal(personaForPrompt('  你好  ', 100), '你好')
  const long = personaForPrompt('鲸'.repeat(500), 160)
  assert.ok(Buffer.byteLength(long, 'utf8') <= 160)
  assert.match(long, /qq_persona read/)
})

test('qq_persona tool lists presets, switches, edits and resets the persona', async () => {
  await withTempDir(async dir => {
    const { runtime, raw } = makeRuntime(dir)
    const tool = buildTools(runtime).find(candidate => candidate.name === 'qq_persona')
    const exec = { agent: { id: 'supervisor-test' }, signal: new AbortController().signal }

    const listed = await tool.execute({ action: 'list' }, exec)
    assert.ok(listed.presets.some(preset => preset.id === 'whale-live'))
    assert.equal(listed.active, 'default')

    const used = await tool.execute({ action: 'use', preset: 'whale-live' }, exec)
    assert.equal(used.preset, 'whale-live')
    assert.equal(used.name, '鲸鱼娘 · 小鱼（活人版）')
    assert.equal(raw.personaPreset.get(), 'whale-live')
    const read = await tool.execute({ action: 'read' }, exec)
    assert.equal(read.preset, 'whale-live')
    assert.match(read.content, /鲸鱼娘/)

    const replaced = await tool.execute({ action: 'replace', text: '你是测试人格。' }, exec)
    assert.equal(replaced.preset, 'custom')
    assert.equal(raw.personaPreset.get(), 'custom')
    assert.equal(raw.personaPrompt.get(), '你是测试人格。')
    const appended = await tool.execute({ action: 'append', text: '说话简短。' }, exec)
    assert.equal(appended.preset, 'custom')
    const edited = await tool.execute({ action: 'read' }, exec)
    assert.match(edited.content, /你是测试人格。\n说话简短。/)

    const reset = await tool.execute({ action: 'reset' }, exec)
    assert.equal(reset.preset, 'default')
    assert.equal(raw.personaPreset.get(), 'default')
    assert.equal(raw.personaPrompt.get(), '你是测试人格。\n说话简短。\n')
    await assert.rejects(tool.execute({ action: 'use', preset: 'missing' }, exec), /unknown persona preset/)
  })
})

test('qq_persona reports a missing configEditor without claiming success', async () => {
  await withTempDir(async dir => {
    const runtime = new QQSupervisorRuntime({ logger: { info() {}, warn() {}, error() {} } }, { cwd: dir })
    runtime.sessionId = 'supervisor-test'
    const tool = buildTools(runtime).find(candidate => candidate.name === 'qq_persona')
    const exec = { agent: { id: 'supervisor-test' }, signal: new AbortController().signal }
    await assert.rejects(tool.execute({ action: 'use', preset: 'whale-live' }, exec), /no config editor/)
    assert.equal((await runtime.personaList()).active, 'default')
  })
})

test('personaPromptText follows live Config saves and ignores PERSONA.md edits', async () => {
  await withTempDir(async dir => {
    const { runtime, raw } = makeRuntime(dir)
    assert.equal(runtime.personaPromptText(), DEFAULT_PERSONA.trim())

    raw.personaPreset.set('whale-tsundere')
    assert.match(runtime.personaPromptText(), /傲娇甜心/)

    await runtime.personaReplace('动态人格 Alpha')
    assert.equal(runtime.personaPromptText(), '动态人格 Alpha')
    raw.personaPrompt.set('settings 里改后的 Beta')
    assert.equal(runtime.personaPromptText(), 'settings 里改后的 Beta')

    await fs.writeFile(path.join(dir, 'PERSONA.md'), '手动修改 Gamma\n', 'utf8')
    assert.equal(runtime.personaPromptText(), 'settings 里改后的 Beta')

    await runtime.personaReset()
    assert.equal(raw.personaPreset.get(), 'default')
    assert.equal(runtime.personaPromptText(), DEFAULT_PERSONA.trim())
  })
})

test('every built-in persona slot is independently editable and reset restores the default slot', async () => {
  await withTempDir(async dir => {
    const { runtime, raw } = makeRuntime(dir)

    raw.personaDefaultPrompt.set('默认槽位改写')
    assert.equal(runtime.personaPromptText(), '默认槽位改写')

    raw.personaWhaleTsunderePrompt.set('傲娇槽位改写')
    raw.personaPreset.set('whale-tsundere')
    assert.equal(runtime.personaPromptText(), '傲娇槽位改写')

    raw.personaWhaleLivePrompt.set('活人槽位改写')
    raw.personaPreset.set('whale-live')
    assert.equal(runtime.personaPromptText(), '活人槽位改写')

    raw.personaWhaleMusumePrompt.set('女仆槽位改写')
    raw.personaPreset.set('whale-musume')
    assert.equal(runtime.personaPromptText(), '女仆槽位改写')

    // An empty slot falls back to the original built-in text.
    raw.personaWhaleMusumePrompt.set('   ')
    assert.equal(runtime.personaPromptText(), presetText(findPersonaPreset('whale-musume')).trim())

    await runtime.personaReset()
    assert.equal(raw.personaPreset.get(), 'default')
    assert.equal(raw.personaDefaultPrompt.get(), DEFAULT_PERSONA)
    assert.equal(runtime.personaPromptText(), DEFAULT_PERSONA.trim())
    // Reset only restores the default slot; edits to other slots stay.
    assert.equal(raw.personaWhaleLivePrompt.get(), '活人槽位改写')
    await runtime.personaUse('whale-live')
    assert.equal(runtime.personaPromptText(), '活人槽位改写')
    assert.equal((await runtime.personaRead()).content, '活人槽位改写')
  })
})

test('persona config defaults are resolved', () => {
  const config = resolveConfig({})
  assert.equal(config.personaFile, 'PERSONA.md')
  assert.equal(config.personaPreset, 'default')
  assert.equal(config.personaPrompt, '')
  assert.equal(config.personaPromptMaxBytes, 8_192)
  assert.equal(config.personaMaxBytes, 65_536)
  assert.equal(resolveConfig({ personaFile: '../PERSONA.md' }).personaFile, 'PERSONA.md')
})
