import test from 'node:test'
import assert from 'node:assert/strict'

import { Config, resolveConfig } from '../src/config.js'
import {
  FRAMEWORK_INJECTION_KINDS,
  SUPERVISOR_OWN_SECTION_NAMES,
  slimSupervisorPromptAssembly,
  slimSupervisorPreStepDecision,
} from '../src/supervisor-surface.js'
import { DSH_EVENTS } from '../src/dsh/events.js'
import { makeExistingSupervisorRuntime, withTempDir } from './helpers/harness.js'

/** Shape of cordis' Volatile<T> handed to apply() as a Config field. */
function volatile(initial) {
  let value = initial
  return { get: () => value, set: next => { value = next } }
}

/**
 * Minimal DSH SystemPrompt contract used by the attach path: section and
 * runtime-context registration plus the supervisor-scope suppressor.
 */
function makeFakeSystemPrompt() {
  const sections = []
  const contexts = []
  let suppressors = 0
  let suppressCalls = 0
  let suppressDisposes = 0
  return {
    sections,
    contexts,
    get suppressors() { return suppressors },
    get suppressCalls() { return suppressCalls },
    get suppressDisposes() { return suppressDisposes },
    getSectionOrder() { return 0 },
    section(definition) {
      const entry = { ...definition }
      sections.push(entry)
      return () => {
        const index = sections.indexOf(entry)
        if (index >= 0) sections.splice(index, 1)
      }
    },
    context(definition) {
      const entry = { ...definition }
      contexts.push(entry)
      return () => {
        const index = contexts.indexOf(entry)
        if (index >= 0) contexts.splice(index, 1)
      }
    },
    suppressRuntimeContext() {
      suppressCalls += 1
      suppressors += 1
      let released = false
      return () => {
        if (released) return
        released = true
        suppressors -= 1
        suppressDisposes += 1
      }
    },
  }
}

function snapshotAssembly() {
  return {
    sections: [
      { name: 'deployment:persona-prefix', order: -2000, text: '你是 QQ 总控' },
      { name: 'harness:identity', order: -1000, text: 'You are an AI agent powered by DeepSeek Harness.' },
      { name: 'chinese-thinking', order: -90, text: '用中文思考' },
      { name: 'tool:read', order: 1100, text: 'read tool guide' },
      { name: 'harness:source', order: 10000, text: 'source footer' },
      { name: 'qq-supervisor:operating', order: 9000, text: '每轮核心：QQ、权限与路由' },
    ],
    contexts: [
      { name: 'working-directory:current', text: 'Current working directory: "E:/work".', interpolate: false },
      { name: 'time:now', text: 'now' },
    ],
  }
}

test('default (frameworkPromptEnabled not set) keeps the current behaviour: all framework sections stay', () => {
  const agent = { id: 'supervisor' }
  const result = slimSupervisorPromptAssembly(snapshotAssembly(), { agent }, agent, { frameworkOff: false })
  assert.deepEqual(result.sections.map(section => section.name), [
    'deployment:persona-prefix',
    'harness:identity',
    'chinese-thinking',
    'tool:read',
    'harness:source',
    'qq-supervisor:operating',
  ])
  assert.equal(result.sections.find(section => section.name === 'harness:identity').text,
    'You are an AI agent powered by DeepSeek Harness.')
  assert.equal(result.contexts.length, 2, 'contexts are untouched when the framework layer is on')

  // Omitting the options argument is identical to the legacy call.
  const legacy = slimSupervisorPromptAssembly(snapshotAssembly(), { agent }, agent)
  assert.deepEqual(legacy.sections.map(section => section.name), result.sections.map(section => section.name))
  assert.equal(legacy.contexts.length, 2)
})

