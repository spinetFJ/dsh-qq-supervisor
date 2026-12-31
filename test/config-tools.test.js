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

// The extended volatile surface: every field below must be a volatile Config
// field AND resolveConfig must re-read its live holder on every access with
// the same normalization as the eager path. Defaults never change.
const VOLATILE_INT_FIELDS = [
  ['digestIntervalMs', 1_000, 86_400_000],
  ['digestAfterSendIntervalMs', 1_000, 86_400_000],
  ['digestMaxBytes', 512, 1_048_576],
  ['pokeDebounceMs', 0, 60_000],
  ['maxMessageChars', 100, 10_000],
  ['fileSendMaxBytes', 1_024, 2_147_483_648],
  ['fileSendTimeoutMs', 5_000, 1_800_000],
  ['mediaMaxBytes', 1_024, 536_870_912],
  ['mediaTimeoutMs', 1_000, 300_000],
  ['stickerMaxBytes', 1_024, 134_217_728],
  ['stickerMaxCount', 1, 10_000],
  ['historyMaxMessages', 10, 10_000],
  ['sessionCompletionSummaryChars', 80, 4_000],
  ['sessionCompletionQuietMs', 1_000, 600_000],
  ['personaPromptMaxBytes', 256, 262_144],
  ['personaMaxBytes', 1_024, 4_194_304],
  ['memoryPromptMaxBytes', 256, 262_144],
  ['sendRecallTimeoutMs', 200, 120_000],
  ['autoMemoryRecallTopK', 1, 5],
  ['autoMemoryRecallMaxChars', 400, 4_000],
  ['autoMemoryRecallTimeoutMs', 500, 15_000],
  ['autoMemoryRecallSlangTopK', 1, 2],
  ['autoHistoryRecallTopK', 1, 5],
  ['autoHistoryRecallMaxChars', 400, 4_000],
  ['autoMemeRecallTopK', 1, 5],
  ['autoMemeRecallMaxChars', 400, 4_000],
  ['autoMemeRecallTimeoutMs', 200, 60_000],
  ['apiEmbeddingDimensions', 0, 4_096],
  ['apiEmbeddingTimeoutMs', 1_000, 120_000],
  ['apiEmbeddingBatchSize', 1, 2_048],
  ['actionTimeoutMs', 500, 300_000],
]
const VOLATILE_FLOAT_FIELDS = [
  ['autoMemoryRecallMinSimilarity', 0.45, 0.95],
  ['autoMemoryRecallMinScore', 0.3, 0.95],
  ['autoMemoryRecallSlangMinSimilarity', 0.35, 0.95],
  ['autoMemoryRecallSlangMinScore', 0.3, 0.95],
  ['autoHistoryRecallMinSimilarity', 0.45, 0.95],
  ['autoHistoryRecallMinScore', 0.3, 0.95],
  ['autoMemeRecallImageMinScore', 0, 1],
  ['autoMemeRecallTextMinScore', 0, 1],
  ['sendRecallMemoryReasoningMinSimilarity', 0, 1],
  ['sendRecallMemoryTextMinSimilarity', 0, 1],
  ['sendRecallSlangReasoningMinSimilarity', 0, 1],
  ['sendRecallSlangTextMinSimilarity', 0, 1],
]
const VOLATILE_BOOL_FIELDS = [
  'reactionSyncEnabled',
  'autoAcceptGroupInvites',
  'mediaDownload',
  'historyBackfill',
  'memeGalleryEnabled',
  'memeGalleryCaptureAmbient',
  'autoMemeRecallEnabled',
  'historySemanticEnabled',
  'stickerEmbeddingEnabled',
  'sessionCompletionNotify',
  'memoryInjectEnabled',
  'frameworkPromptEnabled',
]
const VOLATILE_STRING_DEFAULT_FIELDS = [
  'localDocsDir',
  'memoryEmbeddingModelDir',
  'stickerEmbeddingModelDir',
  'stickerEmbeddingPython',
  'stickerEmbeddingIndexFile',
]
const VOLATILE_SET_FIELDS = ['allowUsers', 'allowGroups', 'denyUsers', 'denyGroups']

