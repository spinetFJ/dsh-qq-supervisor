import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'

import { Config, passesAccess, resolveConfig } from '../src/config.js'
import { buildTools, SUPERVISOR_NATIVE_TOOL_NAMES, SUPERVISOR_TOOL_NAMES } from '../src/tools/index.js'
import { normalizeMessageEvent } from '../src/onebot/records.js'

test('resolveConfig fills defaults without mutating the input', () => {
  const input = { transport: 'server', listenPort: 6200 }
  const config = resolveConfig(input)
  assert.equal(config.transport, 'server')
  assert.equal(config.listenPort, 6200)
  assert.equal(config.digestIntervalMs, 300_000)
  assert.equal(config.digestAfterSendIntervalMs, 30_000)
  assert.equal(config.pokeDebounceMs, 3_000)
  assert.equal(config.fileSendMaxBytes, 100 * 1024 * 1024)
  assert.equal(config.fileSendTimeoutMs, 120_000)
  assert.equal(config.autoAcceptGroupInvites, true)
  assert.equal(config.remindMissingSend, true)
  assert.equal(resolveConfig({ remindMissingSend: false }).remindMissingSend, false)
  assert.equal(config.localDocsDir, '资料')
  assert.deepEqual(config.localDocsFiles, ['群梗摘录.md'])
  assert.equal(config.maxMessageChars, 1800)
  assert.equal(config.memoryMaxBytes, 262_144)
  assert.equal(Config.dict.memoryMaxBytes.meta.default, 262_144)
  assert.equal(Config.dict.memoryMaxBytes.meta.min, 1_024)
  assert.equal(Config.dict.memoryMaxBytes.meta.max, 4_194_304)
  assert.equal(Config.dict.memoryMaxBytes.meta.volatile, true)
  let liveMemoryLimit = 262_144
  const liveMemoryConfig = resolveConfig({ memoryMaxBytes: { get: () => liveMemoryLimit } })
  assert.equal(liveMemoryConfig.memoryMaxBytes, 262_144)
  liveMemoryLimit = 1_048_576
  assert.equal(liveMemoryConfig.memoryMaxBytes, 1_048_576, 'memoryMaxBytes resolves a volatile holder on each read')
  liveMemoryLimit = 99_999_999
  assert.equal(liveMemoryConfig.memoryMaxBytes, 4_194_304)
  liveMemoryLimit = 1
  assert.equal(liveMemoryConfig.memoryMaxBytes, 1_024)
  assert.equal(config.memoryEmbeddingModelDir, 'E:/models/qq-memory-embedding')
  assert.equal(resolveConfig({ memoryEmbeddingModelDir: 'D:/models/local-bge' }).memoryEmbeddingModelDir, 'D:/models/local-bge')
  assert.equal(config.autoMemoryRecallEnabled, true)
  assert.equal(config.autoMemoryRecallTopK, 3)
  assert.equal(config.autoMemoryRecallMinSimilarity, 0.55)
  assert.equal(config.autoMemoryRecallMinScore, 0.5)
  assert.equal(config.autoMemoryRecallMaxChars, 1600)
  assert.equal(config.autoMemoryRecallTimeoutMs, 3000)
  for (const key of [
    'sendSemanticCheckEnabled',
    'sendSemanticCheckMinSimilarity',
    'sendSemanticCheckReasoningMinSimilarity',
    'sendSemanticCheckTimeoutMs',
  ]) {
    assert.equal(key in config, false, `${key} is no longer resolved after removing the pre-send semantic check`)
    assert.equal(key in Config.dict, false, `${key} is no longer a plugin setting`)
  }
  const tunedRecall = resolveConfig({
    autoMemoryRecallEnabled: false,
    autoMemoryRecallTopK: 2,
    autoMemoryRecallMinSimilarity: 0.6,
    autoMemoryRecallMinScore: 0.52,
    autoMemoryRecallMaxChars: 1200,
    autoMemoryRecallTimeoutMs: 1500,
  })
  assert.equal(tunedRecall.autoMemoryRecallEnabled, false)
  assert.equal(tunedRecall.autoMemoryRecallTopK, 2)
  assert.equal(tunedRecall.autoMemoryRecallMinSimilarity, 0.6)
  assert.equal(tunedRecall.autoMemoryRecallMinScore, 0.52)
  assert.equal(tunedRecall.autoMemoryRecallMaxChars, 1200)
  assert.equal(tunedRecall.autoMemoryRecallTimeoutMs, 1500)
  let autoRecallEnabled = true
  const liveAutoRecall = resolveConfig({ autoMemoryRecallEnabled: { get: () => autoRecallEnabled } })
  assert.equal(liveAutoRecall.autoMemoryRecallEnabled, true)
  autoRecallEnabled = false
  assert.equal(liveAutoRecall.autoMemoryRecallEnabled, false)
  assert.equal(config.historySemanticEnabled, true)
  assert.equal(config.autoHistoryRecallEnabled, true)
  assert.equal(config.autoHistoryRecallTopK, 2)
  assert.equal(config.autoHistoryRecallMinSimilarity, 0.58)
  assert.equal(config.autoHistoryRecallMinScore, 0.55)
  assert.equal(config.autoHistoryRecallMaxChars, 1600)
  const tunedHistory = resolveConfig({
    historySemanticEnabled: false,
    autoHistoryRecallEnabled: false,
    autoHistoryRecallTopK: 4,
    autoHistoryRecallMinSimilarity: 0.61,
    autoHistoryRecallMinScore: 0.54,
    autoHistoryRecallMaxChars: 1200,
  })
  assert.equal(tunedHistory.historySemanticEnabled, false)
  assert.equal(tunedHistory.autoHistoryRecallEnabled, false)
  assert.equal(tunedHistory.autoHistoryRecallTopK, 4)
  assert.equal(tunedHistory.autoHistoryRecallMinSimilarity, 0.61)
  assert.equal(tunedHistory.autoHistoryRecallMinScore, 0.54)
  assert.equal(tunedHistory.autoHistoryRecallMaxChars, 1200)
  let historyRecallEnabled = true
  const liveHistoryRecall = resolveConfig({ autoHistoryRecallEnabled: { get: () => historyRecallEnabled } })
  assert.equal(liveHistoryRecall.autoHistoryRecallEnabled, true)
  historyRecallEnabled = false
  assert.equal(liveHistoryRecall.autoHistoryRecallEnabled, false)
  assert.equal(config.mediaDir, '.qq-media')
  assert.equal(config.mediaDownload, true)
  assert.equal(config.mediaDownloadAmbient, false)
  assert.equal(config.mediaMaxBytes, 50 * 1024 * 1024)
  assert.equal(config.mediaTimeoutMs, 30_000)
  assert.ok(config.cwd.endsWith('Q-dsh-workspace'))
  assert.equal(config.historyBackfill, true)
  assert.match(config.historyFile, /qq-supervisor[\\/]history\.sqlite$/)
  assert.equal(config.sessionCompletionNotify, true)
  assert.equal(config.sessionCompletionQuietMs, 10_000)
  assert.equal(config.sessionCompletionSummaryChars, 600)
  assert.equal(input.digestIntervalMs, undefined)
  assert.equal(config.allowUsers.size, 0)
  const switched = resolveConfig({ transport: 'weird' })
  assert.equal(switched.transport, 'server')
})