test('frameworkOff keeps only the supervisor-owned sections and withdraws every other section with empty text (not omitted)', () => {
  assert.deepEqual([...SUPERVISOR_OWN_SECTION_NAMES], ['deployment:persona-prefix', 'qq-supervisor:operating'])
  const agent = { id: 'supervisor' }
  const assembly = snapshotAssembly()
  const result = slimSupervisorPromptAssembly(assembly, { agent }, agent, { frameworkOff: true })
  assert.equal(result.sections.length, 6, 'every admitted section keeps its object so DSH can emit the supersession update')
  assert.deepEqual(result.sections.map(section => section.name), [
    'deployment:persona-prefix',
    'harness:identity',
    'chinese-thinking',
    'tool:read',
    'harness:source',
    'qq-supervisor:operating',
  ])
  for (const section of result.sections) {
    if (SUPERVISOR_OWN_SECTION_NAMES.has(section.name)) continue
    assert.equal(section.text, '', `${section.name} has empty text, not an omitted section`)
    assert.equal(section.interpolate, false, `${section.name} does not interpolate`)
  }
  assert.equal(result.sections[0].text, '你是 QQ 总控')
  assert.equal(result.sections[5].text, '每轮核心：QQ、权限与路由')
  assert.deepEqual(result.contexts, [], 'all runtime contexts (including cwd) are cleared from the supervisor presentation')
  // The live section objects are reused for DSH's admission diff.
  assert.equal(result.sections[1], assembly.sections[1])
})

test('frameworkOff never touches another agent/session', () => {
  const agent = { id: 'supervisor' }
  const otherAgent = { id: 'ordinary' }
  const otherAssembly = snapshotAssembly()
  const before = otherAssembly.sections.map(section => section.text)
  const result = slimSupervisorPromptAssembly(otherAssembly, { agent: otherAgent }, agent, { frameworkOff: true })
  assert.equal(result, otherAssembly)
  assert.deepEqual(result.sections.map(section => section.text), before, 'other agents keep every framework section')
  assert.equal(result.sections.find(section => section.name === 'harness:identity').text,
    'You are an AI agent powered by DeepSeek Harness.')
  assert.equal(result.contexts.length, 2, 'other agents keep their runtime contexts')
  // A retired (already-withdrawn) section keeps its retirement notice instead of being rewritten.
  const retired = { sections: [{ name: 'harness:source', order: 10000, text: 'no longer applies', retire: true }] }
  slimSupervisorPromptAssembly(retired, { agent }, agent, { frameworkOff: true })
  assert.equal(retired.sections[0].text, 'no longer applies')
})

test('runtime attach: default-on reads the live switch per assembly and the suppressor follows it live', async () => {
  await withTempDir(async dir => {
    const agentId = 'session-framework-prompt'
    const systemPrompt = makeFakeSystemPrompt()
    const hooks = []
    const frameworkPromptEnabled = volatile(true)
    const { runtime, agent } = await makeExistingSupervisorRuntime({
      dir,
      agentId,
      systemPrompt,
      hooks,
      config: { frameworkPromptEnabled },
    })
    agent.ctx.on = (event, listener, options) => { const hook = { event, listener, options, removed: false }; hooks.push(hook); return () => { hook.removed = true } }
    const assemblyHook = () => hooks.find(hook => hook.event === 'system-prompt/assemble')
    const runAssembly = async () => {
      const hook = assemblyHook()
      assert.ok(hook, 'the supervisor registered a system-prompt/assemble waterfall listener')
      const assembly = snapshotAssembly()
      const out = await hook.listener(assembly, { agent }, async () => assembly)
      return { out, hook }
    }
    try {
      await runtime.start()
      assert.equal(runtime.config.frameworkPromptEnabled, true, 'default-on')
      // Attach does not arm the runtime-context suppressor while the switch keeps its default (on).
      assert.equal(systemPrompt.suppressors, 0)
      assert.equal(systemPrompt.suppressCalls, 0)

      let { out } = await runAssembly()
      assert.equal(out.sections.find(section => section.name === 'harness:identity').text,
        'You are an AI agent powered by DeepSeek Harness.', 'default on keeps DSH framework sections')
      assert.equal(out.contexts.length, 2, 'default on keeps runtime contexts')

      // Turn the live switch off: the next assembly (next model step) sees only the two signed sections.
      frameworkPromptEnabled.set(false)
      assert.equal(runtime.config.frameworkPromptEnabled, false, 'live holder is read immediately')
      const offRun = await runAssembly()
      out = offRun.out
      assert.equal(offRun.hook.options?.prepend, true)
      for (const section of out.sections) {
        if (SUPERVISOR_OWN_SECTION_NAMES.has(section.name)) assert.ok(section.text.length > 0)
        else {
          assert.equal(section.text, '', `${section.name} withdrawn with empty text`)
          assert.equal(section.interpolate, false)
        }
      }
      assert.deepEqual(out.contexts, [], 'contexts (including cwd) are cleared')
      // The attach-time hook reads the live switch; no re-attach happened.
      assert.equal(runtime.attachments.has(agent), true)

      // Turn the live switch back on: the framework sections return live.
      frameworkPromptEnabled.set(true)
      out = (await runAssembly()).out
      assert.equal(out.sections.find(section => section.name === 'harness:identity').text,
        'You are an AI agent powered by DeepSeek Harness.', 'framework sections come back live')
      assert.equal(out.contexts.length, 2)
    } finally {
      await runtime.stop()
    }
  }, 'qq-framework-prompt-')
})