test('extended numeric settings are volatile clamped fields with live holders', () => {
  const validated = Config({})
  for (const [key, min, max] of [...VOLATILE_INT_FIELDS, ...VOLATILE_FLOAT_FIELDS]) {
    assert.equal(Config.dict[key].meta.volatile, true, `${key} is volatile`)
    assert.equal(typeof validated[key].get, 'function', `${key} validates to a holder`)
    const fallback = Config.dict[key].meta.default
    assert.equal(resolveConfig({})[key], fallback, `${key} default unchanged`)
    let value = fallback
    const live = resolveConfig({ [key]: { get: () => value } })
    assert.equal(live[key], fallback, `${key} reads the holder`)
    const isInt = VOLATILE_INT_FIELDS.some(([name]) => name === key)
    value = isInt ? min + 0.9 : Math.min(max, min + 0.11)
    assert.equal(live[key], isInt ? min : Math.min(max, min + 0.11), `${key} re-reads on each access`)
    value = max * 1000 + 1
    assert.equal(live[key], max, `${key} clamps high`)
    value = min - 1000
    assert.equal(live[key], min, `${key} clamps low`)
    value = Number.NaN
    assert.equal(live[key], fallback, `${key} falls back on NaN`)
    // Plain values keep working (tests pass plain objects) with the eager
    // path's pass-through semantics: trunc for ints, no clamp for either.
    assert.equal(resolveConfig({ [key]: fallback })[key], fallback)
    assert.equal(resolveConfig({ [key]: max * 2 + 0.9 })[key], isInt ? Math.trunc(max * 2 + 0.9) : max * 2 + 0.9, `${key} plain out-of-range value passes through like the eager resolve`)
  }
})

test('extended boolean settings are volatile with their documented semantics', () => {
  const validated = Config({})
  for (const key of [...VOLATILE_BOOL_FIELDS, 'mediaDownloadAmbient', 'apiEmbeddingEnabled', 'localEmbeddingEnabled']) {
    assert.equal(Config.dict[key].meta.volatile, true, `${key} is volatile`)
    assert.equal(typeof validated[key].get, 'function', `${key} validates to a holder`)
    const strictTrue = key === 'mediaDownloadAmbient' || key === 'apiEmbeddingEnabled' || key === 'memoryInjectEnabled'
    let value = Config.dict[key].meta.default
    const live = resolveConfig({ [key]: { get: () => value } })
    assert.equal(live[key], value, `${key} reads the holder`)
    value = !value
    assert.equal(live[key], value, `${key} re-reads on each access`)
    value = undefined
    assert.equal(live[key], strictTrue ? false : true, `${key} undefined means default-on unless strictly true`)
    value = 'yes'
    assert.equal(live[key], strictTrue ? false : true, `${key} non-boolean truthy is not true for strict fields`)
    value = false
    assert.equal(live[key], false)
    value = true
    assert.equal(live[key], true)
  }
})

test('extended string settings are volatile with trim/default/basename cleaning', () => {
  const validated = Config({})
  for (const key of VOLATILE_STRING_DEFAULT_FIELDS) {
    assert.equal(Config.dict[key].meta.volatile, true, `${key} is volatile`)
    assert.equal(typeof validated[key].get, 'function', `${key} validates to a holder`)
    const fallback = Config.dict[key].meta.default
    let value = fallback
    const live = resolveConfig({ [key]: { get: () => value } })
    assert.equal(live[key], fallback)
    value = '  D:/models/other  '
    assert.equal(live[key], 'D:/models/other', `${key} trims live values`)
    value = '   '
    assert.equal(live[key], fallback, `${key} blank falls back to the default`)
  }
  for (const key of ['slangFile', 'provider', 'model']) {
    assert.equal(Config.dict[key].meta.volatile, true, `${key} is volatile`)
    assert.equal(typeof validated[key].get, 'function', `${key} validates to a holder`)
    let value = Config.dict[key].meta.default
    const live = resolveConfig({ [key]: { get: () => value } })
    assert.equal(live[key], String(value).trim())
    value = '  tuned-value  '
    assert.equal(live[key], 'tuned-value', `${key} trims live values`)
    value = ''
    assert.equal(live[key], '', `${key} blank stays blank`)
  }
  for (const key of ['memoryFile', 'personaFile']) {
    assert.equal(Config.dict[key].meta.volatile, true, `${key} is volatile`)
    assert.equal(typeof validated[key].get, 'function', `${key} validates to a holder`)
    const fallback = Config.dict[key].meta.default
    let value = fallback
    const live = resolveConfig({ [key]: { get: () => value } })
    assert.equal(live[key], fallback)
    value = '../nested/../OTHER.md'
    assert.equal(live[key], 'OTHER.md', `${key} keeps only the basename`)
    value = '   '
    assert.equal(live[key], fallback, `${key} blank falls back to the default`)
  }
})

