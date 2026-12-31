import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

function loadClientModule() {
  const source = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
  let definition
  const sandbox = { window: { __ModuleLoader__: { load(value) { definition = value } } } }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  assert.ok(definition, 'client.js must register a module with window.__ModuleLoader__.load')
  return definition
}

/**
 * The factory closes over the vm realm, so its arrays/objects come from a
 * different realm than this one. Re-realm plain JSON values before strict
 * deep comparisons (assert.deepStrictEqual checks prototypes).
 */
const realm = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value))

/** The fake React the lazy-CJS factory receives; only these hooks may be used. */
const fakeReact = {
  createElement: () => null,
  Fragment: Symbol('Fragment'),
  useCallback: fn => fn,
  useEffect: () => {},
  useRef: value => ({ current: value }),
  useState: value => [typeof value === 'function' ? value() : value, () => {}],
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
}

function loadExports() {
  const definition = loadClientModule()
  return definition.factory(name => {
    if (name === 'react') return fakeReact
    throw new Error(`unexpected require ${name}`)
  })
}

test('client module registers the QQ supervisor settings section', () => {
  const definition = loadClientModule()
  assert.equal(definition.id, 'dsh-qq-supervisor')
  const exports = definition.factory(name => {
    if (name === 'react') return fakeReact
    throw new Error(`unexpected require ${name}`)
  })
  assert.equal(typeof exports.apply, 'function')
  assert.deepEqual(Array.from(exports.inject), ['slots', 'locale', 'configForms'])

  let formId
  let dictionary
  let slot
  const t = key => key
  const ctx = {
    effect(run) { return run() },
    locale: {
      bind: () => t,
      register(namespace, values) { dictionary = { namespace, values }; return () => {} },
    },
    configForms: { get(id) { formId = id; return {} } },
    slots: {
      inject(_name, register) { return register() },
      register(options, component) { slot = { options, component }; return () => {} },
    },
  }
  exports.apply(ctx)

  assert.equal(formId, 'qq-supervisor')
  assert.equal(slot.options.name, 'settings.section')
  assert.equal(slot.options.id, 'qq-supervisor')
  assert.equal(slot.options.order, 60)
  assert.equal(slot.options.locale, 'qqSupervisorSettings')
  assert.equal(typeof slot.options.inject, 'function')
  assert.equal(typeof slot.component, 'function')
  assert.equal(dictionary.namespace, 'qqSupervisorSettings')
  for (const id of ['default', 'whale-tsundere', 'whale-live', 'whale-musume', 'custom']) {
    assert.ok(dictionary.values.zh, 'zh dictionary exists')
    assert.ok(dictionary.values.en, 'en dictionary exists')
    const key = `preset${id.split('-').map(part => part[0].toUpperCase() + part.slice(1)).join('')}`
    assert.equal(typeof dictionary.values.zh[key], 'string', key)
    assert.equal(typeof dictionary.values.en[key], 'string', key)
  }
  for (const key of [
    'personaSection',
    'presetHint',
    'promptLabel',
    'promptHint',
    'promptEmpty',
    'operatingSection',
    'operatingHint',
    'operatingEmpty',
    'memorySection',
    'memoryHint',
    'stickerSection',
    'stickerDirLabel',
    'stickerDirHint',
    'stickerDirEmpty',
    'workspaceSection',
    'workspaceHint',
    'workspaceRootLabel',
    'workspaceRootHint',
    'workspaceRelocate',
    'workspaceRelocatedHistory',
    'workspaceRelocatedHistoryArchived',
    'workspaceFilesLabel',
    'workspaceFilesHint',
    'workspaceFilterPlaceholder',
    'workspaceEditorLabel',
    'workspaceNewLabel',
    'workspaceNewHint',
    'workspaceNoSelection',
    'workspaceNewDraft',
    'workspaceEmptyPath',
    'workspaceRootEmpty',
    'workspaceBinary',
    'workspaceTooLarge',
    'workspaceReadFailed',
    'workspaceUnavailable',
    'workspaceLoading',
    'workspaceBusy',
    'workspaceSave',
    'workspaceSaving',
    'workspaceReload',
    'workspaceReloaded',
    'workspaceSavedFile',
    'workspaceSavedMemory',
    'workspaceSavedPersona',
    'workspaceSavedNew',
    'workspaceConflict',
    'workspaceDirty',
    'workspaceDiscardConfirm',
    'workspaceSpecialMemoryHint',
    'workspaceSpecialPersonaHint',
    'workspaceSpecialFileHint',
    'resetSlot',
    'resetToDefault',
    'resetDone',
    'resetBlocked',
  ]) {
    assert.equal(typeof dictionary.values.zh[key], 'string', `zh ${key}`)
    assert.equal(typeof dictionary.values.en[key], 'string', `en ${key}`)
  }
  assert.match(dictionary.values.zh.memoryHint, /\{\{memory\}\}/)
  assert.match(dictionary.values.en.memoryHint, /\{\{memory\}\}/)
  assert.equal(typeof dictionary.values.zh.save, 'string')
})

test('console dictionaries cover tabs, groups, guide, connection and every field', () => {
  const exports = loadExports()
  let dictionary
  const ctx = {
    effect(run) { return run() },
    locale: {
      bind: () => key => key,
      register(namespace, values) { dictionary = values; return () => {} },
    },
    configForms: { get() { return {} } },
    slots: { inject(_name, register) { return register() }, register() { return () => {} } },
  }
  exports.apply(ctx)
  const keys = [
    // chrome & tabs
    'tabsLabel', 'tabOverview', 'tabPersona', 'tabPrompts', 'tabBehavior', 'tabAccess',
    'tabRecall', 'tabMedia', 'tabWorkspace', 'tabConnection',
    'discard', 'discarded', 'invalidNumber', 'invalidInteger', 'invalidRange', 'invalidOption',
    'fieldLocked', 'fieldLockedHint', 'legacyNotice',
    'statusLoading', 'statusUnavailable', 'connConnected', 'connDisconnected', 'connUnknown',
    // overview & guide
    'overviewStatusTitle', 'overviewRefresh', 'statOnebot', 'statSelfId', 'statWorkspace',
    'statPersona', 'statWorker', 'statArchive', 'statBacklog',
    'workerRunning', 'workerReady', 'workerIdle', 'valueUnknown', 'valueYes', 'valueNo',
    'guideTitle', 'guideIntro', 'guideDismiss', 'guideExpand',
    'guideStep1Title', 'guideStep1Body', 'guideStep2Title', 'guideStep2Body',
    'guideStep3Title', 'guideStep3Body', 'guideStep4Title', 'guideStep4Body',
    'guideOpenTab', 'guideDone', 'guideTodo', 'guideAllDone',
    // groups
    'promptsBudgetGroup', 'behaviorDigestGroup', 'behaviorSendGroup', 'styleGateGroup', 'styleGateGroupHint',
    'jevGroup', 'jevWarning', 'jevKeySet', 'jevKeyUnset', 'jevKeyHintSet', 'jevKeyHintUnset',
    'accessHint', 'recallSwitchGroup', 'recallAdvancedGroup', 'recallAdvancedHint',
    'mediaDownloadGroup', 'mediaStickerGroup', 'mediaGalleryGroup', 'modelPathsGroup', 'modelPathsWarning',
    'apiEmbeddingGroup', 'apiEmbeddingWarning',
    'apiEmbeddingKeySet', 'apiEmbeddingKeyUnset', 'apiEmbeddingKeyHintSet', 'apiEmbeddingKeyHintUnset',
    'listAdd', 'listRemove', 'listEmpty', 'listRowAria',
    // connection tab
    'connectionTitle', 'connectionHint', 'connTransport', 'connTransportServer', 'connTransportClient',
    'connListenHost', 'connListenPort', 'connListenPath', 'connWsUrl', 'connExpectedSelfId',
    'connTokenSource', 'connTokenEnv', 'connTokenConfig', 'connTokenNone',
    'napcatGuideTitle', 'napcatGuideBody',
  ]
  const { FIELDS, TAB_DEFS } = exports.__test
  for (const name of Object.keys(FIELDS)) keys.push(`field_${name}`, `hint_${name}`)
  keys.push('field_memeGalleryDir', 'hint_memeGalleryDir')
  for (const def of TAB_DEFS) {
    keys.push(`tab${def.id.charAt(0).toUpperCase()}${def.id.slice(1)}`)
  }
  for (const key of keys) {
    assert.equal(typeof dictionary.zh[key], 'string', `zh ${key}`)
    assert.equal(typeof dictionary.en[key], 'string', `en ${key}`)
    assert.ok(dictionary.zh[key].length > 0, `zh ${key} non-empty`)
    assert.ok(dictionary.en[key].length > 0, `en ${key} non-empty`)
  }
  // zh/en key sets stay in lockstep.
  assert.deepEqual(realm(Object.keys(dictionary.zh).sort()), Object.keys(dictionary.en).sort())
  // The guide names the default reverse-WS address and the range copy keeps placeholders.
  assert.match(dictionary.zh.guideStep1Body, /ws:\/\/127\.0\.0\.1:6199\/ws/)
  assert.match(dictionary.en.guideStep1Body, /ws:\/\/127\.0\.0\.1:6199\/ws/)
  assert.match(dictionary.zh.invalidRange, /\{min\}/)
  assert.match(dictionary.en.invalidRange, /\{max\}/)
})