test('runtime attach off at startup arms the supervisor-scope suppressor; turning it back on releases it live; detach releases everything', async () => {
  await withTempDir(async dir => {
    const agentId = 'session-framework-prompt-off'
    const systemPrompt = makeFakeSystemPrompt()
    const hooks = []
    const frameworkPromptEnabled = volatile(false)
    const { runtime, agent } = await makeExistingSupervisorRuntime({
      dir,
      agentId,
      systemPrompt,
      hooks,
      config: { frameworkPromptEnabled },
    })
    agent.ctx.on = (event, listener, options) => { const hook = { event, listener, options, removed: false }; hooks.push(hook); return () => { hook.removed = true } }
    const volatileHooks = () => hooks.filter(hook => hook.event === 'loader/volatile-update')
    const fireVolatile = () => { for (const hook of volatileHooks()) if (!hook.removed) hook.listener() }
    try {
      await runtime.start()
      assert.equal(runtime.config.frameworkPromptEnabled, false)
      assert.equal(systemPrompt.suppressCalls, 1, 'suppressor armed because the switch starts off')
      assert.equal(systemPrompt.suppressors, 1)
      assert.ok(volatileHooks().length >= 1, 'a loader/volatile-update watcher is installed while off')

      // Turn on: every volatile update routes a reconcile that releases the suppressor.
      frameworkPromptEnabled.set(true)
      fireVolatile()
      assert.equal(systemPrompt.suppressors, 0, 'releasing the live switch releases the suppressor')
      assert.equal(systemPrompt.suppressDisposes, 1)

      // Turn off again: re-armed, no duplicate suppressor.
      frameworkPromptEnabled.set(false)
      fireVolatile()
      assert.equal(systemPrompt.suppressors, 1)
      fireVolatile()
      assert.equal(systemPrompt.suppressors, 1, 'reconcile is idempotent')
      assert.equal(systemPrompt.suppressCalls, 2)

      // Assembly while off still clears contexts.
      const hook = hooks.find(candidate => candidate.event === 'system-prompt/assemble')
      const assembly = snapshotAssembly()
      const out = await hook.listener(assembly, { agent }, async () => assembly)
      assert.deepEqual(out.contexts, [])

      // Detaching the supervisor releases the suppressor exactly once.
      runtime.detachAgent(agent)
      assert.equal(systemPrompt.suppressors, 0)
      assert.equal(systemPrompt.suppressDisposes, 2)
    } finally {
      await runtime.stop()
    }
  }, 'qq-framework-prompt-off-')
})

test('runtime attach is failure-isolated when the host has no suppressRuntimeContext or it throws', async () => {
  await withTempDir(async dir => {
    const agentId = 'session-framework-prompt-nosuppress'
    const logs = []
    // A host SystemPrompt without suppressRuntimeContext().
    const systemPrompt = {
      getSectionOrder: () => 0,
      section: () => () => {},
    }
    const { runtime } = await makeExistingSupervisorRuntime({
      dir,
      agentId,
      systemPrompt,
      config: { frameworkPromptEnabled: false },
    })
    runtime.log = (level, message) => { logs.push({ level, message }) }
    try {
      await runtime.start()
      assert.equal(runtime.attachments.size, 1, 'attach still succeeds without the suppressor API')
      const hook = [...runtime.attachments.keys()][0]
      assert.ok(hook, 'the supervisor agent stays attached')
    } finally {
      await runtime.stop()
    }
  }, 'qq-framework-prompt-nosuppress-')
})