test('localDocsFiles and access Sets rebuild from live holders on every read', () => {
  assert.equal(Config.dict.localDocsFiles.meta.volatile, true)
  let files = ['群梗摘录.md']
  const live = resolveConfig({ localDocsFiles: { get: () => files } })
  assert.deepEqual(live.localDocsFiles, ['群梗摘录.md'])
  files = ['  a.md  ', '', null, 'b.md']
  assert.deepEqual(live.localDocsFiles, ['a.md', 'b.md'], 'map String/trim/filter Boolean on each read')
  files = 'not-an-array'
  assert.deepEqual(live.localDocsFiles, ['群梗摘录.md'], 'non-array falls back to the default list')

  const privateRecord = normalizeMessageEvent({
    post_type: 'message', message_type: 'private', user_id: 20001, message_id: 1, time: 1, message: 'x',
  }, { selfId: '10000' })
  const groupRecord = normalizeMessageEvent({
    post_type: 'message', message_type: 'group', group_id: 30001, user_id: 20001, message_id: 2, time: 1, message: 'x',
  }, { selfId: '10000' })
  const lists = { allowUsers: [], allowGroups: [], denyUsers: [], denyGroups: [] }
  const access = resolveConfig(Object.fromEntries(
    VOLATILE_SET_FIELDS.map(key => [key, { get: () => lists[key] }]),
  ))
  for (const key of VOLATILE_SET_FIELDS) {
    assert.equal(Config.dict[key].meta.volatile, true, `${key} is volatile`)
    assert.ok(access[key] instanceof Set, `${key} keeps the Set interface`)
    assert.equal(access[key].size, 0)
  }
  assert.equal(passesAccess(access, privateRecord), true)
  lists.allowUsers = [' 20001 ', '']
  assert.equal(access.allowUsers.has('20001'), true, 'trimmed ids apply without reload')
  assert.equal(access.allowUsers.size, 1)
  assert.equal(passesAccess(access, privateRecord), true)
  lists.allowUsers = ['99999']
  assert.equal(passesAccess(access, privateRecord), false, 'Set rebuilds on each read, no caching')
  lists.allowUsers = []
  lists.denyGroups = ['30001']
  assert.equal(passesAccess(access, groupRecord), false)
  assert.equal(passesAccess(access, privateRecord), true)
  lists.denyGroups = []
  lists.allowGroups = ['30001']
  assert.equal(passesAccess(access, groupRecord), true)
  lists.allowGroups = ['30002']
  assert.equal(passesAccess(access, groupRecord), false)
  lists.allowGroups = []
  lists.denyUsers = ['20001']
  assert.equal(passesAccess(access, privateRecord), false)
  assert.equal(passesAccess(access, groupRecord), false)
})

test('transport/link/archive-location settings stay non-volatile (baked)', () => {
  for (const key of [
    'transport', 'listenHost', 'listenPort', 'listenPath', 'wsUrl', 'tokenEnv', 'token',
    'expectedSelfId', 'heartbeatIntervalMs', 'heartbeatTimeoutMs', 'reconnectMinMs',
    'reconnectMaxMs', 'cwd', 'historyFile', 'mediaDir', 'memeGalleryDir',
  ]) {
    assert.notEqual(Config.dict[key].meta.volatile, true, `${key} must stay baked`)
  }
})

