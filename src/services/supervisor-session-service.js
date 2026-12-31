/**
 * Supervisor session service: the supervisor session lifecycle (ensure/create/
 * adopt/fork/archive, per-agent tool & prompt attachment, preset/model defaults),
 * self-compaction scheduling and ordinary-session completion notices, extracted
 * verbatim from QQSupervisorRuntime. All shared state stays on the runtime and
 * is read dynamically through this.rt (attachments/sessionId/sessionInitError/
 * tools/selfCompaction fields/sessionCompletionNotifier/config/ctx/domain/
 * abort/stopping are replaced during the lifecycle; never snapshot them).
 * Cross-subsystem calls go through public runtime methods only (backlog,
 * notifySupervisor, personaPromptText, ensureWorkspaceMembership,
 * resetQqTurnTracking); within this group the service calls its own methods.
 */

import { randomUUID } from 'node:crypto'
import { DEFAULT_META, META_KEY } from '../state.js'
import { SUPERVISOR_NATIVE_TOOL_NAMES } from '../tools/index.js'
import { buildPromptText } from '../prompt.js'
import { clipUtf8, formatLocalIso } from '../lib/text.js'
import {
  installSupervisorToolSurfaceOverlay,
  slimSupervisorPromptAssembly,
  slimSupervisorPreStepDecision,
} from '../supervisor-surface.js'
import {
  SessionCompletionNotifier,
  buildSessionCompletionNotice,
  completionFromEvents,
} from '../session-notifications.js'
import { lookupService } from '../dsh/services.js'
import { DSH_EVENTS, subscribe } from '../dsh/events.js'
import { QQ_OPERATING_PROMPT_ORDER, QQ_PERSONA_PREFIX_ORDER } from '../prompt.js'

export class SupervisorSessionService {
  /** @param {any} runtime */
  constructor(runtime) {
    this.rt = runtime
  }

  // -------------------------------------------------------------------------
  // Supervisor session lifecycle
  // -------------------------------------------------------------------------

  async ensureSupervisor() {
    const meta = this.rt.domain.table('meta').get(META_KEY) ?? { ...DEFAULT_META }
    let id = meta.supervisorSessionId
    if (typeof id === 'string' && id.length > 0) {
      this.rt.sessionId = id
      const found = await this.rt.ctx.sessionController.resolveAgent(id)
      if ('agent' in found) {
        this.#attachAgent(found.agent)
        this.rt.sessionInitError = undefined
        await this.rt.ensureWorkspaceMembership(id)
        await this.#ensureToolVisibility(found.agent)
        return found.agent
      }
      const code = found?.error?.code
      if (code !== 'session/not-found') {
        throw new Error(`cannot resolve supervisor session ${id}: ${code ?? found?.error?.message ?? 'unknown error'}`)
      }
      // A session may have been archived; try to bring it back before giving up.
      const registry = lookupService(this.rt.ctx, 'workspaceRegistry')
      if (registry?.archivedSessionIds?.includes?.(id)) {
        try {
          await registry.unarchiveSession(id)
          const retried = await this.rt.ctx.sessionController.resolveAgent(id)
          if ('agent' in retried) {
            this.#attachAgent(retried.agent)
            this.rt.sessionInitError = undefined
            await this.rt.ensureWorkspaceMembership(id)
            await this.#ensureToolVisibility(retried.agent)
            return retried.agent
          }
        } catch (error) {
          this.rt.log('warn', `could not unarchive supervisor session ${id}: ${String(error?.message ?? error)}`)
        }
      }
      this.rt.log('warn', `stored supervisor session ${id} no longer exists; creating a new one`)
    }

    return await this.createSupervisorSession()
  }

  /**
   * Create a fresh supervisor session in the current workspace root and make
   * it the durable QQ target. On 0.4 DSH workspace ownership is fixed when a
   * session is attached (account-based, not cwd-based), so a workspace switch
   * must create a session here rather than only calling workingDirectory.set
   * on the old one.
   */
  async createSupervisorSession() {
    const newId = randomUUID()
    const created = await this.rt.ctx.sessionController.create({
      sessionId: newId,
      cwd: this.rt.workspaceRoot,
      agentPreset: 'qq-supervisor',
    })
    const actual = String(created?.sessionId ?? newId)
    const found = await this.rt.ctx.sessionController.resolveAgent(actual)
    if (!('agent' in found)) {
      throw new Error(`created supervisor session ${actual} but could not resolve it: ${found?.error?.code ?? 'unknown error'}`)
    }
    const agent = found.agent
    return await this.adoptSupervisorAgent(agent)
  }