test('nine tabs partition the editable field groups without overlap', () => {
  const { TAB_DEFS, FIELDS } = loadExports().__test
  assert.deepEqual(realm(TAB_DEFS.map(def => def.id)), [
    'overview', 'persona', 'prompts', 'behavior', 'access', 'recall', 'media', 'workspace', 'connection',
  ])
  const seen = new Set()
  for (const def of TAB_DEFS) {
    for (const name of def.fields) {
      assert.ok(!seen.has(name), `field ${name} appears in two tabs`)
      seen.add(name)
    }
  }
  // Every generic field belongs to exactly one save group; persona/template
  // fields are handled by their dedicated editors but still listed.
  for (const name of Object.keys(FIELDS)) {
    assert.ok(seen.has(name), `field ${name} missing from tab groups`)
  }
  // Read-only tabs never carry save fields.
  for (const id of ['overview', 'workspace', 'connection']) {
    assert.equal(TAB_DEFS.find(def => def.id === id).fields.length, 0)
  }
})

test('legacy live-field fallback is the complete 17-field list', () => {
  const { LEGACY_LIVE_FIELDS, resolveLiveFields } = loadExports().__test
  assert.deepEqual(realm([...LEGACY_LIVE_FIELDS].sort()), [
    'personaPreset', 'personaPrompt', 'personaDefaultPrompt', 'personaWhaleTsunderePrompt',
    'personaWhaleLivePrompt', 'personaWhaleMusumePrompt', 'operatingPrompt', 'memoryPrompt',
    'remindMissingSend', 'styleGateEnabled', 'styleMaxChars', 'styleMaxConsecutiveText',
    'memoryMaxBytes', 'autoMemoryRecallEnabled', 'autoMemoryRecallSlangEnabled',
    'autoHistoryRecallEnabled', 'stickerDir',
  ].sort())
  assert.equal(LEGACY_LIVE_FIELDS.length, 17)
  for (const payload of [null, undefined, {}, { ok: true }, { liveFields: 'nope' }, { liveFields: 42 }]) {
    const resolved = resolveLiveFields(payload)
    assert.equal(resolved.legacy, true)
    assert.deepEqual(realm([...resolved.fields].sort()), realm([...LEGACY_LIVE_FIELDS].sort()))
  }
  const live = resolveLiveFields({ ok: true, liveFields: ['digestIntervalMs', 'allowUsers', '', 7, null] })
  assert.equal(live.legacy, false)
  assert.deepEqual(realm([...live.fields].sort()), ['allowUsers', 'digestIntervalMs'])
  // An explicitly empty live list is authoritative: nothing is editable.
  const empty = resolveLiveFields({ ok: true, liveFields: [] })
  assert.equal(empty.legacy, false)
  assert.equal(empty.fields.size, 0)
})

test('volatile fields can be read off the describe-mirror schema envelope', () => {
  const { volatileFieldsFromSchema, LEGACY_LIVE_FIELDS } = loadExports().__test
  // schema.toJSON() wire shape: { uid, refs: { [uid]: node, ... } } with a number uid.
  const envelope = {
    uid: 1,
    refs: {
      1: { type: 'object', meta: {}, dict: { digestIntervalMs: 2, transport: 3, allowUsers: 4 } },
      2: { type: 'number', meta: { volatile: true, default: 300000 } },
      3: { type: 'string', meta: { default: 'server' } },
      4: { type: 'array', meta: { volatile: true }, inner: 5 },
    },
  }
  assert.deepEqual(realm(volatileFieldsFromSchema(envelope)), ['digestIntervalMs', 'allowUsers'])
  // A plain nested envelope (no refs) is accepted too.
  assert.deepEqual(realm(volatileFieldsFromSchema({
    meta: {}, dict: { personaPreset: { meta: { volatile: true } }, transport: { meta: {} } },
  })), ['personaPreset'])
  // Unreadable envelopes return null so the caller keeps its legacy fallback.
  for (const bad of [null, undefined, {}, { uid: 1, refs: {} }, { meta: {}, dict: null }]) {
    assert.equal(volatileFieldsFromSchema(bad), null)
  }
  // The real Host envelope also marks every legacy field volatile; sanity-check the names exist.
  assert.ok(LEGACY_LIVE_FIELDS.every(name => typeof name === 'string'))
})

test('field gating requires live membership, writable document, and non-baked field', () => {
  const { isFieldEditable, BAKED_FIELDS } = loadExports().__test
  const live = new Set(['digestIntervalMs', 'transport'])
  assert.equal(isFieldEditable('digestIntervalMs', live, true), true)
  assert.equal(isFieldEditable('digestIntervalMs', live, false), false)
  assert.equal(isFieldEditable('pokeDebounceMs', live, true), false)
  assert.equal(isFieldEditable('digestIntervalMs', null, true), false)
  // Baked connection/lifecycle fields stay locked even if a Host lists them.
  for (const baked of BAKED_FIELDS) {
    assert.equal(isFieldEditable(baked, new Set(BAKED_FIELDS), true), false, baked)
  }
  for (const required of ['transport', 'listenHost', 'listenPort', 'listenPath', 'wsUrl', 'tokenEnv', 'token', 'expectedSelfId', 'memeGalleryDir', 'cwd']) {
    assert.ok(BAKED_FIELDS.includes(required), `baked ${required}`)
  }
})