test('API embedding settings are volatile, secret-marked and read live', () => {
  const validated = Config({})
  for (const key of [
    'apiEmbeddingEnabled', 'apiEmbeddingFormat', 'apiEmbeddingBaseUrl', 'apiEmbeddingModel',
    'apiEmbeddingKey', 'apiEmbeddingDimensions', 'apiEmbeddingTimeoutMs', 'apiEmbeddingBatchSize',
  ]) {
    assert.equal(Config.dict[key].meta.volatile, true, `${key} is volatile`)
    assert.equal(typeof validated[key].get, 'function', `${key} validates to a live holder`)
  }
  // Key: secret role, never a non-empty default; plaintext is resolved on read
  // for the in-process embedder while the settings surface masks it.
  assert.equal(Config.dict.apiEmbeddingKey.meta.role, 'secret')
  assert.equal(Config.dict.apiEmbeddingKey.meta.default, '')
  assert.equal(Config.dict.apiEmbeddingKey.meta.volatile, true)
  assert.equal(resolveConfig({}).apiEmbeddingKey, '')
  let key = '  sk-live-value  '
  const live = resolveConfig({ apiEmbeddingKey: { get: () => key } })
  assert.equal(live.apiEmbeddingKey, 'sk-live-value', 'resolved config exposes the plaintext key for the embedder')
  key = ''
  assert.equal(live.apiEmbeddingKey, '', 'key re-reads the live holder')

  // Defaults: disabled, openai format, no endpoint/model, dims 0 (provider default), 30s, batch 16.
  const defaults = resolveConfig({})
  assert.equal(defaults.apiEmbeddingEnabled, false)
  assert.equal(defaults.apiEmbeddingFormat, 'openai')
  assert.equal(defaults.apiEmbeddingBaseUrl, '')
  assert.equal(defaults.apiEmbeddingModel, '')
  assert.equal(defaults.apiEmbeddingDimensions, 0)
  assert.equal(defaults.apiEmbeddingTimeoutMs, 30_000)
  assert.equal(defaults.apiEmbeddingBatchSize, 16)
  assert.equal(Config.dict.apiEmbeddingFormat.meta.default, 'openai')

  // Live switches: enabled is strict-true, format is normalized to the two wire formats,
  // base URL/model are trimmed, numbers clamp to the documented ranges.
  let enabled = false
  let format = 'dashscope'
  let baseUrl = '  https://example.test/v1  '
  let model = '  text-embedding-3-small  '
  let dimensions = 512
  let timeoutMs = 60_000
  let batchSize = 4
  const liveAll = resolveConfig({
    apiEmbeddingEnabled: { get: () => enabled },
    apiEmbeddingFormat: { get: () => format },
    apiEmbeddingBaseUrl: { get: () => baseUrl },
    apiEmbeddingModel: { get: () => model },
    apiEmbeddingDimensions: { get: () => dimensions },
    apiEmbeddingTimeoutMs: { get: () => timeoutMs },
    apiEmbeddingBatchSize: { get: () => batchSize },
  })
  assert.equal(liveAll.apiEmbeddingEnabled, false)
  enabled = 'yes'
  assert.equal(liveAll.apiEmbeddingEnabled, false, 'non-boolean truthy is not enabled')
  enabled = true
  assert.equal(liveAll.apiEmbeddingEnabled, true)
  assert.equal(liveAll.apiEmbeddingFormat, 'dashscope')
  format = 'openai'
  assert.equal(liveAll.apiEmbeddingFormat, 'openai')
  format = 'unsupported'
  assert.equal(liveAll.apiEmbeddingFormat, 'openai', 'unknown format falls back to openai')
  assert.equal(liveAll.apiEmbeddingBaseUrl, 'https://example.test/v1')
  assert.equal(liveAll.apiEmbeddingModel, 'text-embedding-3-small')
  assert.equal(liveAll.apiEmbeddingDimensions, 512)
  dimensions = 9_999
  assert.equal(liveAll.apiEmbeddingDimensions, 4_096, 'dimensions clamp high')
  dimensions = -3
  assert.equal(liveAll.apiEmbeddingDimensions, 0, 'dimensions clamp low')
  timeoutMs = 10
  assert.equal(liveAll.apiEmbeddingTimeoutMs, 1_000, 'timeout clamps low')
  timeoutMs = 999_999
  assert.equal(liveAll.apiEmbeddingTimeoutMs, 120_000, 'timeout clamps high')
  batchSize = 0
  assert.equal(liveAll.apiEmbeddingBatchSize, 1, 'batch size clamps low')
  batchSize = 99_999
  assert.equal(liveAll.apiEmbeddingBatchSize, 2_048, 'batch size clamps high')
})