  /**
   * Make `agent` the durable QQ target after its header is already stored with
   * the current workspace root. Shared by blank-session creation and the
   * history-preserving fork used by a settings workspace move.
   */
  async adoptSupervisorAgent(agent) {
    const actual = String(agent.id)
    await this.rt.domain.table('meta').update(META_KEY, current => ({
      ...current,
      supervisorSessionId: actual,
      createdAt: current?.createdAt ?? Date.now(),
    }))
    if (String(this.rt.sessionId ?? '') !== actual) this.rt.resetQqTurnTracking()
    this.rt.sessionId = actual
    this.#attachAgent(agent)
    this.rt.sessionInitError = undefined
    const attached = await this.rt.ensureWorkspaceMembership(actual)
    if (attached !== true && lookupService(this.rt.ctx, 'workspaceRegistry') !== undefined) {
      this.rt.log('warn', `supervisor session ${actual} was created but could not be attached to workspace ${this.rt.workspaceRoot}`)
    }
    await this.#ensureToolVisibility(agent)
    await this.#applySupervisorDefaults(agent)
    return agent
  }

  /**
   * Copy the completed history of `sourceSessionId` into a new session whose
   * immutable header cwd is the current workspace root. DSH exposes this cwd
   * override on the underlying SessionData.fork API even though the Remote
   * session.fork endpoint does not accept a cwd. The source session is left
   * untouched as a backup in its original workspace.
   *
   * This relocation path deliberately does NOT use controller.forkSession:
   * that Host API attaches the child to the SOURCE session's workspace,
   * while a workspace move must land the child in the new root's workspace.
   *
   * On 0.4 observation.events is deprecated and a cold read appends
   * in-memory interrupted-turn closers beyond persistedEventCount; forking
   * at such a synthetic boundary fails with INVALID_BOUNDARY. Read only the
   * stored prefix through data.readEvents (async on 0.4) and pick the last
   * stored turn/end as the boundary.
   *
   * @param {string} sourceSessionId
   */
  async forkSupervisorSession(sourceSessionId) {
    const query = lookupService(this.rt.ctx, 'sessionQuery')
    if (query === undefined || typeof query.observeSession !== 'function') {
      throw new Error('sessionQuery is unavailable; cannot copy the previous supervisor history')
    }
    const observation = await query.observeSession(sourceSessionId, { projectionMode: 'none' })
    const release = () => {
      try {
        if (typeof Symbol.dispose === 'symbol' && typeof observation[Symbol.dispose] === 'function') return observation[Symbol.dispose]()
        if (typeof observation.dispose === 'function') return observation.dispose()
      } catch { /* ignore lease cleanup errors */ }
    }
    try {
      const endSeq = observation.persistedEventCount ?? observation.cursor + 1
      const stored = await observation.data.readEvents(0, endSeq)
      const events = Array.isArray(stored) ? stored : []
      let boundary
      for (let index = events.length - 1; index >= 0; index -= 1) {
        if (events[index]?.type === 'turn/end') {
          boundary = Number(events[index].seq ?? index)
          break
        }
      }
      if (boundary === undefined || !Number.isSafeInteger(boundary) || boundary < 0) return undefined
      const sourceHeader = observation.header ?? observation.data?.header
      const presetId = typeof sourceHeader?.agentPreset === 'string' && sourceHeader.agentPreset.length > 0
        ? sourceHeader.agentPreset
        : 'qq-supervisor'
      const childId = `session-${randomUUID()}`
      const data = await observation.data.fork(childId, {
        at: boundary,
        meta: { cwd: this.rt.workspaceRoot, agentPreset: presetId },
      })
      let agentOptions
      const chosen = this.rt.config.provider.length > 0 && this.rt.config.model.length > 0
        ? { provider: this.rt.config.provider, model: this.rt.config.model }
        : lookupService(this.rt.ctx, 'agentDefaultModel')?.currentSelection?.()
      if (typeof chosen?.provider === 'string' && typeof chosen?.model === 'string' && chosen.provider.length > 0 && chosen.model.length > 0) {
        agentOptions = {
          provider: chosen.provider,
          model: chosen.model,
          ...(chosen.reasoningEffort === undefined ? {} : { reasoningEffort: chosen.reasoningEffort }),
        }
      }
      let setup
      const composer = lookupService(this.rt.ctx, 'sessionController')?.agents
      if (composer !== undefined && typeof composer.composeAgent === 'function') {
        const composition = await composer.composeAgent(presetId)
        setup = composition.setup
      } else {
        const presets = lookupService(this.rt.ctx, 'agentPresets')
        if (presets !== undefined && typeof presets.resolve === 'function' && typeof presets.mount === 'function') {
          const resolved = await presets.resolve(presetId)
          setup = async (agentCtx) => { await presets.mount(agentCtx, resolved.id) }
        }
      }
      if (typeof this.rt.ctx.agents?.createFromData !== 'function') {
        throw new Error('agents.createFromData is unavailable; cannot activate the copied history')
      }
      // 0.4 ignores the old mode:'create' field; options carry only
      // agentOptions/setup. The returned handle is the sole owner of the
      // adopted agent — never dispose it here.
      const handle = await this.rt.ctx.agents.createFromData(data, {
        ...(agentOptions === undefined ? {} : { agentOptions }),
        ...(setup === undefined ? {} : { setup }),
      })
      return await this.adoptSupervisorAgent(handle.agent)
    } finally {
      try { await release() } catch { /* ignore */ }
    }
  }