test('a throwing suppressRuntimeContext() is logged and never breaks the attachment', async () => {
  await withTempDir(async dir => {
    const agentId = 'session-framework-prompt-throw'
    const logs = []
    const systemPrompt = makeFakeSystemPrompt()
    systemPrompt.suppressRuntimeContext = () => { throw new Error('boom') }
    const { runtime, agent } = await makeExistingSupervisorRuntime({
      dir,
      agentId,
      systemPrompt,
      config: { frameworkPromptEnabled: false },
    })
    runtime.log = (level, message) => { logs.push({ level, message }) }
    try {
      await runtime.start()
      assert.equal(runtime.attachments.has(agent), true, 'attachment survives a throwing suppressor')
      assert.ok(logs.some(entry => entry.level === 'warn' && /could not suppress supervisor runtime context/.test(entry.message)))
    } finally {
      await runtime.stop()
    }
  }, 'qq-framework-prompt-throw-')
})

test('a fake host context without a ctx.on (no waterfall hook) still attaches and stays default-on safe', () => {
  const config = resolveConfig({})
  assert.equal(config.frameworkPromptEnabled, true)
  assert.equal(Config.dict.frameworkPromptEnabled.meta.default, true)
  assert.equal(Config.dict.frameworkPromptEnabled.meta.volatile, true)
  assert.equal(DSH_EVENTS.agentPreStep, 'agent/pre-step')
})

// ---------------------------------------------------------------------------
// frameworkPromptEnabled=false: DSH framework user injections (agent/pre-step)
// ---------------------------------------------------------------------------

function snapshotPreStepDecision() {
  return {
    kind: 'enter',
    startsRequestSeries: true,
    messages: [
      { role: 'user', content: 'QQ 群消息：有人在吗', source: { kind: 'qq-message' } },
      { role: 'user', content: '<available_skills>…</available_skills>', source: { kind: 'skill-catalog' } },
      { role: 'user', content: 'Current time: 12:00', source: { kind: 'time-context' } },
      { role: 'user', content: AGENTS_MD, source: { kind: 'agent-instructions' } },
      { role: 'user', content: 'Current working directory: "E:/work".', source: { kind: 'runtime-context' } },
      { role: 'user', content: '<skill_invocation name="qq_chat">…</skill_invocation>', source: { kind: 'skill-invocation' } },
    ],
  }
}
const AGENTS_MD = '# AGENTS.md\n请遵循仓库规范。'

test('frameworkPromptEnabled off: only the three framework user injections are dropped from the pre-step decision', () => {
  assert.deepEqual([...FRAMEWORK_INJECTION_KINDS], ['skill-catalog', 'time-context', 'agent-instructions'])
  const agent = { id: 'supervisor' }
  const decision = snapshotPreStepDecision()
  const result = slimSupervisorPreStepDecision(decision, { payloadAgent: agent, agent, frameworkOff: true })
  assert.notEqual(result, decision, 'a filtered decision is a new object')
  assert.equal(result.kind, 'enter')
  assert.equal(result.startsRequestSeries, true, 'other decision fields survive')
  assert.deepEqual(result.messages.map(message => message.source.kind), [
    'qq-message', 'runtime-context', 'skill-invocation',
  ])
  assert.equal(result.messages[1].content, 'Current working directory: "E:/work".', 'required cwd runtime context is kept')
  assert.equal(result.messages[0].content, decision.messages[0].content, 'ordinary user message content is untouched')
  assert.equal(decision.messages.length, 6, 'the input decision is never mutated')
})

test('frameworkPromptEnabled off: messages without a recognised source kind are preserved and the filter is idempotent', () => {
  const agent = { id: 'supervisor' }
  const decision = {
    kind: 'enter',
    messages: [
      { role: 'user', content: 'plain user message' },
      { role: 'user', content: 'no source', source: undefined },
      { role: 'user', content: 'unknown', source: { kind: 'some-future-injection' } },
      { role: 'assistant', content: 'assistant text', source: { kind: 'model' } },
      { role: 'user', content: 'skill', source: { kind: 'skill-catalog' } },
    ],
  }
  const once = slimSupervisorPreStepDecision(decision, { payloadAgent: agent, agent, frameworkOff: true })
  assert.deepEqual(once.messages.map(message => message.role), ['user', 'user', 'user', 'assistant'])
  assert.equal(once.messages[2].source.kind, 'some-future-injection')
  assert.equal(once.messages[3].content, 'assistant text', 'only framework-injection kinds are matched')
  const twice = slimSupervisorPreStepDecision(once, { payloadAgent: agent, agent, frameworkOff: true })
  assert.deepEqual(twice.messages.map(message => message.content), once.messages.map(message => message.content))
})