test('numeric drafts parse like the host settings-form: clear/set/invalid', () => {
  const { parseNumericDraft, FIELDS } = loadExports().__test
  const spec = FIELDS.digestIntervalMs
  assert.deepEqual(realm(parseNumericDraft('', spec)), { kind: 'clear' })
  assert.deepEqual(realm(parseNumericDraft('   ', spec)), { kind: 'clear' })
  assert.deepEqual(realm(parseNumericDraft('60000', spec)), { kind: 'set', value: 60000 })
  assert.deepEqual(realm(parseNumericDraft(' 60000 ', spec)), { kind: 'set', value: 60000 })
  assert.deepEqual(realm(parseNumericDraft('abc', spec)), { kind: 'invalid', reason: 'invalidNumber' })
  assert.deepEqual(realm(parseNumericDraft('1.5', spec)), { kind: 'invalid', reason: 'invalidInteger' })
  assert.deepEqual(realm(parseNumericDraft('999', spec)), { kind: 'invalid', reason: 'invalidRange' })
  assert.deepEqual(realm(parseNumericDraft('86400001', spec)), { kind: 'invalid', reason: 'invalidRange' })
  const similarity = FIELDS.autoMemoryRecallMinSimilarity
  assert.deepEqual(realm(parseNumericDraft('0.6', similarity)), { kind: 'set', value: 0.6 })
  assert.deepEqual(realm(parseNumericDraft('0.44', similarity)), { kind: 'invalid', reason: 'invalidRange' })
  assert.deepEqual(realm(parseNumericDraft('0.96', similarity)), { kind: 'invalid', reason: 'invalidRange' })
  // Every numeric field carries schema bounds and a default placeholder.
  for (const [name, field] of Object.entries(FIELDS)) {
    if (field.type !== 'number') continue
    assert.equal(typeof field.def, 'number', `${name} default`)
    assert.equal(typeof field.min, 'number', `${name} min`)
    assert.equal(typeof field.max, 'number', `${name} max`)
    assert.ok(field.def >= field.min && field.def <= field.max, `${name} default within bounds`)
  }
})

test('savedBoolean mirrors resolveConfig live getters', () => {
  const { savedBoolean } = loadExports().__test
  assert.equal(savedBoolean('remindMissingSend', undefined), true)
  assert.equal(savedBoolean('remindMissingSend', false), false)
  assert.equal(savedBoolean('remindMissingSend', true), true)
  assert.equal(savedBoolean('styleGateEnabled', undefined), false)
  assert.equal(savedBoolean('styleGateEnabled', true), true)
  assert.equal(savedBoolean('styleGateEnabled', false), false)
  assert.equal(savedBoolean('mediaDownloadAmbient', undefined), false)
  assert.equal(savedBoolean('mediaDownloadAmbient', true), true)
  assert.equal(savedBoolean('apiEmbeddingEnabled', undefined), false)
  assert.equal(savedBoolean('apiEmbeddingEnabled', true), true)
  assert.equal(savedBoolean('apiEmbeddingEnabled', false), false)
  assert.equal(savedBoolean('localEmbeddingEnabled', undefined), true)
  assert.equal(savedBoolean('localEmbeddingEnabled', true), true)
  assert.equal(savedBoolean('localEmbeddingEnabled', false), false)
})

test('local embedding switch registers on the media tab as a default-on boolean', () => {
  const { FIELDS, TAB_DEFS, isSecretField } = loadExports().__test
  const exports = loadExports()
  let dictionary
  const ctx = {
    effect(run) { return run() },
    locale: {
      bind: () => key => key,
      register(namespace, values) { dictionary = values; return () => {} },
    },
    configForms: { get() { return {} } },
    slots: { inject(_name, register) { return register() }, register() { return () => {} } },
  }
  exports.apply(ctx)
  assert.ok(FIELDS.localEmbeddingEnabled, 'FIELDS.localEmbeddingEnabled exists')
  assert.deepEqual(realm(FIELDS.localEmbeddingEnabled), { type: 'boolean', def: true })
  assert.equal(isSecretField('localEmbeddingEnabled'), false, 'local switch is not a secret field')
  const media = TAB_DEFS.find(def => def.id === 'media')
  assert.ok(media.fields.includes('localEmbeddingEnabled'), 'localEmbeddingEnabled in media tab')
  for (const def of TAB_DEFS) {
    if (def.id === 'media') continue
    assert.ok(!def.fields.includes('localEmbeddingEnabled'), 'localEmbeddingEnabled only in media')
  }
  // No other tab save group duplicates it.
  const owners = TAB_DEFS.filter(def => def.fields.includes('localEmbeddingEnabled'))
  assert.equal(owners.length, 1, 'exactly one tab owns localEmbeddingEnabled')
  // zh/en dictionary keys stay in lockstep for the new field/hint.
  assert.equal(typeof dictionary.zh.field_localEmbeddingEnabled, 'string')
  assert.equal(typeof dictionary.en.field_localEmbeddingEnabled, 'string')
  assert.equal(typeof dictionary.zh.hint_localEmbeddingEnabled, 'string')
  assert.equal(typeof dictionary.en.hint_localEmbeddingEnabled, 'string')
  assert.ok(dictionary.zh.field_localEmbeddingEnabled.length > 0)
  assert.ok(dictionary.en.field_localEmbeddingEnabled.length > 0)
  assert.ok(dictionary.zh.field_localEmbeddingEnabled.includes('本地'))
  assert.ok(dictionary.en.field_localEmbeddingEnabled.toLowerCase().includes('local embedding'))
})

test('API embedding fields register on the media tab with a marked secret key', () => {
  const { FIELDS, TAB_DEFS, isSecretField, secretFieldSet, fieldOptions } = loadExports().__test
  const names = [
    'apiEmbeddingEnabled', 'apiEmbeddingFormat', 'apiEmbeddingBaseUrl', 'apiEmbeddingModel',
    'apiEmbeddingKey', 'apiEmbeddingDimensions', 'apiEmbeddingTimeoutMs', 'apiEmbeddingBatchSize',
  ]
  for (const name of names) assert.ok(FIELDS[name], `FIELDS.${name} exists`)
  const media = TAB_DEFS.find(def => def.id === 'media')
  for (const name of names) assert.ok(media.fields.includes(name), `${name} in media tab`)
  // None of them leaked into another tab's save group.
  for (const def of TAB_DEFS) {
    if (def.id === 'media') continue
    for (const name of names) assert.ok(!def.fields.includes(name), `${name} only in media`)
  }
  // Types/defaults/bounds mirror the config schema contract.
  assert.equal(FIELDS.apiEmbeddingEnabled.type, 'boolean')
  assert.equal(FIELDS.apiEmbeddingEnabled.def, false)
  assert.equal(FIELDS.apiEmbeddingFormat.type, 'text')
  assert.equal(FIELDS.apiEmbeddingFormat.def, 'openai')
  assert.equal(FIELDS.apiEmbeddingBaseUrl.type, 'text')
  assert.equal(FIELDS.apiEmbeddingBaseUrl.def, '')
  assert.equal(FIELDS.apiEmbeddingModel.type, 'text')
  assert.equal(FIELDS.apiEmbeddingModel.def, '')
  assert.equal(FIELDS.apiEmbeddingKey.type, 'text')
  assert.equal(FIELDS.apiEmbeddingKey.def, '')
  assert.deepEqual(realm(FIELDS.apiEmbeddingDimensions), { type: 'number', def: 0, min: 0, max: 4096, integer: true })
  assert.deepEqual(realm(FIELDS.apiEmbeddingTimeoutMs), { type: 'number', def: 30000, min: 1000, max: 120000, integer: true })
  assert.deepEqual(realm(FIELDS.apiEmbeddingBatchSize), { type: 'number', def: 16, min: 1, max: 2048, integer: true })
  // Secret marker: exactly the key field, recognized both from metadata and a Host view.secrets entry.
  assert.equal(FIELDS.apiEmbeddingKey.secret, true)
  for (const name of names) assert.equal(isSecretField(name), name === 'apiEmbeddingKey', `${name} secret marker`)
  const view = { namespaces: [{ ns: 'qq-supervisor', secrets: [{ path: ['apiEmbeddingKey'], set: true }] }] }
  assert.equal(isSecretField('apiEmbeddingKey', view), true)
  assert.equal(isSecretField('apiEmbeddingModel', view), false)
  assert.equal(secretFieldSet('apiEmbeddingKey', view), true)
  assert.equal(secretFieldSet('apiEmbeddingKey', { namespaces: [{ ns: 'qq-supervisor', secrets: [{ path: ['apiEmbeddingKey'], set: false }] }] }), false)
  // No secrets list published -> configured state is unknown (null), not false.
  assert.equal(secretFieldSet('apiEmbeddingKey', null), null)
  assert.equal(secretFieldSet('apiEmbeddingKey', { namespaces: [{ ns: 'qq-supervisor' }] }), null)
  // Fixed format choices are advertised for the select control, and only there.
  assert.deepEqual(realm(fieldOptions('apiEmbeddingFormat')), ['openai', 'dashscope'])
  assert.equal(fieldOptions('apiEmbeddingBaseUrl'), null)
  assert.deepEqual(realm(FIELDS.apiEmbeddingFormat.options), ['openai', 'dashscope'])
  // Schema-envelope fallback: union of const literals yields the same options.
  const envelopeView = {
    namespaces: [{
      ns: 'qq-supervisor',
      schema: {
        uid: 1,
        refs: {
          1: { type: 'object', meta: {}, dict: { apiEmbeddingFormat: 2, apiEmbeddingBaseUrl: 5 } },
          2: { type: 'union', meta: {}, list: [3, 4] },
          3: { type: 'const', meta: {}, value: 'openai' },
          4: { type: 'const', meta: {}, value: 'dashscope' },
          5: { type: 'string', meta: {} },
        },
      },
    }],
  }
  assert.deepEqual(realm(fieldOptions('apiEmbeddingFormat', envelopeView)), ['openai', 'dashscope'])
  assert.equal(fieldOptions('apiEmbeddingBaseUrl', envelopeView), null)
  // Sanity: an unrelated view doesn't change the metadata answer.
  assert.deepEqual(realm(fieldOptions('apiEmbeddingFormat', { namespaces: [] })), ['openai', 'dashscope'])
})