test('jev decision settings are volatile, secret-marked and read live', () => {
  const validated = Config({})
  for (const key of [
    'jevEnabled', 'jevBaseUrl', 'jevModel', 'jevKey', 'jevTimeoutMs', 'jevScoreThreshold',
  ]) {
    assert.equal(Config.dict[key].meta.volatile, true, `${key} is volatile`)
    assert.equal(typeof validated[key].get, 'function', `${key} validates to a live holder`)
  }
  // Key: secret role, never a non-empty default; plaintext is resolved on read
  // for the in-process client while the settings surface masks it.
  assert.equal(Config.dict.jevKey.meta.role, 'secret')
  assert.equal(Config.dict.jevKey.meta.default, '')
  assert.equal(Config.dict.jevKey.meta.volatile, true)
  assert.equal(resolveConfig({}).jevKey, '')
  let key = '  sk-ws-live-value  '
  const live = resolveConfig({ jevKey: { get: () => key } })
  assert.equal(live.jevKey, 'sk-ws-live-value', 'resolved config exposes the plaintext key for the jev client')
  key = ''
  assert.equal(live.jevKey, '', 'key re-reads the live holder')

  // Defaults: disabled, no endpoint/model/key, 10s timeout, 0.5 threshold.
  const defaults = resolveConfig({})
  assert.equal(defaults.jevEnabled, false)
  assert.equal(defaults.jevBaseUrl, '')
  assert.equal(defaults.jevModel, '')
  assert.equal(defaults.jevTimeoutMs, 10_000)
  assert.equal(defaults.jevScoreThreshold, 0.5)
  assert.equal(Config.dict.jevEnabled.meta.default, false)
  assert.equal(Config.dict.jevTimeoutMs.meta.default, 10_000)
  assert.equal(Config.dict.jevScoreThreshold.meta.default, 0.5)
  assert.equal(resolveConfig({ jevEnabled: 'yes' }).jevEnabled, false, 'only literal true enables jev')
  assert.equal(resolveConfig({ jevEnabled: true }).jevEnabled, true)

  // Live switches: enabled is strict-true, base URL/model/key are trimmed,
  // timeout clamps (integer), threshold keeps its float and clamps to 0..1.
  let enabled = false
  let baseUrl = '  https://bailian.example.test/api/v1/systemone  '
  let model = '  jev-model-a  '
  let timeoutMs = 60_000
  let threshold = 0.75
  const liveAll = resolveConfig({
    jevEnabled: { get: () => enabled },
    jevBaseUrl: { get: () => baseUrl },
    jevModel: { get: () => model },
    jevKey: { get: () => key },
    jevTimeoutMs: { get: () => timeoutMs },
    jevScoreThreshold: { get: () => threshold },
  })
  assert.equal(liveAll.jevEnabled, false)
  enabled = 'yes'
  assert.equal(liveAll.jevEnabled, false, 'non-boolean truthy is not enabled')
  enabled = true
  assert.equal(liveAll.jevEnabled, true)
  assert.equal(liveAll.jevBaseUrl, 'https://bailian.example.test/api/v1/systemone', 'endpoint URL is trimmed but not rewritten')
  assert.equal(liveAll.jevModel, 'jev-model-a')
  assert.equal(liveAll.jevTimeoutMs, 60_000)
  threshold = 0.37
  assert.equal(liveAll.jevScoreThreshold, 0.37, 'float threshold is preserved, not truncated')
  threshold = 0.5
  assert.equal(liveAll.jevScoreThreshold, 0.5)
  threshold = 2
  assert.equal(liveAll.jevScoreThreshold, 1, 'threshold clamps high')
  threshold = -0.2
  assert.equal(liveAll.jevScoreThreshold, 0, 'threshold clamps low')
  timeoutMs = 10
  assert.equal(liveAll.jevTimeoutMs, 1_000, 'timeout clamps low')
  timeoutMs = 999_999
  assert.equal(liveAll.jevTimeoutMs, 120_000, 'timeout clamps high')
  timeoutMs = 12_345.9
  assert.equal(liveAll.jevTimeoutMs, 12_345, 'timeout truncates to an integer')
})