test('style limits are volatile clamped settings with defaults 40 and 3', () => {
  const validated = Config({})
  assert.equal(validated.styleGateEnabled.get(), false)
  assert.equal(Config.dict.styleGateEnabled.meta.default, false)
  assert.equal(Config.dict.styleGateEnabled.meta.volatile, true)
  assert.equal(validated.styleMaxChars.get(), 40)
  assert.equal(validated.styleMaxConsecutiveText.get(), 3)
  assert.equal(Config.dict.styleMaxChars.meta.default, 40)
  assert.equal(Config.dict.styleMaxChars.meta.min, 20)
  assert.equal(Config.dict.styleMaxChars.meta.max, 200)
  assert.equal(Config.dict.styleMaxChars.meta.volatile, true)
  assert.equal(Config.dict.styleMaxConsecutiveText.meta.default, 3)
  assert.equal(Config.dict.styleMaxConsecutiveText.meta.min, 1)
  assert.equal(Config.dict.styleMaxConsecutiveText.meta.max, 10)
  assert.equal(Config.dict.styleMaxConsecutiveText.meta.volatile, true)

  const config = resolveConfig({})
  assert.equal(config.styleGateEnabled, false)
  assert.equal(resolveConfig({ styleGateEnabled: true }).styleGateEnabled, true)
  assert.equal(config.styleMaxChars, 40)
  assert.equal(config.styleMaxConsecutiveText, 3)

  let maxChars = 60
  let maxConsecutive = 5
  let gateEnabled = false
  const live = resolveConfig({
    styleGateEnabled: { get: () => gateEnabled },
    styleMaxChars: { get: () => maxChars },
    styleMaxConsecutiveText: { get: () => maxConsecutive },
  })
  assert.equal(live.styleMaxChars, 60)
  assert.equal(live.styleMaxConsecutiveText, 5)
  assert.equal(live.styleGateEnabled, false)
  gateEnabled = true
  assert.equal(live.styleGateEnabled, true)
  gateEnabled = false
  assert.equal(live.styleGateEnabled, false)
  maxChars = 80.9
  maxConsecutive = 2.7
  assert.equal(live.styleMaxChars, 80)
  assert.equal(live.styleMaxConsecutiveText, 2)
  maxChars = 999
  maxConsecutive = 99
  assert.equal(live.styleMaxChars, 200)
  assert.equal(live.styleMaxConsecutiveText, 10)
  maxChars = -1
  maxConsecutive = 0
  assert.equal(live.styleMaxChars, 20)
  assert.equal(live.styleMaxConsecutiveText, 1)
  maxChars = Number.NaN
  maxConsecutive = Number.NaN
  assert.equal(live.styleMaxChars, 40)
  assert.equal(live.styleMaxConsecutiveText, 3)
})