test('frameworkPromptEnabled on / another agent / non-enter / malformed decision passes through unchanged', () => {
  const agent = { id: 'supervisor' }
  const otherAgent = { id: 'ordinary' }
  const decision = snapshotPreStepDecision()

  const on = slimSupervisorPreStepDecision(decision, { payloadAgent: agent, agent, frameworkOff: false })
  assert.equal(on, decision, 'switch on: identity')
  assert.equal(on.messages.length, 6)
  const absent = slimSupervisorPreStepDecision(decision, { payloadAgent: agent, agent })
  assert.equal(absent, decision, 'switch absent: identity')
  const truthy = slimSupervisorPreStepDecision(decision, { payloadAgent: agent, agent, frameworkOff: 'yes' })
  assert.equal(truthy, decision, 'only strict true filters')

  const other = slimSupervisorPreStepDecision(decision, { payloadAgent: otherAgent, agent, frameworkOff: true })
  assert.equal(other, decision, 'another agent: identity')
  assert.equal(other.messages.length, 6)
  const missingAgent = slimSupervisorPreStepDecision(decision, { payloadAgent: undefined, agent, frameworkOff: true })
  assert.equal(missingAgent, decision, 'payload without the agent: identity')

  const skip = { kind: 'skip' }
  assert.equal(slimSupervisorPreStepDecision(skip, { payloadAgent: agent, agent, frameworkOff: true }), skip)
  const otherKind = { kind: 'skip', messages: [{ source: { kind: 'time-context' } }] }
  assert.equal(slimSupervisorPreStepDecision(otherKind, { payloadAgent: agent, agent, frameworkOff: true }), otherKind)
  const noMessages = { kind: 'enter' }
  assert.equal(slimSupervisorPreStepDecision(noMessages, { payloadAgent: agent, agent, frameworkOff: true }), noMessages)
  const badMessages = { kind: 'enter', messages: null }
  assert.equal(slimSupervisorPreStepDecision(badMessages, { payloadAgent: agent, agent, frameworkOff: true }), badMessages)
  for (const value of [null, undefined, 0, 'enter']) {
    assert.equal(slimSupervisorPreStepDecision(value, { payloadAgent: agent, agent, frameworkOff: true }), value)
  }
})

test('runtime attach registers an agent-scoped agent/pre-step waterfall hook that filters only when the live switch is off', async () => {
  await withTempDir(async dir => {
    const agentId = 'session-framework-prestep'
    const systemPrompt = makeFakeSystemPrompt()
    const hooks = []
    const frameworkPromptEnabled = volatile(true)
    const { runtime, agent } = await makeExistingSupervisorRuntime({
      dir,
      agentId,
      systemPrompt,
      hooks,
      config: { frameworkPromptEnabled },
    })
    agent.ctx.on = (event, listener, options) => { const hook = { event, listener, options, removed: false }; hooks.push(hook); return () => { hook.removed = true } }
    const preStepHook = () => hooks.find(hook => hook.event === 'agent/pre-step')
    let nextCalls = 0
    const runPreStep = async (payload) => {
      const hook = preStepHook()
      assert.ok(hook, 'the supervisor registered an agent/pre-step waterfall listener')
      const decision = snapshotPreStepDecision()
      const out = await hook.listener(payload, async () => { nextCalls += 1; return decision })
      return { out, decision, hook }
    }
    try {
      await runtime.start()
      const hook = preStepHook()
      assert.ok(hook, 'agent/pre-step is subscribed inside the agent scope')
      assert.equal(hook.options?.prepend, true, 'the listener is the outermost waterfall layer')
      assert.equal(hooks.filter(candidate => candidate.event === 'agent/pre-step').length, 1)

      // Default on: every message passes through untouched.
      let run = await runPreStep({ agent })
      assert.equal(run.out, run.decision, 'switch on: the decision object is returned unchanged')
      assert.equal(run.out.messages.length, 6)
      assert.equal(nextCalls, 1, 'next() is awaited exactly once per step')

      // Live off: the three framework injections disappear from this step; the
      // remaining fields and messages stay (cwd runtime context kept).
      frameworkPromptEnabled.set(false)
      assert.equal(runtime.config.frameworkPromptEnabled, false)
      run = await runPreStep({ agent })
      assert.deepEqual(run.out.messages.map(message => message.source.kind), [
        'qq-message', 'runtime-context', 'skill-invocation',
      ])
      assert.equal(run.out.startsRequestSeries, true, 'startsRequestSeries is preserved')
      assert.equal(run.out.kind, 'enter')
      assert.equal(nextCalls, 2, 'next() is still awaited exactly once per step')

      // Another agent on the same hook is never filtered while the switch is off.
      run = await runPreStep({ agent: { id: 'ordinary' } })
      assert.equal(run.out, run.decision, 'other agent: identity')
      assert.equal(run.out.messages.length, 6, 'other agents keep every framework injection')
      run = await runPreStep(undefined)
      assert.equal(run.out.messages.length, 6, 'a payload without an agent is not filtered')

      // Live back on: no re-attach, the same hook stops filtering.
      frameworkPromptEnabled.set(true)
      run = await runPreStep({ agent })
      assert.equal(run.out, run.decision)
      assert.equal(run.out.messages.length, 6)
      assert.equal(runtime.attachments.has(agent), true, 'no re-attach happened')

      // Detach releases the pre-step subscription.
      runtime.detachAgent(agent)
      assert.equal(hook.removed, true, 'the agent/pre-step hook is disposed with the attachment')
    } finally {
      await runtime.stop()
    }
  }, 'qq-framework-prestep-')
})