test('local embedding switch is a volatile default-on boolean read live', () => {
  const validated = Config({})
  assert.equal(Config.dict.localEmbeddingEnabled.meta.volatile, true, 'localEmbeddingEnabled is volatile')
  assert.equal(Config.dict.localEmbeddingEnabled.meta.default, true, 'local models stay on by default')
  assert.equal(typeof validated.localEmbeddingEnabled.get, 'function', 'validates to a live holder')
  assert.equal(resolveConfig({}).localEmbeddingEnabled, true, 'default on')
  assert.equal(resolveConfig({ localEmbeddingEnabled: undefined }).localEmbeddingEnabled, true, 'absent means default-on')
  assert.equal(resolveConfig({ localEmbeddingEnabled: 'yes' }).localEmbeddingEnabled, true, 'only an explicit false turns it off')
  assert.equal(resolveConfig({ localEmbeddingEnabled: false }).localEmbeddingEnabled, false, 'explicit false is honoured')

  let enabled = false
  const live = resolveConfig({ localEmbeddingEnabled: { get: () => enabled } })
  assert.equal(live.localEmbeddingEnabled, false, 'reads the live holder')
  enabled = true
  assert.equal(live.localEmbeddingEnabled, true, 're-reads on each access')
  enabled = undefined
  assert.equal(live.localEmbeddingEnabled, true, 'undefined means default-on (only explicit false disables)')
  enabled = 0
  assert.equal(live.localEmbeddingEnabled, true, 'non-false falsy value is not an explicit off')

  // The two switches are independent: local off does not enable/disable the API one.
  const both = resolveConfig({
    localEmbeddingEnabled: { get: () => false },
    apiEmbeddingEnabled: { get: () => false },
  })
  assert.equal(both.localEmbeddingEnabled, false)
  assert.equal(both.apiEmbeddingEnabled, false)
})

test('memoryInjectEnabled is a volatile strict-true default-off switch read live', () => {
  const validated = Config({})
  assert.equal(Config.dict.memoryInjectEnabled.meta.volatile, true, 'memoryInjectEnabled is volatile')
  assert.equal(Config.dict.memoryInjectEnabled.meta.default, false, 'per-turn MEMORY.md injection is off by default')
  assert.equal(typeof validated.memoryInjectEnabled.get, 'function', 'validates to a live holder')
  assert.equal(validated.memoryInjectEnabled.get(), false, 'the validated default holder reads false')
  assert.match(Config.dict.memoryInjectEnabled.meta.description, /memoryPromptMaxBytes/)
  assert.match(Config.dict.memoryInjectEnabled.meta.description, /qq_memory read\/search/)
  assert.match(Config.dict.memoryInjectEnabled.meta.description, /Volatile/i)

  // Eager path: absent, null and every non-true value stay off; only literal true enables.
  assert.equal(resolveConfig({}).memoryInjectEnabled, false, 'default off')
  assert.equal(resolveConfig({ memoryInjectEnabled: undefined }).memoryInjectEnabled, false, 'absent means default-off')
  assert.equal(resolveConfig({ memoryInjectEnabled: null }).memoryInjectEnabled, false, 'null means default-off')
  assert.equal(resolveConfig({ memoryInjectEnabled: false }).memoryInjectEnabled, false)
  for (const loose of ['true', 'yes', 1, 0, {}, []]) {
    assert.equal(resolveConfig({ memoryInjectEnabled: loose }).memoryInjectEnabled, false, `plain ${JSON.stringify(loose)} is not true`)
  }
  assert.equal(resolveConfig({ memoryInjectEnabled: true }).memoryInjectEnabled, true, 'explicit true enables')

  // Live holder: re-read on each access, strict-true semantics.
  let enabled = false
  const live = resolveConfig({ memoryInjectEnabled: { get: () => enabled } })
  assert.equal(live.memoryInjectEnabled, false, 'reads the live holder')
  enabled = true
  assert.equal(live.memoryInjectEnabled, true, 're-reads on each access')
  enabled = false
  assert.equal(live.memoryInjectEnabled, false, 'flips back live')
  for (const loose of [undefined, null, 'yes', 1, 'true', {}, []]) {
    enabled = loose
    assert.equal(live.memoryInjectEnabled, false, `live ${String(loose)} is not true`)
  }
  enabled = true
  assert.equal(live.memoryInjectEnabled, true)

  // The switch is independent from auto-recall and the memory budget fields.
  const independent = resolveConfig({ memoryInjectEnabled: false, autoMemoryRecallEnabled: true, autoMemoryRecallSlangEnabled: true })
  assert.equal(independent.autoMemoryRecallEnabled, true)
  assert.equal(independent.autoMemoryRecallSlangEnabled, true)
  assert.equal(independent.memoryPromptMaxBytes, 8_192)
  assert.equal(independent.memoryMaxBytes, 262_144)
  assert.equal(Config.dict.memoryPromptMaxBytes.meta.default, 8_192)
})