  /**
   * Archive every other QQ supervisor session after a history-preserving
   * migration. The new active session is excluded; existing archived ids are
   * skipped; an individual archive failure is reported without rolling back
   * the already-successful migration.
   *
   * @param {string | undefined} previousSessionId
   */
  async archiveSupersededSupervisorSessions(previousSessionId) {
    const registry = lookupService(this.rt.ctx, 'workspaceRegistry')
    if (registry === undefined || typeof registry.archiveSession !== 'function') return { archived: [], errors: [] }
    const archivedIds = new Set(Array.isArray(registry.archivedSessionIds) ? registry.archivedSessionIds : [])
    const candidates = new Set()
    if (typeof previousSessionId === 'string' && previousSessionId.length > 0) candidates.add(previousSessionId)
    const query = lookupService(this.rt.ctx, 'sessionQuery')
    if (query !== undefined && typeof query.listSessions === 'function') {
      try {
        const records = await query.listSessions()
        for (const record of Array.isArray(records) ? records : []) {
          const header = record?.header ?? record?.session ?? record
          if (header?.agentPreset !== 'qq-supervisor') continue
          const id = String(header?.id ?? record?.id ?? '')
          if (id.length > 0) candidates.add(id)
        }
      } catch (error) {
        this.rt.log('warn', `could not list old QQ supervisor sessions for archiving: ${String(error?.message ?? error)}`)
      }
    }
    candidates.delete(this.rt.sessionId)
    const archived = []
    const errors = []
    for (const id of candidates) {
      if (archivedIds.has(id)) continue
      try {
        await registry.archiveSession(id, { stopActivity: true })
        archived.push(id)
        archivedIds.add(id)
      } catch (error) {
        errors.push({ sessionId: id, message: String(error?.message ?? error) })
        this.rt.log('warn', `could not archive old QQ supervisor session ${id}: ${String(error?.message ?? error)}`)
      }
    }
    return { archived, errors }
  }

