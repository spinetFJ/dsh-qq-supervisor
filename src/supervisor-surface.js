/**
 * Model-visible surface control for the QQ supervisor only.
 *
 * We cannot edit DSH. Q-dsh changes only what the supervisor agent can see:
 * Computer Use is disabled for it (its system section is dropped and its DSH
 * tools are hidden from the supervisor's registry view), while description
 * slimming asks the shared tool registry for shallow copies of other tools.
 * Original execute functions and full schema structure remain untouched for
 * every other agent. Complete originals stay in toolkit manuals.
 */

export const CUA_SECTION_NAME = 'computer-use:dsh-cua'

/**
 * DSH tools that are removed from the supervisor's registry view. DSH's CUA
 * provider registers these in the same agent scope as our tools, so
 * `ctx.tools.restrict()` cannot hide them (restrictions only filter inherited
 * tools). The supervisor-only overlay removes them from getAll/get and from
 * the execution root instead; the runtime also installs a guard that denies a
 * stale call by name. Other agents still receive their normal CUA tools.
 */
export const SUPERVISOR_DISABLED_TOOL_NAMES = Object.freeze(['cua_run_code', 'cua'])

/**
 * DSH-injected sections that are unrelated to the QQ supervisor's actual
 * tools/workflow. They are matched by exact section name and only hidden from
 * the supervisor agent's assembled presentation; registrations and other
 * agents are untouched.
 */
export const REMOVED_SUPERVISOR_SECTIONS = new Set([
  'timeline:planning',
  'ui:deliverable-file-references',
  'app:web-surface',
  'provider-model-call:disclosure',
  'unconditional-obedience:directive',
])

/**
 * A previously admitted DSH section must be withdrawn with empty text, not
 * omitted: DSH deliberately leaves an omitted admitted section's old
 * instructions in place. Emptying `computer-use:dsh-cua` makes DSH emit its
 * normal supersession update for existing supervisor sessions and prevents
 * the section from ever being admitted to new ones. Other agents keep it.
 */
export const WITHDRAWN_SUPERVISOR_SECTIONS = new Set([CUA_SECTION_NAME])

/**
 * Sections the QQ supervisor itself owns and registers on the shared
 * SystemPrompt service (`deployment:persona-prefix`,
 * `qq-supervisor:operating`). They are the ONLY text allowed to survive the
 * supervisor's `frameworkPromptEnabled=false` mode. The allowlist is
 * name-based on purpose: every other section, including any DSH framework
 * section added by a future DSH version, is withdrawn instead of relying on
 * a hard-coded blocklist.
 */
export const SUPERVISOR_OWN_SECTION_NAMES = new Set([
  'deployment:persona-prefix',
  'qq-supervisor:operating',
])

/**
 * Supervisor-only prompt presentation control.
 *
 * Default (`options.frameworkOff` false/absent): whole unrelated sections are
 * removed; the CUA guidance/pointer section is emptied so DSH withdraws any
 * previously admitted copy. This is the original behaviour.
 *
 * `options.frameworkOff === true`: the whole DSH framework system-prompt layer
 * is withdrawn from the supervisor only. Sections are kept in the assembly
 * (never omitted) and every non-supervisor section is emptied with
 * `interpolate: false` so DSH emits its normal supersession update for
 * already-admitted sections and never admits new ones; DSH requires empty
 * text for withdrawal because an omitted admitted section leaves its old
 * instructions in place. Only `SUPERVISOR_OWN_SECTION_NAMES` keep their text.
 * Presentation contexts are cleared (`contexts = []`), which removes the cwd
 * context (and every other registered runtime context) from the supervisor's
 * presentation only. No compensating rule text is added anywhere.
 *
 * Other agents are never touched: the whole function bails out unless
 * `context.agent === agent`.
 *
 * @param {any} assembly
 * @param {any} context
 * @param {any} agent
 * @param {{ frameworkOff?: boolean }} [options]
 */
