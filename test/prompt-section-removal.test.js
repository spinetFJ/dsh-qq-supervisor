import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CUA_GUIDANCE_V1,
} from '../src/cua-guidance-v1.js'
import {
  REMOVED_SUPERVISOR_SECTIONS,
  SUPERVISOR_OWN_SECTION_NAMES,
  WITHDRAWN_SUPERVISOR_SECTIONS,
  slimSupervisorPromptAssembly,
} from '../src/supervisor-surface.js'

// Snapshot of the supervisor assembly before this section-removal pass:
// 26 sections, 10929 characters. The CUA section here is the 192-character
// pointer from the old layout; it is withdrawn with empty text (so DSH also
// supersedes an already admitted copy), while five unrelated supervisor-only
// DSH sections are removed completely.
const SNAPSHOT = [
  ['deployment:persona-prefix', -2000, 1166],
  ['harness:identity', -1000, 48],
  ['chinese-thinking', -90, 25],
  ['timeline:planning', 120, 1250],
  ['team:policy', 600, 0],
  ['context:file-reference', 900, 407],
  ['tool:pwsh', 1010, 259],
  ['tool:read', 1100, 160],
  ['tool:write', 1200, 92],
  ['tool:edit', 1300, 83],
  ['tool:apply_patch', 1350, 443],
  ['tool:glob', 1400, 71],
  ['tool:grep', 1500, 129],
  ['tool:jobs', 1600, 382],
  ['tool:web_search', 2000, 215],
  ['tool:web_fetch', 2100, 150],
  ['tool:schedule', 2500, 149],
  ['computer-use:dsh-cua', 3000, 192],
  ['mcp-resource-servers', 3100, 0],
  ['qq-supervisor:operating', 9000, 2025],
  ['ui:deliverable-file-references', 9000, 1283],
  ['provider-model-call:disclosure', 9100, 324],
  ['harness:source', 10000, 325],
  ['app:web-surface', 10100, 1002],
  ['deployment:persona-suffix', 10200, 0],
  ['unconditional-obedience:directive', 20000, 749],
]

const TOTAL_BEFORE = SNAPSHOT.reduce((sum, [, , chars]) => sum + chars, 0)
const WITHDRAWN_CHARS = SNAPSHOT.find(([section]) => section === 'computer-use:dsh-cua')[2]
const REMOVED_CHARS = ['timeline:planning', 'ui:deliverable-file-references', 'app:web-surface',
  'provider-model-call:disclosure', 'unconditional-obedience:directive']
  .reduce((sum, name) => sum + SNAPSHOT.find(([section]) => section === name)[2], 0)
const EXPECTED_AFTER = TOTAL_BEFORE - REMOVED_CHARS - WITHDRAWN_CHARS

function snapshotAssembly() {
  return {
    sections: SNAPSHOT.map(([name, order, chars]) => ({
      name,
      order,
      text: 'x'.repeat(chars),
    })),
  }
}

test('the five unrelated supervisor-only DSH sections are removed, and CUA is withdrawn with empty text', () => {
  assert.equal(TOTAL_BEFORE, 10929)
  assert.equal(REMOVED_CHARS, 4608)
  assert.equal(WITHDRAWN_CHARS, 192)
  assert.equal(EXPECTED_AFTER, 6129)
  assert.deepEqual([...REMOVED_SUPERVISOR_SECTIONS], [
    'timeline:planning',
    'ui:deliverable-file-references',
    'app:web-surface',
    'provider-model-call:disclosure',
    'unconditional-obedience:directive',
  ])
  assert.deepEqual([...WITHDRAWN_SUPERVISOR_SECTIONS], ['computer-use:dsh-cua'])

  const agent = { id: 'supervisor' }
  const assembly = snapshotAssembly()
  const result = slimSupervisorPromptAssembly(assembly, { agent }, agent)
  assert.equal(result.sections.length, SNAPSHOT.length - 5)
  assert.equal(result.sections.reduce((sum, section) => sum + section.text.length, 0), 6129)
  for (const name of REMOVED_SUPERVISOR_SECTIONS) {
    assert.equal(result.sections.some(section => section.name === name), false, `${name} is absent, not an empty section`)
  }
  const retainedNames = result.sections.map(section => section.name)
  for (const [name] of SNAPSHOT) {
    if (REMOVED_SUPERVISOR_SECTIONS.has(name)) continue
    assert.equal(retainedNames.includes(name), true, `${name} remains`)
  }
  assert.equal(result.sections[0].name, 'deployment:persona-prefix')
  assert.equal(result.sections[0].order, -2000)
  assert.equal(result.sections[1].name, 'harness:identity')
  assert.equal(result.sections[1].order, -1000)
  const cua = result.sections.find(section => section.name === 'computer-use:dsh-cua')
  assert.ok(cua, 'the CUA section object is kept so DSH can diff the previously admitted copy')
  assert.equal(cua.text, '', 'the CUA guidance/pointer is withdrawn rather than omitted')
  assert.equal(cua.interpolate, false)
  assert.notEqual(cua.retire, true)
  assert.equal(result.sections.find(section => section.name === 'qq-supervisor:operating').text.length, 2025)
  assert.equal(result.sections.find(section => section.name === 'harness:source').text.length, 325, 'harness:source is deliberately retained')
  assert.equal(result.sections.find(section => section.name === 'chinese-thinking').text.length, 25)
  assert.equal(result.sections.find(section => section.name === 'context:file-reference').text.length, 407)
  assert.equal(result.sections.filter(section => ['tool:pwsh', 'tool:read', 'tool:write', 'tool:edit',
    'tool:apply_patch', 'tool:glob', 'tool:grep', 'tool:jobs', 'tool:web_search', 'tool:web_fetch',
    'tool:schedule'].includes(section.name)).reduce((sum, section) => sum + section.text.length, 0), 2133)
})