test('access lists treat empty allow as all and deny as stronger', () => {
  const base = resolveConfig({})
  const privateRecord = normalizeMessageEvent({
    post_type: 'message', message_type: 'private', user_id: 20001, message_id: 1, time: 1, message: 'x',
  }, { selfId: '10000' })
  const groupRecord = normalizeMessageEvent({
    post_type: 'message', message_type: 'group', group_id: 30001, user_id: 20001, message_id: 2, time: 1, message: 'x',
  }, { selfId: '10000' })
  assert.equal(passesAccess(base, privateRecord), true)
  assert.equal(passesAccess(base, groupRecord), true)
  const allow = resolveConfig({ allowUsers: ['20001'], allowGroups: ['30001'] })
  assert.equal(passesAccess(allow, privateRecord), true)
  assert.equal(passesAccess(allow, groupRecord), true)
  const denied = resolveConfig({ allowUsers: ['20001'], allowGroups: ['30001'], denyGroups: ['30001'] })
  assert.equal(passesAccess(denied, privateRecord), true)
  assert.equal(passesAccess(denied, groupRecord), false)
  const wrongUser = resolveConfig({ allowUsers: ['99999'] })
  assert.equal(passesAccess(wrongUser, privateRecord), false)
  assert.equal(passesAccess(wrongUser, groupRecord), false)
})

test('buildTools returns every supervisor tool with valid raw definitions', () => {
  const runtime = {
    sessionId: 's1',
    ctx: {},
    config: resolveConfig({}),
    listChats: () => [],
    getHistory: () => [],
  }
  const tools = buildTools(runtime)
  assert.deepEqual(tools.map(tool => tool.name).sort(), [...SUPERVISOR_TOOL_NAMES].sort())
  for (const tool of tools) {
    assert.equal(typeof tool.execute, 'function', tool.name)
    assert.equal(typeof tool.description, 'string')
    assert.equal(tool.host, 'independent')
    assert.equal(tool.parameters.type, 'object')
    assert.equal(typeof tool.parameters.properties, 'object')
    assert.equal(typeof tool.output, 'object')
    assert.equal(typeof tool.output.render, 'function')
    assert.equal(tool.output.schema.type, 'object')
  }
})

test('a supervisor tool rejects other agents before touching the handler', async () => {
  const runtime = {
    sessionId: 's1',
    ctx: {},
    config: resolveConfig({}),
    listChats: () => [],
    getHistory: () => [],
  }
  const tool = buildTools(runtime).find(candidate => candidate.name === 'dsh_settings')
  await assert.rejects(
    tool.execute({ action: 'describe' }, { agent: { id: 'other' }, signal: new AbortController().signal }),
    /only to the QQ supervisor session/,
  )
})

test('the QQ supervisor preset allows web search/fetch and deliberately excludes Computer Use', async () => {
  const preset = await fs.readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(preset, /id: tool-web\s*\n\s*name: '@deepseek-ai\/dsh-tool-web'/)
  assert.match(preset, /^\s+- web_search$/m)
  assert.match(preset, /^\s+- web_fetch$/m)
  assert.match(preset, /^\s+- qq_avatar$/m)
  assert.match(preset, /^\s+- qq_forward$/m)
  assert.match(preset, /^\s+- qq_image_search$/m)
  assert.doesNotMatch(preset, /^\s+- cua_run_code$/m)
  assert.match(preset, /^\s+- skill$/m)
  assert.match(preset, /id: tool-skill\s*\n\s*name: '@deepseek-ai\/dsh-tool-skill'/)
  assert.ok(SUPERVISOR_NATIVE_TOOL_NAMES.includes('web_search'))
  assert.ok(SUPERVISOR_NATIVE_TOOL_NAMES.includes('web_fetch'))
  assert.ok(!SUPERVISOR_NATIVE_TOOL_NAMES.includes('cua_run_code'))
  assert.ok(SUPERVISOR_NATIVE_TOOL_NAMES.includes('skill'))
})