test('planTabOps writes only gated-live changed fields of one tab', () => {
  const { planTabOps, TAB_DEFS, LEGACY_LIVE_FIELDS } = loadExports().__test
  const behavior = TAB_DEFS.find(def => def.id === 'behavior')
  const legacy = new Set(LEGACY_LIVE_FIELDS)
  const base = {
    digestIntervalMs: 300000,
    remindMissingSend: true,
    styleGateEnabled: false,
    styleMaxChars: 40,
  }
  // Legacy Host: only the legacy fields produce ops; new volatile fields stay read-only.
  const drafts = {
    digestIntervalMs: '60000',
    remindMissingSend: false,
    styleMaxChars: '50',
    pokeDebounceMs: '1000',
  }
  const legacyPlan = planTabOps(behavior.fields, drafts, base, legacy, true)
  assert.equal(legacyPlan.invalid, false)
  assert.deepEqual(realm(legacyPlan.ops), [
    { op: 'set', path: ['remindMissingSend'], value: false },
    { op: 'set', path: ['styleMaxChars'], value: 50 },
  ])
  // Expanded Host: everything in liveFields writes; unchanged drafts write nothing.
  const expanded = new Set([...LEGACY_LIVE_FIELDS, 'digestIntervalMs', 'pokeDebounceMs'])
  const expandedPlan = planTabOps(behavior.fields, drafts, base, expanded, true)
  assert.equal(expandedPlan.invalid, false)
  assert.deepEqual(realm(expandedPlan.ops), [
    { op: 'set', path: ['digestIntervalMs'], value: 60000 },
    { op: 'set', path: ['pokeDebounceMs'], value: 1000 },
    { op: 'set', path: ['remindMissingSend'], value: false },
    { op: 'set', path: ['styleMaxChars'], value: 50 },
  ])
  // Read-only document: no ops at all.
  assert.deepEqual(realm(planTabOps(behavior.fields, drafts, base, expanded, false).ops), [])
  // Invalid draft blocks the save but other valid ops are still planned.
  const badPlan = planTabOps(behavior.fields, { digestIntervalMs: 'abc', styleMaxChars: '50' }, base, expanded, true)
  assert.equal(badPlan.invalid, true)
  assert.deepEqual(realm(badPlan.ops), [{ op: 'set', path: ['styleMaxChars'], value: 50 }])
  // Empty numeric draft clears an override back to the composition default.
  const clearPlan = planTabOps(behavior.fields, { digestIntervalMs: '' }, base, expanded, true)
  assert.deepEqual(realm(clearPlan.ops), [{ op: 'unset', path: ['digestIntervalMs'] }])
  // Empty numeric draft on an unset field writes nothing.
  assert.deepEqual(realm(planTabOps(behavior.fields, { digestIntervalMs: '' }, {}, expanded, true).ops), [])
  // Draft equal to the saved value writes nothing.
  assert.deepEqual(realm(planTabOps(behavior.fields, { digestIntervalMs: '300000' }, base, expanded, true).ops), [])
})

test('planTabOps handles lists, text, persona slots and templates', () => {
  const { planTabOps, TAB_DEFS } = loadExports().__test
  const all = new Set(TAB_DEFS.flatMap(def => def.fields))
  const access = TAB_DEFS.find(def => def.id === 'access')
  const listPlan = planTabOps(access.fields, { allowUsers: [' 123 ', '', '456'], denyGroups: ['789'] },
    { allowUsers: ['123'], denyGroups: [] }, all, true)
  assert.deepEqual(realm(listPlan.ops), [
    { op: 'set', path: ['allowUsers'], value: ['123', '456'] },
    { op: 'set', path: ['denyGroups'], value: ['789'] },
  ])
  // Same cleaned list = no write.
  assert.deepEqual(realm(planTabOps(access.fields, { allowUsers: ['123'] }, { allowUsers: ['123'] }, all, true).ops), [])
  // Text field trims; required stickerDir cannot be emptied.
  const media = TAB_DEFS.find(def => def.id === 'media')
  const textPlan = planTabOps(media.fields, { stickerDir: '  .cache  ', slangFile: '' },
    { stickerDir: '.qq-stickers', slangFile: '群梗摘录.md' }, all, true)
  assert.deepEqual(realm(textPlan.ops), [
    { op: 'set', path: ['stickerDir'], value: '.cache' },
    { op: 'unset', path: ['slangFile'] },
  ])
  assert.equal(planTabOps(media.fields, { stickerDir: '   ' }, {}, all, true).invalid, true)
  // Persona: preset switch plus slot texts ride one save; empty built-in slot blocks.
  const persona = TAB_DEFS.find(def => def.id === 'persona')
  const personaPlan = planTabOps(persona.fields,
    { personaPreset: 'custom', personaPrompt: '你是自定义人设', personaDefaultPrompt: '改过的默认' },
    { personaPreset: 'default', personaPrompt: '', personaDefaultPrompt: '原默认' }, all, true)
  assert.deepEqual(realm(personaPlan.ops), [
    { op: 'set', path: ['personaPreset'], value: 'custom' },
    { op: 'set', path: ['personaPrompt'], value: '你是自定义人设' },
    { op: 'set', path: ['personaDefaultPrompt'], value: '改过的默认' },
  ])
  assert.equal(planTabOps(persona.fields, { personaDefaultPrompt: '  ' }, { personaDefaultPrompt: 'x' }, all, true).invalid, true)
  assert.equal(planTabOps(persona.fields, { personaPreset: 'custom', personaPrompt: ' ' },
    { personaPreset: 'custom', personaPrompt: 'x' }, all, true).invalid, true)
  // Templates: operating cannot be emptied; memory can (disables the section).
  const prompts = TAB_DEFS.find(def => def.id === 'prompts')
  assert.equal(planTabOps(prompts.fields, { operatingPrompt: '' }, { operatingPrompt: 'rules' }, all, true).invalid, true)
  const memoryPlan = planTabOps(prompts.fields, { memoryPrompt: '' }, { memoryPrompt: '{{memory}}' }, all, true)
  assert.deepEqual(realm(memoryPlan.ops), [{ op: 'set', path: ['memoryPrompt'], value: '' }])
  // Baked fields never produce ops even when drafted and listed live.
  const bakedLive = new Set(['transport', 'listenPort'])
  assert.deepEqual(realm(planTabOps(['transport', 'listenPort'], { transport: 'client', listenPort: '1234' },
    { transport: 'server', listenPort: 6199 }, bakedLive, true).ops), [])
})