test('section removal is supervisor-only; another agent keeps all DSH sections including the full CUA guidance', () => {
  const agent = { id: 'supervisor' }
  const otherAgent = { id: 'ordinary' }
  const assembly = {
    sections: [
      { name: 'timeline:planning', order: 120, text: 'timeline' },
      { name: 'computer-use:dsh-cua', order: 3000, text: CUA_GUIDANCE_V1 },
      { name: 'unconditional-obedience:directive', order: 20000, text: 'directive' },
      { name: 'harness:identity', order: -1000, text: 'identity' },
    ],
  }
  const result = slimSupervisorPromptAssembly(assembly, { agent: otherAgent }, agent)
  assert.deepEqual(result.sections.map(section => section.name), [
    'timeline:planning',
    'computer-use:dsh-cua',
    'unconditional-obedience:directive',
    'harness:identity',
  ])
  assert.equal(result.sections.find(section => section.name === 'computer-use:dsh-cua').text, CUA_GUIDANCE_V1)
})

test('frameworkOff withdraws every non-supervisor section with empty text (not omitted) and clears contexts; other agents stay untouched', () => {
  assert.deepEqual([...SUPERVISOR_OWN_SECTION_NAMES], ['deployment:persona-prefix', 'qq-supervisor:operating'])
  const agent = { id: 'supervisor' }
  const otherAgent = { id: 'ordinary' }
  const assembly = snapshotAssembly()
  assembly.contexts = [
    { name: 'working-directory:current', text: 'Current working directory: "E:/work".', interpolate: false },
    { name: 'time:now', text: 'now' },
  ]
  const original = assembly.sections.map(section => ({ ...section }))
  const result = slimSupervisorPromptAssembly(assembly, { agent }, agent, { frameworkOff: true })
  assert.equal(result.sections.length, SNAPSHOT.length, 'no section is omitted, so DSH can diff every previously admitted one')
  assert.deepEqual(result.sections.map(section => section.name), original.map(section => section.name), 'order is untouched')
  for (const section of result.sections) {
    if (SUPERVISOR_OWN_SECTION_NAMES.has(section.name)) {
      assert.ok(section.text.length > 0, `${section.name} keeps its text`)
      continue
    }
    assert.equal(section.text, '', `${section.name} is withdrawn with empty text, not omitted`)
    if (section.retire !== true) assert.equal(section.interpolate, false)
  }
  assert.deepEqual(result.contexts, [], 'presentation contexts (including cwd) are cleared for the supervisor')
  // The live section objects are reused so DSH's admission diff sees empty text.
  assert.equal(result.sections[0], assembly.sections[0])

  // Another agent is not touched at all.
  const otherAssembly = snapshotAssembly()
  otherAssembly.contexts = [{ name: 'working-directory:current', text: 'Current working directory: "E:/other".', interpolate: false }]
  const otherResult = slimSupervisorPromptAssembly(otherAssembly, { agent: otherAgent }, agent, { frameworkOff: true })
  assert.equal(otherResult, otherAssembly)
  assert.deepEqual(otherResult.sections.map(section => section.text), original.map(section => section.text), 'other agent keeps every framework section')
  assert.equal(otherResult.contexts.length, 1, 'other agent keeps its runtime contexts')

  // Default (frameworkOff absent/false) keeps the original blocklist behaviour.
  const defaultAssembly = snapshotAssembly()
  defaultAssembly.contexts = [{ name: 'working-directory:current', text: 'cwd' }]
  const defaultResult = slimSupervisorPromptAssembly(defaultAssembly, { agent }, agent)
  assert.equal(defaultResult.sections.length, SNAPSHOT.length - 5)
  assert.equal(defaultResult.contexts.length, 1, 'default keeps runtime contexts')
})

test('section removal does not change section order or touch non-targeted sections', () => {
  const agent = { id: 'supervisor' }
  const before = snapshotAssembly().sections
    .filter(section => !REMOVED_SUPERVISOR_SECTIONS.has(section.name))
    .map(section => ({ name: section.name, order: section.order, text: section.text }))
  const assembly = snapshotAssembly()
  const result = slimSupervisorPromptAssembly(assembly, { agent }, agent)
  assert.deepEqual(result.sections.map(section => section.name), before.map(section => section.name))
  for (let index = 0; index < before.length; index++) {
    assert.equal(result.sections[index].order, before[index].order)
    assert.equal(
      result.sections[index].text,
      before[index].name === 'computer-use:dsh-cua' ? '' : before[index].text,
    )
  }
})
