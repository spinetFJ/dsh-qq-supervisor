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

test('client module registers the QQ supervisor settings section', () => {
  const definition = loadClientModule()
  assert.equal(definition.id, '@local/dsh-qq-supervisor')
  const fakeReact = {
    createElement: () => null,
    useCallback: fn => fn,
    useEffect: () => {},
    useRef: value => ({ current: value }),
    useState: value => [value, () => {}],
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  }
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