test('planTabOps keeps the API embedding secret write-only and validates its other fields', () => {
  const { planTabOps, TAB_DEFS } = loadExports().__test
  const media = TAB_DEFS.find(def => def.id === 'media')
  const all = new Set(TAB_DEFS.flatMap(def => def.fields))
  const base = {
    apiEmbeddingEnabled: false,
    apiEmbeddingFormat: 'openai',
    apiEmbeddingBaseUrl: '',
    apiEmbeddingModel: '',
    apiEmbeddingDimensions: 0,
    apiEmbeddingTimeoutMs: 30000,
    apiEmbeddingBatchSize: 16,
  }
  // The Host strips the key from every read: base has no apiEmbeddingKey at all.
  // A blank draft must write NOTHING for the key — never an unset that would
  // wipe the stored credential.
  const blank = planTabOps(media.fields, { apiEmbeddingKey: '' }, base, all, true)
  assert.equal(blank.invalid, false)
  assert.deepEqual(realm(blank.ops), [])
  assert.deepEqual(realm(planTabOps(media.fields, { apiEmbeddingKey: '   ' }, base, all, true).ops), [])
  // Even when a stale snapshot somehow carried the redacted/old value, a blank
  // draft still writes nothing.
  assert.deepEqual(realm(planTabOps(media.fields, { apiEmbeddingKey: '' }, { ...base, apiEmbeddingKey: 'old-key' }, all, true).ops), [])
  // An explicitly typed key is trimmed and set.
  assert.deepEqual(realm(planTabOps(media.fields, { apiEmbeddingKey: '  sk-new  ' }, base, all, true).ops), [
    { op: 'set', path: ['apiEmbeddingKey'], value: 'sk-new' },
  ])
  // Read-only document or a non-live field: the secret never writes.
  assert.deepEqual(realm(planTabOps(media.fields, { apiEmbeddingKey: 'sk-new' }, base, all, false).ops), [])
  assert.deepEqual(realm(planTabOps(media.fields, { apiEmbeddingKey: 'sk-new' }, base, new Set([...all].filter(name => name !== 'apiEmbeddingKey')), true).ops), [])
  // A typed key rides together with the other changed fields of the tab.
  const combined = planTabOps(media.fields, {
    apiEmbeddingEnabled: true,
    apiEmbeddingFormat: 'dashscope',
    apiEmbeddingBaseUrl: ' https://dashscope.aliyuncs.com/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding ',
    apiEmbeddingModel: ' multimodal-embedding-v1 ',
    apiEmbeddingKey: 'sk-1',
    apiEmbeddingDimensions: '1024',
    apiEmbeddingTimeoutMs: '45000',
    apiEmbeddingBatchSize: '32',
  }, base, all, true)
  assert.equal(combined.invalid, false)
  assert.deepEqual(realm(combined.ops), [
    { op: 'set', path: ['apiEmbeddingEnabled'], value: true },
    { op: 'set', path: ['apiEmbeddingFormat'], value: 'dashscope' },
    { op: 'set', path: ['apiEmbeddingBaseUrl'], value: 'https://dashscope.aliyuncs.com/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding' },
    { op: 'set', path: ['apiEmbeddingModel'], value: 'multimodal-embedding-v1' },
    { op: 'set', path: ['apiEmbeddingKey'], value: 'sk-1' },
    { op: 'set', path: ['apiEmbeddingDimensions'], value: 1024 },
    { op: 'set', path: ['apiEmbeddingTimeoutMs'], value: 45000 },
    { op: 'set', path: ['apiEmbeddingBatchSize'], value: 32 },
  ])
  // Format is a closed set: an unknown value blocks the save, a valid one writes.
  const badFormat = planTabOps(media.fields, { apiEmbeddingFormat: 'bogus', apiEmbeddingModel: 'm' }, base, all, true)
  assert.equal(badFormat.invalid, true)
  assert.deepEqual(realm(badFormat.ops), [{ op: 'set', path: ['apiEmbeddingModel'], value: 'm' }])
  assert.deepEqual(realm(planTabOps(media.fields, { apiEmbeddingFormat: 'openai' }, base, all, true).ops), [])
  assert.deepEqual(realm(planTabOps(media.fields, { apiEmbeddingFormat: 'dashscope' }, { ...base, apiEmbeddingFormat: 'dashscope' }, all, true).ops), [])
  // Numeric bounds mirror the schema.
  assert.equal(planTabOps(media.fields, { apiEmbeddingDimensions: '4097' }, base, all, true).invalid, true)
  assert.equal(planTabOps(media.fields, { apiEmbeddingDimensions: '-1' }, base, all, true).invalid, true)
  assert.equal(planTabOps(media.fields, { apiEmbeddingDimensions: '1.5' }, base, all, true).invalid, true)
  assert.equal(planTabOps(media.fields, { apiEmbeddingTimeoutMs: '999' }, base, all, true).invalid, true)
  assert.equal(planTabOps(media.fields, { apiEmbeddingTimeoutMs: '120001' }, base, all, true).invalid, true)
  assert.equal(planTabOps(media.fields, { apiEmbeddingBatchSize: '0' }, base, all, true).invalid, true)
  assert.equal(planTabOps(media.fields, { apiEmbeddingBatchSize: '2049' }, base, all, true).invalid, true)
  assert.equal(planTabOps(media.fields, { apiEmbeddingDimensions: '0' }, base, all, true).ops.length, 0)
  // Clearing a numeric draft unsets the stored override (the field
  // re-inherits its default); it writes nothing when the field was unset.
  assert.deepEqual(realm(planTabOps(media.fields, { apiEmbeddingDimensions: '' }, { ...base, apiEmbeddingDimensions: 1024 }, all, true).ops), [
    { op: 'unset', path: ['apiEmbeddingDimensions'] },
  ])
  // Only an unset field (no stored number) writes nothing on a blank draft.
  const noDimensions = { ...base }
  delete noDimensions.apiEmbeddingDimensions
  assert.deepEqual(realm(planTabOps(media.fields, { apiEmbeddingDimensions: '' }, noDimensions, all, true).ops), [])
  assert.deepEqual(realm(planTabOps(media.fields, { apiEmbeddingDimensions: '' }, { ...base, apiEmbeddingDimensions: 0 }, all, true).ops), [
    { op: 'unset', path: ['apiEmbeddingDimensions'] },
  ])
  assert.deepEqual(realm(planTabOps(media.fields, { apiEmbeddingTimeoutMs: '' }, { ...base, apiEmbeddingTimeoutMs: 60000 }, all, true).ops), [
    { op: 'unset', path: ['apiEmbeddingTimeoutMs'] },
  ])
  // Empty baseUrl/model drafts clear an override; typed values are trimmed.
  assert.deepEqual(realm(planTabOps(media.fields, { apiEmbeddingBaseUrl: '', apiEmbeddingModel: '  ' },
    { ...base, apiEmbeddingBaseUrl: 'https://x/v1', apiEmbeddingModel: 'text-embedding-v4' }, all, true).ops), [
    { op: 'unset', path: ['apiEmbeddingBaseUrl'] },
    { op: 'unset', path: ['apiEmbeddingModel'] },
  ])
  assert.deepEqual(realm(planTabOps(media.fields, { apiEmbeddingBaseUrl: 'https://x/v1' }, base, all, true).ops), [
    { op: 'set', path: ['apiEmbeddingBaseUrl'], value: 'https://x/v1' },
  ])
  // Enabled is a plain boolean switch: only a change from the saved state writes.
  assert.deepEqual(realm(planTabOps(media.fields, { apiEmbeddingEnabled: true }, base, all, true).ops), [
    { op: 'set', path: ['apiEmbeddingEnabled'], value: true },
  ])
  assert.deepEqual(realm(planTabOps(media.fields, { apiEmbeddingEnabled: false }, base, all, true).ops), [])
})