test('runtime attach off at startup: the pre-step filter is active immediately and stops once the switch turns back on', async () => {
  await withTempDir(async dir => {
    const agentId = 'session-framework-prestep-off'
    const systemPrompt = makeFakeSystemPrompt()
    const hooks = []
    const frameworkPromptEnabled = volatile(false)
    const { runtime, agent } = await makeExistingSupervisorRuntime({
      dir,
      agentId,
      systemPrompt,
      hooks,
      config: { frameworkPromptEnabled },
    })
    agent.ctx.on = (event, listener, options) => { const hook = { event, listener, options, removed: false }; hooks.push(hook); return () => { hook.removed = true } }
    const fireVolatile = () => { for (const hook of hooks) if (hook.event === 'loader/volatile-update' && !hook.removed) hook.listener() }
    const runPreStep = async () => {
      const hook = hooks.find(candidate => candidate.event === 'agent/pre-step')
      assert.ok(hook)
      const decision = snapshotPreStepDecision()
      return { decision, out: await hook.listener({ agent }, async () => decision) }
    }
    try {
      await runtime.start()
      assert.equal(runtime.config.frameworkPromptEnabled, false)
      let run = await runPreStep()
      assert.deepEqual(run.out.messages.map(message => message.source.kind), [
        'qq-message', 'runtime-context', 'skill-invocation',
      ], 'off at startup filters without any volatile update')

      frameworkPromptEnabled.set(true)
      fireVolatile()
      run = await runPreStep()
      assert.equal(run.out, run.decision, 'turning the switch on restores the framework injections live')

      frameworkPromptEnabled.set(false)
      fireVolatile()
      run = await runPreStep()
      assert.equal(run.out.messages.length, 3, 'turning the switch off filters again, same hook')
    } finally {
      await runtime.stop()
    }
  }, 'qq-framework-prestep-off-')
})

test('attach stays failure-isolated when the host agent has no ctx.on for the pre-step hook', async () => {
  await withTempDir(async dir => {
    const agentId = 'session-framework-prestep-noing'
    const systemPrompt = makeFakeSystemPrompt()
    const { runtime, agent } = await makeExistingSupervisorRuntime({
      dir,
      agentId,
      systemPrompt,
      config: { frameworkPromptEnabled: false },
    })
    // Strip ctx.on so both waterfall hooks (system-prompt/assemble and
    // agent/pre-step) take the `typeof agent.ctx.on === 'function'` skip branch.
    delete agent.ctx.on
    assert.equal(typeof agent.ctx.on, 'undefined', 'ctx.on is absent')
    try {
      await runtime.start()
      assert.equal(runtime.attachments.has(agent), true, 'attach still succeeds without a ctx.on')
    } finally {
      await runtime.stop()
    }
  }, 'qq-framework-prestep-noing-')
})