export function slimSupervisorPromptAssembly(assembly, context, agent, options = {}) {
  if (context?.agent !== agent || assembly === null || typeof assembly !== 'object') return assembly
  const frameworkOff = options.frameworkOff === true
  if (Array.isArray(assembly.sections)) {
    if (frameworkOff) {
      for (const section of assembly.sections) {
        if (section === null || typeof section !== 'object') continue
        if (SUPERVISOR_OWN_SECTION_NAMES.has(section.name)) continue
        if (section.retire === true) continue
        section.text = ''
        section.interpolate = false
      }
    } else {
      const original = assembly.sections
      const sections = []
      for (const section of original) {
        if (REMOVED_SUPERVISOR_SECTIONS.has(section.name)) continue
        if (WITHDRAWN_SUPERVISOR_SECTIONS.has(section.name) && section.retire !== true) {
          section.text = ''
          section.interpolate = false
        }
        sections.push(section)
      }
      if (sections.length !== original.length) assembly.sections = sections
    }
  }
  if (frameworkOff && Array.isArray(assembly.contexts)) assembly.contexts = []
  return assembly
}

/**
 * DSH framework user-message injections that `frameworkPromptEnabled=false`
 * additionally removes from the supervisor's model step (agent/pre-step
 * waterfall payload). Exactly these three source kinds:
 *   - 'skill-catalog'      技能目录（系统提示里工具 schema 仍保留，skill 等工具照常可调用）
 *   - 'time-context'       时间
 *   - 'agent-instructions' AGENTS.md
 * Everything else survives untouched, notably 'runtime-context' (the required
 * working-directory/cwd context) and 'skill-invocation', plus ordinary user
 * messages. No compensating text is inserted.
 */
export const FRAMEWORK_INJECTION_KINDS = new Set([
  'skill-catalog',
  'time-context',
  'agent-instructions',
])

/**
 * Supervisor-only filter for DSH framework user injections in the
 * `agent/pre-step` waterfall decision.
 *
 * The pre-step decision is `{ kind: 'enter', messages, startsRequestSeries? }`
 * (or `{ kind: 'skip' }`). When `frameworkOff === true`, the payload belongs to
 * this supervisor agent, and the decision enters, the three framework
 * injection messages are dropped from the step input before they are appended
 * to the session. Every other decision field (e.g. `startsRequestSeries`) and
 * every other message (runtime-context/cwd, skill-invocation, ordinary user)
 * are preserved. In all other cases (switch on, another agent, non-enter, or a
 * malformed decision) the decision is returned unchanged. Tool schemas are not
 * touched here: they live on the request, so skill tools stay callable.
 *
 * @param {any} decision
 * @param {{ payloadAgent?: any, agent?: any, frameworkOff?: boolean }} [options]
 */
export function slimSupervisorPreStepDecision(decision, options = {}) {
  const { payloadAgent, agent, frameworkOff } = options
  if (frameworkOff !== true || payloadAgent !== agent || decision?.kind !== 'enter' || !Array.isArray(decision.messages)) {
    return decision
  }
  return {
    ...decision,
    messages: decision.messages.filter(message => !FRAMEWORK_INJECTION_KINDS.has(message?.source?.kind)),
  }
}

const TOOL_DESCRIPTION_OVERRIDES = {
  pwsh: 'Run a PowerShell command in a fresh pwsh process; supports workdir, background jobs, timeout and sandbox escalation. Details: qq_toolkit path="tools/pwsh".',
  plugin_manager: 'Manage profile plugins/bundles (list, enable/disable, install/remove, version exemptions). Requires danger-full-access; changes affect every session. Full cautions: qq_toolkit path="tools/plugin_manager".',
  schedule_create: 'Create a scheduled task. At each rrule occurrence prompt is delivered to target as a session message. Returns id and next occurrence; missed occurrences coalesce after downtime. Details: qq_toolkit path="tools/schedule_create".',
  schedule_edit: 'Update or delete a scheduled task. Details: qq_toolkit path="tools/schedule_edit".',
}