test('memoryInjectEnabled registers on the prompts tab as a default-off switch with zh/en copy', () => {
  const exports = loadExports()
  let dictionary
  const ctx = {
    effect(run) { return run() },
    locale: {
      bind: () => key => key,
      register(namespace, values) { dictionary = values; return () => {} },
    },
    configForms: { get() { return {} } },
    slots: { inject(_name, register) { return register() }, register() { return () => {} } },
  }
  exports.apply(ctx)
  const { FIELDS, TAB_DEFS, planTabOps } = exports.__test
  assert.deepEqual(realm(FIELDS.memoryInjectEnabled), { type: 'boolean', def: false })
  // Exactly one owning tab: the prompts save group, never a second tab.
  const owners = TAB_DEFS.filter(def => def.fields.includes('memoryInjectEnabled'))
  assert.equal(owners.length, 1, 'exactly one tab owns memoryInjectEnabled')
  assert.equal(owners[0].id, 'prompts', 'memoryInjectEnabled belongs to the prompts tab')
  assert.ok(owners[0].fields.includes('memoryPrompt'), 'the prompts tab still owns the template beside it')
  assert.ok(owners[0].fields.includes('memoryPromptMaxBytes'), 'the prompts tab still owns the byte cap')
  // zh/en dictionary keys stay in lockstep and carry the documented copy.
  for (const key of ['field_memoryInjectEnabled', 'hint_memoryInjectEnabled']) {
    assert.equal(typeof dictionary.zh[key], 'string', `zh ${key}`)
    assert.equal(typeof dictionary.en[key], 'string', `en ${key}`)
    assert.ok(dictionary.zh[key].length > 0, `zh ${key} non-empty`)
    assert.ok(dictionary.en[key].length > 0, `en ${key} non-empty`)
  }
  for (const text of [dictionary.zh.hint_memoryInjectEnabled, dictionary.en.hint_memoryInjectEnabled]) {
    assert.match(text, /默认关闭|Off by default|off by default/)
    assert.match(text, /autoMemoryRecall|自动召回|automatic recall/)
    assert.match(text, /read\/search/)
    assert.match(text, /memoryPromptMaxBytes/)
    assert.match(text, /新版本起|new version/, 'migration note names the new version without pinning a version number')
    assert.match(text, /重载|reload/)
    assert.doesNotMatch(text, /v0\.\d+\.\d+/, 'no hard-coded version number in the hint')
  }
  // A default-off switch writes only when the boolean actually changes.
  const prompts = TAB_DEFS.find(def => def.id === 'prompts')
  const all = new Set(TAB_DEFS.flatMap(def => def.fields))
  assert.deepEqual(realm(planTabOps(prompts.fields, { memoryInjectEnabled: true }, {}, all, true).ops), [
    { op: 'set', path: ['memoryInjectEnabled'], value: true },
  ])
  assert.deepEqual(realm(planTabOps(prompts.fields, { memoryInjectEnabled: false }, {}, all, true).ops), [])
  assert.deepEqual(realm(planTabOps(prompts.fields, { memoryInjectEnabled: true }, { memoryInjectEnabled: true }, all, true).ops), [])
  assert.deepEqual(realm(planTabOps(prompts.fields, { memoryInjectEnabled: false }, { memoryInjectEnabled: true }, all, true).ops), [
    { op: 'set', path: ['memoryInjectEnabled'], value: false },
  ])
  assert.deepEqual(realm(planTabOps(prompts.fields, { memoryInjectEnabled: 'yes' }, {}, all, true).ops), [], 'non-boolean draft is not written as true')
  assert.deepEqual(realm(planTabOps(prompts.fields, { memoryInjectEnabled: true }, {}, all, false).ops), [], 'read-only document writes nothing')
  assert.deepEqual(realm(planTabOps(prompts.fields, { memoryInjectEnabled: true }, {}, new Set([...all].filter(name => name !== 'memoryInjectEnabled')), true).ops), [], 'non-live field writes nothing')
  // Switching the boolean and editing the template ride one save without touching unrelated fields.
  const combined = planTabOps(prompts.fields, { memoryInjectEnabled: true, memoryPrompt: 'A {{memory}}' }, { memoryPrompt: 'B {{memory}}' }, all, true)
  assert.equal(combined.invalid, false)
  assert.deepEqual(realm(combined.ops), [
    { op: 'set', path: ['memoryInjectEnabled'], value: true },
    { op: 'set', path: ['memoryPrompt'], value: 'A {{memory}}' },
  ])
})

test('frameworkPromptEnabled registers on the prompts tab as a default-on switch with zh/en copy', () => {
  const exports = loadExports()
  let dictionary
  const ctx = {
    effect(run) { return run() },
    locale: {
      bind: () => key => key,
      register(namespace, values) { dictionary = values; return () => {} },
    },
    configForms: { get() { return {} } },
    slots: { inject(_name, register) { return register() }, register() { return () => {} } },
  }
  exports.apply(ctx)
  const { FIELDS, TAB_DEFS, planTabOps } = exports.__test
  assert.deepEqual(realm(FIELDS.frameworkPromptEnabled), { type: 'boolean', def: true })
  // Exactly one owning tab: the prompts save group, never a second tab.
  const owners = TAB_DEFS.filter(def => def.fields.includes('frameworkPromptEnabled'))
  assert.equal(owners.length, 1, 'exactly one tab owns frameworkPromptEnabled')
  assert.equal(owners[0].id, 'prompts', 'frameworkPromptEnabled belongs to the prompts tab')
  assert.ok(owners[0].fields.includes('memoryInjectEnabled'), 'the prompts tab still owns the memory switch beside it')
  // zh/en dictionary keys stay in lockstep and carry the documented copy.
  for (const key of ['field_frameworkPromptEnabled', 'hint_frameworkPromptEnabled']) {
    assert.equal(typeof dictionary.zh[key], 'string', `zh ${key}`)
    assert.equal(typeof dictionary.en[key], 'string', `en ${key}`)
    assert.ok(dictionary.zh[key].length > 0, `zh ${key} non-empty`)
    assert.ok(dictionary.en[key].length > 0, `en ${key} non-empty`)
  }
  for (const text of [dictionary.zh.hint_frameworkPromptEnabled, dictionary.en.hint_frameworkPromptEnabled]) {
    assert.match(text, /默认开启|On by default|Default on/i)
    assert.match(text, /仅对总控|总控|supervisor only|for the supervisor/i)
    assert.match(text, /不补偿|不补任何|no compensating/i)
    assert.match(text, /其他 DSH 会话和其他 agent|其他 DSH 会话和 agent|Other DSH sessions and agents are unaffected/i)
    assert.match(text, /重载|reload/i)
    assert.doesNotMatch(text, /v0\.\d+\.\d+/, 'no hard-coded version number in the hint')
  }
  // A default-on switch writes only when the boolean actually changes.
  const prompts = TAB_DEFS.find(def => def.id === 'prompts')
  const all = new Set(TAB_DEFS.flatMap(def => def.fields))
  assert.deepEqual(realm(planTabOps(prompts.fields, { frameworkPromptEnabled: false }, {}, all, true).ops), [
    { op: 'set', path: ['frameworkPromptEnabled'], value: false },
  ])
  assert.deepEqual(realm(planTabOps(prompts.fields, { frameworkPromptEnabled: true }, {}, all, true).ops), [])
  assert.deepEqual(realm(planTabOps(prompts.fields, { frameworkPromptEnabled: false }, { frameworkPromptEnabled: false }, all, true).ops), [])
  assert.deepEqual(realm(planTabOps(prompts.fields, { frameworkPromptEnabled: true }, { frameworkPromptEnabled: false }, all, true).ops), [
    { op: 'set', path: ['frameworkPromptEnabled'], value: true },
  ])
  assert.deepEqual(realm(planTabOps(prompts.fields, { frameworkPromptEnabled: 'yes' }, {}, all, true).ops), [], 'non-boolean draft is not written')
  assert.deepEqual(realm(planTabOps(prompts.fields, { frameworkPromptEnabled: false }, {}, all, false).ops), [], 'read-only document writes nothing')
  assert.deepEqual(realm(planTabOps(prompts.fields, { frameworkPromptEnabled: false }, {}, new Set([...all].filter(name => name !== 'frameworkPromptEnabled')), true).ops), [], 'non-live field writes nothing')
})