test('frameworkPromptEnabled is a volatile default-on supervisor-only switch read live', () => {
  const validated = Config({})
  assert.equal(Config.dict.frameworkPromptEnabled.meta.volatile, true, 'frameworkPromptEnabled is volatile')
  assert.equal(Config.dict.frameworkPromptEnabled.meta.default, true, 'the DSH framework prompt layer stays on by default')
  assert.equal(typeof validated.frameworkPromptEnabled.get, 'function', 'validates to a live holder')
  assert.equal(validated.frameworkPromptEnabled.get(), true, 'the validated default holder reads true')
  assert.match(Config.dict.frameworkPromptEnabled.meta.description, /supervisor-only/i)
  assert.match(Config.dict.frameworkPromptEnabled.meta.description, /other DSH sessions and agents are unaffected/i)
  assert.match(Config.dict.frameworkPromptEnabled.meta.description, /Volatile/i)

  // Eager path: default-on, only an explicit false turns the layer off.
  assert.equal(resolveConfig({}).frameworkPromptEnabled, true, 'default on')
  assert.equal(resolveConfig({ frameworkPromptEnabled: undefined }).frameworkPromptEnabled, true, 'absent means default-on')
  assert.equal(resolveConfig({ frameworkPromptEnabled: null }).frameworkPromptEnabled, true, 'null means default-on')
  assert.equal(resolveConfig({ frameworkPromptEnabled: true }).frameworkPromptEnabled, true)
  assert.equal(resolveConfig({ frameworkPromptEnabled: false }).frameworkPromptEnabled, false, 'explicit false turns the layer off')
  for (const loose of ['false', 'yes', 0, 1, {}, []]) {
    assert.equal(resolveConfig({ frameworkPromptEnabled: loose }).frameworkPromptEnabled, true, `plain ${JSON.stringify(loose)} is not an explicit off`)
  }

  // Live holder: re-read on each access; undefined/non-boolean means default-on.
  let enabled = false
  const live = resolveConfig({ frameworkPromptEnabled: { get: () => enabled } })
  assert.equal(live.frameworkPromptEnabled, false, 'reads the live holder')
  enabled = true
  assert.equal(live.frameworkPromptEnabled, true, 're-reads on each access')
  enabled = false
  assert.equal(live.frameworkPromptEnabled, false, 'flips back live')
  for (const loose of [undefined, null, 'yes', 1, 'true', {}, []]) {
    enabled = loose
    assert.equal(live.frameworkPromptEnabled, true, `live ${String(loose)} means default-on unless strictly false`)
  }
  enabled = false
  assert.equal(live.frameworkPromptEnabled, false)

  // The switch is independent from memoryInjected and from the tool surfaces.
  const independent = resolveConfig({ frameworkPromptEnabled: false, memoryInjectEnabled: true })
  assert.equal(independent.frameworkPromptEnabled, false)
  assert.equal(independent.memoryInjectEnabled, true)
  assert.equal(resolveConfig({}).memoryInjectEnabled, false, 'memoryInjectEnabled default is unchanged')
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