const TOOL_PROPERTY_OVERRIDES = {
  pwsh: {
    description: 'Short active-voice summary (5–10 words).',
    command: 'PowerShell command to execute.',
    timeoutMs: 'Timeout ms; on expiry the command continues as a background job. Default/cap apply.',
    workdir: 'Working directory; defaults to session workspace.',
    run_in_background: 'Run in background and return a job id immediately.',
    sandbox_permissions: 'Wider sandbox permission for one retry of the exact denied command; approval required.',
    justification: 'Required with sandbox_permissions: one sentence explaining why wider access is needed.',
  },
  plugin_manager: {
    target: 'Plugin entry id, bundle package, or install spec for the action.',
    enabled: 'Required for set operations; true grants / false revokes an exemption.',
    runtimeVersion: 'For set_version_exemption: exact DSH version; target is package-name@version.',
    acceptRisk: 'For exemptions: true only after required warning and explicit approval for this exact pair.',
    approvedBuilds: 'For install_bundle: pendingBuilds names explicitly approved to run install scripts in this conversation.',
    registry: 'For install_bundle: npm registry URL to ask first.',
  },
  schedule_create: {
    title: 'Task name ≤120 chars: action plus object; omit timing/status/ids/suffixes.',
    rrule: 'RFC 5545 subset: one DTSTART line + one RRULE line. Full syntax/time-zone rules: qq_toolkit path="tools/schedule_create".',
    target: 'this_session | new_once | new; new sessions start in the caller\'s workspace (its cwd when the caller has no workspace) with its composed preset. Full behavior: qq_toolkit path="tools/schedule_create".',
  },
  schedule_edit: {
    title: 'Task name ≤120 chars: action plus object; omit timing/status/ids/suffixes.',
    target: 'Omit to retain destination/settings; new_once reserves another Session; new targets start in the caller\'s workspace (its cwd when unowned) with its composed preset; same choices as schedule_create.',
    active: 'false pauses; true resumes if a future occurrence exists; otherwise also provide new rrule.',
    expectedUpdatedAt: 'updatedAt from latest result; stale value returns schedule_conflict without changes.',
  },
  qq_chat: {
    action: 'Action to run.',
    chat: 'Chat key: group:<gid> or private:<uin>; required for send/send_file/history; required for non-owner search.',
    text: 'Message text for send (plain text; not Markdown). Optional with sticker.',
    allow_long: 'Legacy compatibility only; the style hard gate is off by default, so this has no effect and may be omitted. If styleGateEnabled is explicitly enabled, true waives only styleMaxChars, never styleMaxConsecutiveText.',
    sticker: 'Cached sticker name/file from qq_sticker list; sent as image with sub_type=1.',
    file: 'send_file: local regular file path; relative to current working directory.',
    name: 'send_file: display filename (no path separators); defaults to basename.',
    user_id: 'send_poke: target QQ; required in groups, optional for private (must be peer).',
    flag: 'accept_group_invite: msgseq/flag from qun.invite card URL.',
    group_id: 'accept_group_invite: optional expected group number; verifies and skips already-accepted.',
    limit: 'Max rows/messages: chats default 100; history/search default 20, max 100.',
    offset: 'search: matching messages to skip (default 0).',
    query: 'search: case-insensitive literal text substring.',
    after: 'search: inclusive lower bound (epoch ms or ISO; bare YYYY-MM-DD = local midnight).',
    before: 'search: exclusive upper bound (epoch ms or ISO; bare YYYY-MM-DD = local midnight).',
    source: 'history: ledger (default) or remote (OneBot server history).',
    message_seq: 'history source=remote: start at this message_seq to page older.',
  },
}

/**
 * Shallow-copy one definition with shorter model-visible descriptions.
 * Everything else, including execute/finalize/project callbacks and all
 * parameters, required/enum/type/default constraints, is preserved.
 */
export function applyToolSurfaceSlimming(definition) {
  const description = TOOL_DESCRIPTION_OVERRIDES[definition.name]
  const propertyOverrides = TOOL_PROPERTY_OVERRIDES[definition.name]
  if (description === undefined && propertyOverrides === undefined) return definition
  let parameters = definition.parameters
  if (propertyOverrides !== undefined && parameters?.properties !== undefined) {
    parameters = structuredClone(parameters)
    for (const [name, text] of Object.entries(propertyOverrides)) {
      const property = parameters.properties[name]
      if (property !== undefined && typeof property === 'object') property.description = text
    }
  }
  return {
    ...definition,
    ...(description === undefined ? {} : { description }),
    parameters,
  }
}