test('jev decision wake fields register on the behavior tab with a marked secret key', () => {
  const { FIELDS, TAB_DEFS, isSecretField, secretFieldSet, parseNumericDraft } = loadExports().__test
  const names = ['jevEnabled', 'jevBaseUrl', 'jevModel', 'jevKey', 'jevTimeoutMs', 'jevScoreThreshold']
  for (const name of names) assert.ok(FIELDS[name], `FIELDS.${name} exists`)
  // Exactly one owning tab: all six live in the behavior save group.
  for (const name of names) {
    const owners = TAB_DEFS.filter(def => def.fields.includes(name))
    assert.equal(owners.length, 1, `exactly one tab owns ${name}`)
    assert.equal(owners[0].id, 'behavior', `${name} belongs to behavior`)
  }
  // Types/defaults/bounds mirror the config schema contract.
  assert.deepEqual(realm(FIELDS.jevEnabled), { type: 'boolean', def: false })
  assert.deepEqual(realm(FIELDS.jevBaseUrl), { type: 'text', def: '' })
  assert.deepEqual(realm(FIELDS.jevModel), { type: 'text', def: '' })
  assert.deepEqual(realm(FIELDS.jevKey), { type: 'text', def: '', secret: true })
  assert.deepEqual(realm(FIELDS.jevTimeoutMs), { type: 'number', def: 10000, min: 1000, max: 120000, integer: true })
  // The score threshold is a float: no integer flag, default 0.5 within 0..1.
  assert.deepEqual(realm(FIELDS.jevScoreThreshold), { type: 'number', def: 0.5, min: 0, max: 1 })
  assert.notEqual(FIELDS.jevScoreThreshold.integer, true)
  // Secret marker: exactly the key field, recognized both from metadata and a Host view.secrets entry.
  assert.equal(FIELDS.jevKey.secret, true)
  for (const name of names) assert.equal(isSecretField(name), name === 'jevKey', `${name} secret marker`)
  const view = { namespaces: [{ ns: 'qq-supervisor', secrets: [{ path: ['jevKey'], set: true }] }] }
  assert.equal(isSecretField('jevKey', view), true)
  assert.equal(isSecretField('jevBaseUrl', view), false)
  assert.equal(secretFieldSet('jevKey', view), true)
  assert.equal(secretFieldSet('jevKey', { namespaces: [{ ns: 'qq-supervisor', secrets: [{ path: ['jevKey'], set: false }] }] }), false)
  assert.equal(secretFieldSet('jevKey', null), null)
  assert.equal(secretFieldSet('jevKey', { namespaces: [{ ns: 'qq-supervisor' }] }), null)
  // The old API embedding secret keeps its own marker, and a view that only
  // declares jevKey does not mark apiEmbeddingKey as a secret from view data.
  assert.equal(FIELDS.apiEmbeddingKey.secret, true)
  assert.equal(isSecretField('apiEmbeddingKey', view), true)
  // Float drafts parse: decimals accepted, empty clears, out-of-range/non-numeric invalid.
  const threshold = FIELDS.jevScoreThreshold
  assert.deepEqual(realm(parseNumericDraft('0.65', threshold)), { kind: 'set', value: 0.65 })
  assert.deepEqual(realm(parseNumericDraft(' 0.5 ', threshold)), { kind: 'set', value: 0.5 })
  assert.deepEqual(realm(parseNumericDraft('0', threshold)), { kind: 'set', value: 0 })
  assert.deepEqual(realm(parseNumericDraft('1', threshold)), { kind: 'set', value: 1 })
  assert.deepEqual(realm(parseNumericDraft('', threshold)), { kind: 'clear' })
  assert.deepEqual(realm(parseNumericDraft('1.01', threshold)), { kind: 'invalid', reason: 'invalidRange' })
  assert.deepEqual(realm(parseNumericDraft('-0.01', threshold)), { kind: 'invalid', reason: 'invalidRange' })
  assert.deepEqual(realm(parseNumericDraft('abc', threshold)), { kind: 'invalid', reason: 'invalidNumber' })
  // Integer field behavior is unchanged.
  assert.deepEqual(realm(parseNumericDraft('10000', FIELDS.jevTimeoutMs)), { kind: 'set', value: 10000 })
  assert.deepEqual(realm(parseNumericDraft('1.5', FIELDS.jevTimeoutMs)), { kind: 'invalid', reason: 'invalidInteger' })
  assert.deepEqual(realm(parseNumericDraft('999', FIELDS.jevTimeoutMs)), { kind: 'invalid', reason: 'invalidRange' })
  assert.deepEqual(realm(parseNumericDraft('120001', FIELDS.jevTimeoutMs)), { kind: 'invalid', reason: 'invalidRange' })
})