  /**
   * Hot-reloading this bundle updates our tool definitions, but an existing
   * Agent stays pinned to the preset revision it originally joined. That old
   * revision's tool-registry allow-list does not know a newly added tool
   * (qq_persona, qq_media, qq_cd, read_image, ...), so the tool is registered
   * yet filtered out of what the supervisor can see. When that happens on an
   * idle agent, rebind it to the current revision of the same preset and
   * re-attach our sections/tools.
   */
  async #ensureToolVisibility(agent) {
    const names = [...this.rt.tools.map(tool => tool.name), ...SUPERVISOR_NATIVE_TOOL_NAMES]
      .filter(name => name !== 'read_image' || lookupService(this.rt.ctx, 'attachments') !== undefined)
    const missing = () => {
      try {
        const visible = new Set(agent.ctx.tools.getAll(agent).map(tool => tool.name))
        return names.filter(name => !visible.has(name))
      } catch (error) {
        this.rt.log('warn', `could not inspect supervisor tools: ${String(error?.message ?? error)}`)
        return []
      }
    }
    if (missing().length === 0) return
    if (agent.status === 'running') {
      this.rt.log('warn', 'supervisor preset is stale for new tools but a turn is running; they will appear after a restart')
      return
    }
    const presets = lookupService(this.rt.ctx, 'agentPresets')
    if (!presets || typeof presets.recompose !== 'function') return
    try {
      const dispose = this.rt.attachments.get(agent)
      if (dispose !== undefined) {
        try { dispose() } catch { /* ignore */ }
        this.rt.attachments.delete(agent)
      }
      await presets.recompose(agent.ctx, 'qq-supervisor')
      this.#attachAgent(agent)
      const still = missing()
      if (still.length > 0) {
        this.rt.log('warn', `supervisor tools still hidden after preset rebind: ${still.join(', ')}`)
      } else {
        this.rt.log('info', 'supervisor preset rebound to the current revision for its new tools')
      }
    } catch (error) {
      this.rt.log('warn', `could not rebind supervisor preset for new tools: ${String(error?.message ?? error)}`)
    }
  }

  async #applySupervisorDefaults(agent) {
    const presets = lookupService(this.rt.ctx, 'permissionPresets')
    if (presets && typeof presets.set === 'function') {
      try {
        const names = presets.names ?? (presets.catalog?.().options?.map?.(option => option.value) ?? [])
        if (names.includes('danger-full-access')) {
          presets.set(agent.session, 'danger-full-access')
          this.rt.log('info', 'supervisor session permission preset set to danger-full-access')
        } else {
          this.rt.log('warn', 'danger-full-access permission preset is not available; plugin_manager may require approval')
        }
      } catch (error) {
        this.rt.log('warn', `could not set supervisor permission preset: ${String(error?.message ?? error)}`)
      }
    }
    await this.#applyConfiguredModel(agent)
    try {
      await this.rt.ctx.sessionController.rename({ sessionId: String(agent.id), title: 'QQ 总控' })
    } catch (error) {
      this.rt.log('warn', `could not rename supervisor session: ${String(error?.message ?? error)}`)
    }
  }

  /**
   * Apply the optional manager model to a newly created/forked supervisor
   * Session via agent.model.select(), which appends a session-local
   * model/selection event. Existing sessions deliberately do not reapply this
   * on plugin reload: the owner may have selected another model in the UI or
   * via dsh_sessions, and reloads must not overwrite that choice. Unlike
   * sessionController.selectModel this never changes the profile default.
   * @param {any} agent
   */
  async #applyConfiguredModel(agent) {
    if (this.rt.config.provider.length === 0 || this.rt.config.model.length === 0) return
    const selected = { provider: this.rt.config.provider, model: this.rt.config.model }
    try {
      const llm = lookupService(this.rt.ctx, 'llm')
      if (typeof llm?.resolveCallConfig === 'function') await llm.resolveCallConfig(selected)
      if (typeof agent.model?.select !== 'function') throw new Error('agent has no model selector')
      agent.model.select(selected)
    } catch (error) {
      this.rt.log('warn', `could not apply supervisor model ${selected.provider}/${selected.model}: ${String(error?.message ?? error)}`)
    }
  }

  onAgentCreated(payload) {
    const agent = payload?.agent
    if (agent === undefined) return
    if (this.rt.sessionId !== undefined && String(agent.id) === String(this.rt.sessionId)) {
      this.#attachAgent(agent)
    }
  }

  onAgentDisposed(payload) {
    const agent = payload?.agent
    if (agent === undefined) return
    if (this.rt.sessionId !== undefined && String(agent.id) === String(this.rt.sessionId)) {
      this.rt.currentSupervisorStep = undefined
      this.rt.currentStepReasoning = undefined
    }
    this.detachAgent(agent)
  }

  detachAgent(agent) {
    const dispose = this.rt.attachments.get(agent)
    if (dispose !== undefined) {
      try { dispose() } catch { /* ignore */ }
      this.rt.attachments.delete(agent)
    }
  }

  /**
   * Reconcile the supervisor-scope runtime-context suppressor with the live
   * frameworkPromptEnabled switch. The host returns the exact Cordis effect
   * disposer; we hold it while the switch is off and release it as soon as the
   * switch turns back on. A watcher runs only while attached AND off, so the
   * already-open attachment effect stays the single owner and no work happens
   * while the feature keeps its default (on) state.
   *
   * Every host touch is optional: a Host without suppressRuntimeContext()
   * degrades to "no suppression" (the waterfall still clears contexts from the
   * supervisor's presentation) and a throwing call is logged, never thrown.
   *
   * @param {any} agent
   * @param {() => boolean} frameworkOff
   * @returns {() => void}
   */
  #installRuntimeContextSuppression(agent, frameworkOff) {
    const systemPrompt = agent?.ctx?.systemPrompt
    if (systemPrompt === undefined || systemPrompt === null || typeof systemPrompt !== 'object') return () => {}
    if (typeof systemPrompt.suppressRuntimeContext !== 'function') return () => {}
    if (typeof this.rt.ctx?.on !== 'function') return () => {}
    // The host returns the exact Cordis effect disposer; it is also released
    // automatically if the supervisor scope itself is torn down.
    let release
    let watcher
    const stopWatcher = () => {
      const off = watcher
      watcher = undefined
      if (off === undefined) return
      try { off() } catch { /* ignore */ }
    }
    const arm = () => {
      if (release !== undefined) return
      try {
        const result = systemPrompt.suppressRuntimeContext()
        if (typeof result === 'function') release = result
      } catch (error) {
        this.rt.log('warn', `could not suppress supervisor runtime context: ${String(error?.message ?? error)}`)
      }
    }
    const disarm = () => {
      const current = release
      release = undefined
      if (current === undefined) return
      try { current() } catch { /* ignore */ }
    }
    const reconcile = () => {
      if (frameworkOff()) arm()
      else disarm()
    }
    // Follow loader/volatile-update for the lifetime of the attachment so the
    // suppressor arms/disarms on every live toggle in both directions.
    const off = subscribe(this.rt.ctx, DSH_EVENTS.loaderVolatileUpdate, () => {
      try { reconcile() } catch (error) {
        this.rt.log('warn', `runtime-context suppression reconcile failed: ${String(error?.message ?? error)}`)
      }
    })
    watcher = () => { if (typeof off === 'function') off() }
    if (frameworkOff()) arm()
    return () => {
      stopWatcher()
      disarm()
    }
  }

  #attachAgent(agent) {
    if (this.rt.attachments.has(agent)) return
    try {
      const dispose = agent.ctx.effect(() => {
        const offTools = []
        for (const tool of this.rt.tools) offTools.push(agent.ctx.tools.register(tool))
        // DSH's harness:identity is fixed at -1000. Register the supervisor
        // persona at -2000 so it opens the system prompt; do not change DSH's
        // own identity section. Section selection is by name (nearest agent
        // scope wins), independent of order, so our same-name registration
        // still overrides the preset's static deployment persona fallback.
        const offPersona = agent.ctx.systemPrompt.section({
          name: 'deployment:persona-prefix',
          order: QQ_PERSONA_PREFIX_ORDER,
          text: () => this.rt.personaPromptText(),
          // Prompt text is user-editable (and memory content can contain
          // braces); do not run DSH's {{variable}} template interpolation.
          interpolate: false,
          retirement: 'QQ 总控插件已停用，之前的人格提示词不再适用。',
        })
        const offPrompt = agent.ctx.systemPrompt.section({
          name: 'qq-supervisor:operating',
          order: QQ_OPERATING_PROMPT_ORDER,
          text: () => buildPromptText(this.rt),
          interpolate: false,
          retirement: 'QQ 总控插件已停用，其操作规则和总控工具不再适用。',
        })
        // Supervisor-only presentation switch (volatile frameworkPromptEnabled).
        // Read live on every assembly so a settings save applies from the next
        // model step without re-attaching. Default true keeps DSH's framework
        // sections (the original slimSupervisorPromptAssembly behaviour).
        const frameworkOff = () => this.rt.config.frameworkPromptEnabled === false
        const offCuaPrompt = typeof agent.ctx.on === 'function'
          ? subscribe(agent.ctx, DSH_EVENTS.systemPromptAssemble, async (_assembly, context, next) => {
            const assembly = await next()
            return slimSupervisorPromptAssembly(assembly, context, agent, { frameworkOff: frameworkOff() })
          }, { prepend: true })
          : undefined
        // Supervisor-only framework user-injection filter (agent/pre-step
        // waterfall): when frameworkPromptEnabled=false, drop the skill
        // catalog, time context and AGENTS.md messages before they are
        // appended to the supervisor session. Tool schemas and required
        // runtime context (working-directory) stay; other agents are never
        // touched because the listener bails unless payload.agent === agent.
        const offPreStep = typeof agent.ctx.on === 'function'
          ? subscribe(agent.ctx, DSH_EVENTS.agentPreStep, async (payload, next) => {
            const decision = await next()
            return slimSupervisorPreStepDecision(decision, {
              payloadAgent: payload?.agent,
              agent,
              frameworkOff: this.rt.config.frameworkPromptEnabled === false,
            })
          }, { prepend: true })
          : undefined
        // Optional runtime contexts (cwd, time, ...) are non-required by
        // default; suppressRuntimeContext() removes them for the supervisor
        // scope only and is independent of other agents/sessions. Required
        // contexts (e.g. cwd when the Host mounts it with required:true) are
        // restored by refreshContext() and cannot be removed by this call.
        let offRuntimeContext = () => {}
        try {
          offRuntimeContext = this.#installRuntimeContextSuppression(agent, frameworkOff)
        } catch (error) {
          this.rt.log('warn', `could not install supervisor runtime-context suppression: ${String(error?.message ?? error)}`)
        }
        const offToolSurface = installSupervisorToolSurfaceOverlay(agent.ctx.tools, agent)
        return () => {
          try { offRuntimeContext?.() } catch { /* ignore */ }
          try { offCuaPrompt?.() } catch { /* ignore */ }
          try { offPreStep?.() } catch { /* ignore */ }
          try { offToolSurface?.() } catch { /* ignore */ }
          try { offPersona?.() } catch { /* ignore */ }
          try { offPrompt?.() } catch { /* ignore */ }
          for (const off of offTools.reverse()) {
            try { off?.() } catch { /* ignore */ }
          }
        }
      }, 'qq-supervisor:agent')
      this.rt.attachments.set(agent, dispose)
      this.rt.log('info', `attached management tools to supervisor agent ${String(agent.id)}`)
    } catch (error) {
      this.rt.log('error', `could not attach tools to supervisor agent: ${String(error?.message ?? error)}`)
    }
  }

  // -------------------------------------------------------------------------
  // Self-compaction
  // -------------------------------------------------------------------------

  /**
   * Queue one manual compaction of the supervisor's own session. It runs via
   * the same agent-scoped `/compact` command that the DSH client uses, but
   * only after the current turn becomes idle. The tool call itself cannot
   * compact synchronously because manual compaction requires an idle agent.
   *
   * @param {string | undefined} sessionId
   */
  requestSelfCompaction(sessionId) {
    if (this.rt.stopping) throw new Error('the QQ supervisor is stopping; compaction cannot be scheduled')
    if (sessionId !== undefined && sessionId !== null && String(sessionId) !== String(this.rt.sessionId)) {
      throw new Error('compact is available only for the supervisor\'s own session; omit session_id or pass the current session id')
    }
    const target = String(this.rt.sessionId ?? '')
    if (target.length === 0) throw new Error('the supervisor session is not initialized')
    if (this.rt.selfCompactionTask !== undefined) {
      return { status: 'running', sessionId: target, message: 'a self-compaction is already running' }
    }
    if (this.rt.selfCompactionPending) {
      return { status: 'already_scheduled', sessionId: target, when: 'after_current_turn', message: 'a self-compaction is already scheduled for the end of the current turn' }
    }
    const agents = lookupService(this.rt.ctx, 'agents')
    const agent = agents?.get?.(this.rt.sessionId)
    if (agent === undefined || agent === null) throw new Error('the live supervisor agent is unavailable; cannot schedule compaction')
    const access = this.#selfCompactionAccess(agent)
    if (!access.hasCommand && typeof access.compaction?.compactNow !== 'function') {
      const error = new Error('this supervisor session has no `/compact` command or manual compaction service available')
      error.code = 'COMPACTION_UNAVAILABLE'
      throw error
    }
    this.rt.selfCompactionPending = true
    if (agent.status === 'idle') this.maybeStartSelfCompaction(agent)
    return {
      status: 'scheduled',
      sessionId: target,
      when: 'after_current_turn',
      message: 'native /compact will run after this turn becomes idle; do not wait inside the current turn',
    }
  }

  /** @param {any} agent */
  #selfCompactionAccess(agent) {
    const commands = lookupService(this.rt.ctx, 'commands')
    let commandAvailable = false
    try {
      commandAvailable = typeof commands?.execute === 'function'
        && (typeof commands.find !== 'function' || commands.find(agent, 'compact') !== undefined)
    } catch { /* the direct compaction service below is still usable */ }
    // DSH 0.4 isolates the preset's compaction service: a plain `ctx.compaction`
    // property read throws `cannot get property "compaction" without inject`.
    // Only the non-throwing optional lookup `ctx.get('compaction')` is safe
    // here; the normal path is the agent's own `/compact` command above, and
    // the direct service is just a fallback when that command is unavailable.
    const optionalCompaction = (ctx) => {
      if (ctx === null || ctx === undefined || typeof ctx.get !== 'function') return undefined
      try { return ctx.get('compaction') } catch { return undefined }
    }
    const compaction = optionalCompaction(agent?.ctx) ?? optionalCompaction(this.rt.ctx)
    return {
      commands,
      hasCommand: commandAvailable,
      compaction,
    }
  }

  /** @param {any} agent */
  maybeStartSelfCompaction(agent) {
    if (this.rt.stopping || !this.rt.selfCompactionPending || this.rt.selfCompactionTask !== undefined) return
    if (String(agent?.id ?? '') !== String(this.rt.sessionId ?? '')) return
    if (typeof this.rt.backlog === 'function' && this.rt.backlog().inbox > 0) return
    const task = this.#runSelfCompaction(agent)
    this.rt.selfCompactionTask = task
    void task.finally(() => {
      if (this.rt.selfCompactionTask === task) this.rt.selfCompactionTask = undefined
    })
  }

  /** @param {any} agent */
  async #runSelfCompaction(agent) {
    const signal = this.rt.abort?.signal ?? new AbortController().signal
    try {
      const access = this.#selfCompactionAccess(agent)
      let execution
      if (access.hasCommand && typeof access.commands?.execute === 'function') {
        execution = await access.commands.execute(agent, '/compact', [], signal)
      }
      if (execution !== undefined) {
        this.#settleSelfCompactionCommand(execution)
        return
      }
      if (typeof access.compaction?.compactNow !== 'function') {
        throw new Error('manual compaction service is unavailable for this supervisor session')
      }
      const result = await access.compaction.compactNow(agent, signal)
      if (this.rt.stopping) {
        this.rt.selfCompactionPending = false
        this.#recordSelfCompaction('cancelled', {})
        return
      }
      this.rt.selfCompactionPending = false
      if (result === null || result === undefined) {
        this.#recordSelfCompaction('noop', { text: 'No compactable history yet.' })
        return
      }
      this.#recordSelfCompaction('compacted', {
        ...(Array.isArray(result.shadowedSeqs) ? { historyItems: result.shadowedSeqs.length } : {}),
        ...(Number.isFinite(result.shadowedTokenCount) ? { shadowedTokens: result.shadowedTokenCount } : {}),
        ...(result.summarySeq === undefined ? {} : { summarySeq: result.summarySeq }),
        ...(result.compactionId === undefined ? {} : { compactionId: String(result.compactionId) }),
      })
    } catch (error) {
      const message = String(error?.message ?? error)
      const code = typeof error?.code === 'string' ? error.code : ''
      const busy = code === 'busy' || /already has active work|active compaction/i.test(message)
      if (busy && !this.rt.stopping) {
        this.#recordSelfCompaction('busy', { text: message })
        this.rt.log('info', 'self compaction deferred because the supervisor is busy or another compaction is active')
        return
      }
      this.rt.selfCompactionPending = false
      const status = this.rt.stopping || code === 'cancelled' ? 'cancelled' : 'failed'
      this.#recordSelfCompaction(status, {
        ...(message.length > 0 ? { text: clipUtf8(message, 800) } : {}),
        ...(code.length > 0 ? { errorCode: code } : {}),
      })
      if (status === 'failed') this.rt.log('warn', `self compaction failed: ${clipUtf8(message, 800)}`)
    }
  }

  /** @param {any} execution */
  #settleSelfCompactionCommand(execution) {
    const commandId = execution?.commandId === undefined ? undefined : String(execution.commandId)
    const result = execution?.result
    const text = typeof result?.text === 'string' ? result.text : ''
    if (this.rt.stopping) {
      this.rt.selfCompactionPending = false
      this.#recordSelfCompaction('cancelled', { text, ...(commandId === undefined ? {} : { commandId }) })
      return
    }
    if (result?.kind === 'success') {
      this.rt.selfCompactionPending = false
      const status = /^Compacted\b/.test(text)
        ? 'compacted'
        : /^No compactable history yet\.?$/.test(text)
          ? 'noop'
          : 'completed'
      this.#recordSelfCompaction(status, {
        ...(text.length > 0 ? { text } : {}),
        ...(commandId === undefined ? {} : { commandId }),
        ...(result.sourceEventSeq === undefined ? {} : { sourceEventSeq: result.sourceEventSeq }),
      })
      this.rt.log('info', `self compaction ${status}: ${clipUtf8(text || 'completed', 240)}`)
      return
    }
    if (/^Compaction is unavailable because/.test(text)) {
      this.#recordSelfCompaction('busy', {
        ...(text.length > 0 ? { text } : {}),
        ...(commandId === undefined ? {} : { commandId }),
      })
      this.rt.log('info', 'self compaction deferred because the supervisor is busy or another compaction is active')
      return
    }
    this.rt.selfCompactionPending = false
    const status = /^Compaction cancelled\.?$/.test(text) ? 'cancelled' : 'failed'
    this.#recordSelfCompaction(status, {
      ...(text.length > 0 ? { text } : {}),
      ...(commandId === undefined ? {} : { commandId }),
    })
    if (status === 'failed') this.rt.log('warn', `self compaction failed: ${clipUtf8(text || 'unknown error', 800)}`)
  }

  #recordSelfCompaction(status, details) {
    const at = Date.now()
    this.rt.lastSelfCompaction = {
      at,
      timeIso: formatLocalIso(at),
      status,
      ...details,
    }
  }

  // -------------------------------------------------------------------------
  // Ordinary-session completion notices
  // -------------------------------------------------------------------------

  installSessionCompletionNotifications() {
    if (this.rt.config.sessionCompletionNotify !== true) return
    this.rt.sessionCompletionNotifier = new SessionCompletionNotifier({
      quietMs: this.rt.config.sessionCompletionQuietMs,
      getAgent: id => lookupService(this.rt.ctx, 'agents')?.get?.(id),
      collect: agent => this.collectSessionCompletion(agent),
      notify: async completions => {
        const notice = buildSessionCompletionNotice(completions)
        if (notice.length > 0) await this.rt.notifySupervisor(notice, 'immediate')
        },
        log: message => this.rt.log('warn', message),
      })
    }

  /** @param {any} session */
  #sessionCompletionTitle(session) {
    try {
      const service = lookupService(this.rt.ctx, 'sessionProjections')
      const value = service?.getProjections?.(session, ['title'])?.values?.title
      if (typeof value === 'string' && value.trim().length > 0) return value.trim()
      if (value !== null && typeof value === 'object' && typeof value.title === 'string' && value.title.trim().length > 0) {
        return value.title.trim()
      }
    } catch { /* the event log fallback still supplies the last title/turn facts */ }
    return undefined
  }

  /**
   * Read just enough of the live Session log for a completion notice. The
   * common case reads a short tail; only a missing turn/end or visible
   * assistant text falls back to the full log (for older title/reply data).
   * @param {any} agent
   */
  async collectSessionCompletion(agent) {
    const session = agent?.session
    if (session === undefined || session === null || typeof session.readEvents !== 'function') return undefined
    const sessionId = String(agent.id ?? session.id ?? '')
    if (sessionId.length === 0) return undefined
    const title = this.#sessionCompletionTitle(session)
    const endSeq = Number(session.seq)
    const fromSeq = Number.isSafeInteger(endSeq) && endSeq > 400 ? endSeq - 400 : 0
    let events = fromSeq > 0 ? await session.readEvents(fromSeq, endSeq) : await session.readEvents()
    const options = {
      sessionId,
      title,
      summaryMaxChars: this.rt.config.sessionCompletionSummaryChars,
    }
    let completion = completionFromEvents(events, options)
    if ((completion === undefined || completion.summary.length === 0) && fromSeq > 0) {
      events = await session.readEvents()
      completion = completionFromEvents(events, options)
    }
    return completion
  }
}