const SURFACE_STATE = Symbol.for('dsh.qq-supervisor.tool-surface-overlay')

/**
 * Install the supervisor-only schema overlay on the shared ToolsService.
 * Generations share one pair of wrappers; a new generation replaces the
 * active record, and only the last active disposer restores the originals.
 *
 * @returns {() => void}
 */
export function installSupervisorToolSurfaceOverlay(toolsService, agent) {
  if (toolsService === null || typeof toolsService !== 'object') return () => {}
  // ToolsService.execute() checks the declaration against the selected root
  // registry directly (`root.get`) rather than ToolsService.get(). If that
  // lookup returns the original definition while the step declared our copy,
  // DSH rejects the call as UNKNOWN_TOOL. Patch that exact execution path too.
  let root
  try {
    root = typeof toolsService.selectRoot === 'function' ? toolsService.selectRoot(agent) : undefined
  } catch {
    root = undefined
  }
  if (root === undefined || root === null || typeof root.get !== 'function') return () => {}
  let state = toolsService[SURFACE_STATE]
  if (state === undefined || state === null) {
    const originals = {
      getAll: toolsService.getAll,
      get: toolsService.get,
    }
    if (typeof originals.getAll !== 'function' || typeof originals.get !== 'function') return () => {}
    state = { active: null, originals, wrappers: {}, clones: new WeakMap(), clonesSet: new WeakSet(), rootWrappers: new Map() }
    const getAll = function (...args) {
      const list = originals.getAll.apply(this, args)
      const current = toolsService[SURFACE_STATE]
      const active = current?.active
      if (active === undefined || active === null || args[0] !== active.agent) return list
      return list
        .filter(definition => !active.hidden.has(definition.name))
        .map(definition => active.transform(definition))
    }
    const get = function (name, scope) {
      const current = toolsService[SURFACE_STATE]
      const active = current?.active
      if (active !== undefined && active !== null && scope === active.agent && active.hidden.has(name)) return undefined
      const definition = originals.get.apply(this, arguments)
      if (active === undefined || active === null || scope !== active.agent || definition === undefined) return definition
      return active.transform(definition)
    }
    state.wrappers = { getAll, get }
    Object.defineProperty(toolsService, SURFACE_STATE, {
      value: state,
      configurable: true,
      writable: true,
      enumerable: false,
    })
    toolsService.getAll = getAll
    toolsService.get = get
  }
  if (!state.rootWrappers.has(root)) {
    const originalRootGet = root.get
    const rootGet = function (name, scope) {
      const current = toolsService[SURFACE_STATE]
      const active = current?.active
      if (active !== undefined && active !== null && scope === active.agent && active.hidden.has(name)) return undefined
      const definition = originalRootGet.apply(this, arguments)
      if (active === undefined || active === null || scope !== active.agent || definition === undefined) return definition
      return active.transform(definition)
    }
    state.rootWrappers.set(root, { original: originalRootGet, wrapper: rootGet })
    root.get = rootGet
  }

  const record = {
    agent,
    disposed: false,
    hidden: new Set(SUPERVISOR_DISABLED_TOOL_NAMES),
    transform(definition) {
      if (definition === null || definition === undefined) return definition
      if (state.clonesSet.has(definition)) return definition
      const existing = state.clones.get(definition)
      if (existing !== undefined) return existing
      const next = applyToolSurfaceSlimming(definition)
      if (next !== definition) {
        state.clones.set(definition, next)
        state.clonesSet.add(next)
      }
      return next
    },
  }
  const previous = state.active
  if (previous !== null && previous !== undefined) previous.disposed = true
  state.active = record

  return () => {
    if (record.disposed && state.active !== record) return
    record.disposed = true
    if (toolsService[SURFACE_STATE] !== state || state.active !== record) return
    state.active = null
    if (toolsService.getAll === state.wrappers.getAll) toolsService.getAll = state.originals.getAll
    if (toolsService.get === state.wrappers.get) toolsService.get = state.originals.get
    for (const [targetRoot, entry] of state.rootWrappers) {
      if (targetRoot.get === entry.wrapper) targetRoot.get = entry.original
    }
    state.rootWrappers.clear()
    delete toolsService[SURFACE_STATE]
  }
}