test('planTabOps keeps the jev secret write-only and saves the jev fields together', () => {
  const { planTabOps, TAB_DEFS } = loadExports().__test
  const behavior = TAB_DEFS.find(def => def.id === 'behavior')
  const all = new Set(TAB_DEFS.flatMap(def => def.fields))
  const base = {
    jevEnabled: false,
    jevBaseUrl: '',
    jevModel: '',
    jevTimeoutMs: 10000,
    jevScoreThreshold: 0.5,
  }
  // The Host strips jevKey from every read: base has no jevKey at all.
  // A blank draft must write NOTHING for the key — never an unset that would
  // wipe the stored credential.
  const blank = planTabOps(behavior.fields, { jevKey: '' }, base, all, true)
  assert.equal(blank.invalid, false)
  assert.deepEqual(realm(blank.ops), [])
  assert.deepEqual(realm(planTabOps(behavior.fields, { jevKey: '   ' }, base, all, true).ops), [])
  // Even when a stale snapshot somehow carried the old value, a blank draft still writes nothing.
  assert.deepEqual(realm(planTabOps(behavior.fields, { jevKey: '' }, { ...base, jevKey: 'old-key' }, all, true).ops), [])
  // An explicitly typed key is trimmed and set.
  assert.deepEqual(realm(planTabOps(behavior.fields, { jevKey: '  sk-jev  ' }, base, all, true).ops), [
    { op: 'set', path: ['jevKey'], value: 'sk-jev' },
  ])
  // Read-only document or a non-live field: the secret never writes.
  assert.deepEqual(realm(planTabOps(behavior.fields, { jevKey: 'sk-jev' }, base, all, false).ops), [])
  assert.deepEqual(realm(planTabOps(behavior.fields, { jevKey: 'sk-jev' }, base, new Set([...all].filter(name => name !== 'jevKey')), true).ops), [])
  // A typed key rides together with the other changed fields of the tab.
  const combined = planTabOps(behavior.fields, {
    jevEnabled: true,
    jevBaseUrl: ' https://ws-xxx.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone ',
    jevModel: ' decision-model ',
    jevKey: 'sk-jev',
    jevTimeoutMs: '15000',
    jevScoreThreshold: '0.65',
  }, base, all, true)
  assert.equal(combined.invalid, false)
  assert.deepEqual(realm(combined.ops), [
    { op: 'set', path: ['jevEnabled'], value: true },
    { op: 'set', path: ['jevBaseUrl'], value: 'https://ws-xxx.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone' },
    { op: 'set', path: ['jevModel'], value: 'decision-model' },
    { op: 'set', path: ['jevKey'], value: 'sk-jev' },
    { op: 'set', path: ['jevTimeoutMs'], value: 15000 },
    { op: 'set', path: ['jevScoreThreshold'], value: 0.65 },
  ])
  // Float threshold: decimals accepted, bounds enforced, an invalid draft blocks the save.
  assert.deepEqual(realm(planTabOps(behavior.fields, { jevScoreThreshold: '0.65' }, base, all, true).ops), [
    { op: 'set', path: ['jevScoreThreshold'], value: 0.65 },
  ])
  assert.deepEqual(realm(planTabOps(behavior.fields, { jevScoreThreshold: '0.5' }, base, all, true).ops), [])
  assert.equal(planTabOps(behavior.fields, { jevScoreThreshold: '1.5' }, base, all, true).invalid, true)
  assert.equal(planTabOps(behavior.fields, { jevScoreThreshold: '-0.1' }, base, all, true).invalid, true)
  const blocked = planTabOps(behavior.fields, { jevScoreThreshold: 'abc', jevTimeoutMs: '20000' }, base, all, true)
  assert.equal(blocked.invalid, true)
  assert.deepEqual(realm(blocked.ops), [{ op: 'set', path: ['jevTimeoutMs'], value: 20000 }])
  // Integer timeout bounds mirror the schema.
  assert.equal(planTabOps(behavior.fields, { jevTimeoutMs: '1.5' }, base, all, true).invalid, true)
  assert.equal(planTabOps(behavior.fields, { jevTimeoutMs: '999' }, base, all, true).invalid, true)
  assert.equal(planTabOps(behavior.fields, { jevTimeoutMs: '120001' }, base, all, true).invalid, true)
  // Clearing numeric drafts unsets stored overrides and writes nothing when unset.
  assert.deepEqual(realm(planTabOps(behavior.fields, { jevTimeoutMs: '', jevScoreThreshold: '' },
    { ...base, jevTimeoutMs: 20000, jevScoreThreshold: 0.8 }, all, true).ops), [
    { op: 'unset', path: ['jevTimeoutMs'] },
    { op: 'unset', path: ['jevScoreThreshold'] },
  ])
  assert.deepEqual(realm(planTabOps(behavior.fields, { jevTimeoutMs: '', jevScoreThreshold: '' }, {}, all, true).ops), [])
  // Empty URL/model drafts clear an override; typed values are trimmed.
  assert.deepEqual(realm(planTabOps(behavior.fields, { jevBaseUrl: '', jevModel: '  ' },
    { ...base, jevBaseUrl: 'https://x/systemone', jevModel: 'decision-model' }, all, true).ops), [
    { op: 'unset', path: ['jevBaseUrl'] },
    { op: 'unset', path: ['jevModel'] },
  ])
  // Enabled is a plain boolean switch: only a change from the saved state writes.
  assert.deepEqual(realm(planTabOps(behavior.fields, { jevEnabled: true }, base, all, true).ops), [
    { op: 'set', path: ['jevEnabled'], value: true },
  ])
  assert.deepEqual(realm(planTabOps(behavior.fields, { jevEnabled: false }, base, all, true).ops), [])
  assert.equal(planTabOps(behavior.fields, { jevEnabled: 'yes' }, base, all, true).ops.length, 0)
})

test('setup guide steps derive defensively from the status payload', () => {
  const { deriveGuideSteps, GUIDE_DISMISS_KEY } = loadExports().__test
  assert.equal(GUIDE_DISMISS_KEY, 'qq-supervisor-setup-guide-dismissed')
  const absent = deriveGuideSteps(null)
  assert.equal(absent.known, false)
  assert.equal(absent.steps.length, 4)
  for (const step of absent.steps) assert.equal(step.done, null)
  const partial = deriveGuideSteps({ ok: true, onebot: { connected: true } })
  assert.equal(partial.known, true)
  assert.equal(partial.steps[0].done, true)
  assert.equal(partial.steps[1].done, null)
  assert.equal(partial.steps[3].done, null)
  const full = deriveGuideSteps({
    ok: true,
    onebot: { connected: true, selfId: '10001' },
    workspace: { root: 'E:/ws' },
    persona: { preset: 'whale-live' },
    archive: { messages: 12 },
  })
  assert.ok(full.steps.every(step => step.done === true))
  const fresh = deriveGuideSteps({
    ok: true,
    onebot: { connected: false },
    workspace: { root: '' },
    persona: { preset: 'default' },
    archive: { messages: 0 },
  })
  assert.equal(fresh.steps[0].done, false)
  assert.equal(fresh.steps[1].done, false)
  assert.equal(fresh.steps[2].done, true)
  assert.equal(fresh.steps[3].done, false)
})

test('list helpers normalize drafts the way saves write them', () => {
  const { listDraftOf, cleanListDraft, sameList, fillParams, formatFieldValue } = loadExports().__test
  assert.deepEqual(realm(listDraftOf(['a', 1, null])), ['a', '1', ''])
  assert.deepEqual(realm(listDraftOf('not-a-list')), [])
  assert.deepEqual(realm(cleanListDraft([' a ', '', 'b'])), ['a', 'b'])
  assert.equal(sameList([' a ', ''], ['a']), true)
  assert.equal(sameList(['a', 'b'], ['b', 'a']), false)
  assert.equal(fillParams('范围 {min} – {max}', { min: 1, max: 9 }), '范围 1 – 9')
  assert.equal(formatFieldValue(42), '42')
  assert.equal(formatFieldValue('x'), 'x')
  assert.equal(formatFieldValue(undefined), '')
  assert.equal(formatFieldValue(Number.NaN), '')
})

test('detail documents, preview and packaging follow the plugin-details rules', () => {
  const detailEn = fs.readFileSync(path.join(root, 'docs', 'DETAIL.md'), 'utf8').trim()
  const detailZh = fs.readFileSync(path.join(root, 'docs', 'DETAIL.zh.md'), 'utf8').trim()
  assert.equal(detailEn, '![QQ supervisor settings console](preview.svg)')
  assert.match(detailZh, /^!\[[^\]]+\]\(preview\.svg\)$/)
  assert.notEqual(detailZh, detailEn)
  const svg = fs.readFileSync(path.join(root, 'docs', 'preview.svg'), 'utf8')
  assert.match(svg, /width="640"/)
  assert.match(svg, /height="300"/)
  assert.match(svg, /viewBox="0 0 640 300"/)
  assert.doesNotMatch(svg, /<text[\s>]/i)
  assert.doesNotMatch(svg, /<script[\s>]/i)
  assert.doesNotMatch(svg, /<style[\s>]/i)
  assert.doesNotMatch(svg, /<foreignObject[\s>]/i)
  // No remote resources: the only http URL allowed is the SVG xmlns declaration.
  assert.doesNotMatch(svg.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, ''), /https?:\/\//i)
  assert.doesNotMatch(svg, /<image[\s>]/i)
  const zhMeta = JSON.parse(fs.readFileSync(path.join(root, 'locale', 'zh.json'), 'utf8'))
  const enMeta = JSON.parse(fs.readFileSync(path.join(root, 'locale', 'en.json'), 'utf8'))
  assert.equal(zhMeta.meta.detail, 'docs/DETAIL.zh.md')
  assert.equal(enMeta.meta.detail, 'docs/DETAIL.md')
  assert.match(zhMeta.meta.description, /设置控制台/)
  assert.match(zhMeta.meta.description, /安装引导/)
  assert.match(enMeta.meta.description, /settings console/i)
  assert.match(enMeta.meta.description, /setup guide/i)
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  assert.ok(pkg.files.includes('docs'), 'package files include docs')
  for (const file of ['index.js', 'client.js', 'src', 'cordis.patch.yml', 'icon.svg']) {
    assert.ok(pkg.files.includes(file), `package files keep ${file}`)
  }
})
