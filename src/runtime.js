/**
 * The QQ supervisor runtime: owns the OneBot link, the single persistent
 * supervisor session, inbound buffering/delivery, outbound QQ sends and the
 * admin tool attachments. DSH services are used through ctx; no import from
 * @deepseek-ai/dsh-* runtime packages is needed.
 */

import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { OneBotClient } from './onebot/client.js'
import { normalizeMessageEvent, normalizePokeEvent } from './onebot/records.js'
import { buildDigestEnvelope, buildMessageEnvelope, parseDigestMessages, selectDigestPrefix } from './lib/envelope.js'
import { buildGroupMentionBody, takeGroupMentionContext } from './group-mention-context.js'
import { JevDecisionClient, jevHit } from './jev-decision.js'
import { publicAttachment } from './lib/attachment.js'
import { parseChatKey } from './lib/keys.js'
import { opaqueQqId, positiveNumericId } from './lib/qq-ids.js'
import { Config, passesAccess, resolveConfig } from './config.js'
import { readMediaSource, resolveMediaRoot, saveMediaBytes, sniffImageType } from './media.js'
import {
  filterContacts,
  normalizeFriends,
  normalizeGroupMembers,
  normalizeGroups,
  paginateContacts,
} from './contacts.js'
import { avatarSenderIds, avatarUrl, normalizeAvatarSize, resolveAvatarTarget } from './avatars.js'
import {
  qqSupervisorDomainSpec,
  DEFAULT_META,
  META_KEY,
  BUFFER_KEY,
  INBOX_KEY,
} from './state.js'
import { memoryPath } from './memory.js'
import {
  DEFAULT_PERSONA,
  replacePersona,
  personaForPrompt,
  personaPath,
} from './persona.js'
import { PERSONA_PROMPT_FIELDS, findPersonaPreset, listPersonaPresets, presetText } from './personas.js'
import { buildTools } from './tools/index.js'
import { ApprovalRelay } from './approval-relay.js'
import { clipUtf8, formatLocalIso } from './lib/text.js'
import { QQHistoryStore, authorizeHistoryChat, normalizeHistorySearch, resolveHistoryScope } from './history.js'
import { cuaDisabledDenial } from './computer-use.js'
import {
  describeGroupInviteAutoResult,
  describeGroupInviteCard,
  isOwnerDirectQqRequest,
  parseGroupInviteCard,
} from './group-invite.js'
import { GroupAdminService } from './services/group-admin-service.js'
import { AttachmentsService } from './services/attachments-service.js'
import { EmbeddingService } from './services/embedding-service.js'
import { StickerService } from './services/sticker-service.js'
import { MemeService } from './services/meme-service.js'
import { ReactionsService } from './services/reactions-service.js'
import { AutoRecallService } from './services/auto-recall-service.js'
import { MemoryService } from './services/memory-service.js'
import { SupervisorSessionService } from './services/supervisor-session-service.js'
import { WorkspaceService } from './services/workspace-service.js'
import { QqSendService } from './services/qq-send-service.js'
import { LocalDocsIndex } from './local-docs.js'
import { installSupervisorSelfReloadGuard } from './safe-reload.js'
import { reasoningTextFromMessage } from './send-semantic-query.js'
import { SendRecallService } from './send-recall.js'
import { recallChunkKey } from './memory-auto-recall.js'
import { SendRecallStream } from './send-recall-stream.js'
import { installQqCompactionGuard } from './compaction-persona.js'
import {
  expandForwardMessages,
  extractForwardMessages,
  forwardIdOfSegment,
  forwardSegmentsFromMessage,
} from './forward.js'
import { fetchDeepSeekImageSearch, resolveImageSearchMode } from './image-search.js'
import { OWNER_QQ } from './owner.js'
import {
  isOrdinarySessionAgent,
} from './session-notifications.js'
import { lookupService } from './dsh/services.js'
import { DSH_EVENTS, subscribe } from './dsh/events.js'

const SEEN_LIMIT = 2000
const HISTORY_BACKFILL_LIMIT = 50
const HISTORY_BACKFILL_PAGES = 2
const HISTORY_BACKFILL_MAX_CHATS = 30
const HISTORY_BACKFILL_INTERVAL_MS = 6 * 60 * 60 * 1000
export const MISSING_SEND_REMINDER_TEXT = '系统提醒：上一轮没有成功调用发送 QQ 的工具（qq_chat send / send_file / send_poke），对方没有收到你的回复。如果本该在 QQ 回复，请现在补发；不需要的话忽略本条。'
export { QQ_PERSONA_PREFIX_ORDER, QQ_OPERATING_PROMPT_ORDER } from './prompt.js'

function compact(value) {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined))
}

/**
 * Window bounds carried by a <qq-digest window_start="…" window_end="…"> tag,
 * forwarded to the jev decision state. Empty strings when absent.
 * @param {string} text
 */
function extractDigestWindow(text) {
  const raw = String(text ?? '')
  const tag = /<qq-digest\b([^>]*)>/.exec(raw)
  const attrs = tag === null ? '' : tag[1]
  const read = name => {
    const match = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attrs)
    return match === null ? '' : match[1]
  }
  return { window_start: read('window_start'), window_end: read('window_end') }
}

/**
 * Belt-and-braces scrub for jev log lines: JevError messages are already
 * scrubbed by the client, but the runtime must never echo the API key either
 * way. Unscoped (no dependency on the error object) so it is safe on strings.
 * @param {string} message
 * @param {string} apiKey
 */
function scrubJevSecret(message, apiKey) {
  let text = String(message ?? '')
  if (typeof apiKey === 'string' && apiKey.length > 0) {
    const bearer = `Bearer ${apiKey}`
    if (bearer !== apiKey) text = text.split(bearer).join('Bearer [REDACTED]')
    text = text.split(apiKey).join('[REDACTED]')
  }
  return text.length > 700 ? `${text.slice(0, 700)}…` : text
}

export class QQSupervisorRuntime {
  /**
   * @param {any} ctx
   * @param {Record<string, any>} rawConfig
   */
  constructor(ctx, rawConfig) {
    this.ctx = ctx
    this.config = resolveConfig(rawConfig)
    this.logger = ctx?.logger
    this.started = false
    this.stopping = false
    this.sessionId = undefined
    this.domain = undefined
    this.tools = []
    this.attachments = new Map()
    this.groupNameRequests = new Map()
    this.lastPokeAt = new Map()
    this.recentOutboundFiles = []
    this.memoryText = ''
    this.workspaceRoot = this.config.cwd
    this.memoryPath = memoryPath(this.workspaceRoot, this.config.memoryFile)
    this.personaPath = personaPath(this.workspaceRoot, this.config.personaFile)
    this.mediaRoot = resolveMediaRoot(this.workspaceRoot, this.config.mediaDir)
    // The embedding ecosystem (shared worker/VL store/prewarm, sticker cache
    // and semantic index, meme gallery) lives in its own services; all shared
    // state stays on this runtime and is read through service.rt. Created
    // before lastStickerRoot because stickerRoot() delegates to the service.
    this.embeddingService = new EmbeddingService(this)
    this.stickerService = new StickerService(this)
    this.memeService = new MemeService(this)
    this.lastStickerRoot = this.stickerRoot()
    this.stickerMigration = Promise.resolve()
    this.stickerSemantic = undefined
    this.stickerSemanticKey = undefined
    this.stickerEmbeddingWorker = undefined
    this.stickerEmbeddingWorkerKey = undefined
    this.apiMultimodalEmbedder = undefined
    this.apiMultimodalEmbedderKey = undefined
    this.sendRecallVlStore = undefined
    this.sendRecallVlStoreKey = undefined
    this.memeGallery = undefined
    this.memeGalleryKey = undefined
    this.memeGalleryIngestChain = Promise.resolve()
    this.stickerSemanticPrewarm = undefined
    this.workspaceSwitch = undefined
    this.currentInboundText = undefined
    this.fetchImpl = undefined
    this.lastMirrorText = undefined
    this.ingestChain = Promise.resolve()
    this.historyStore = undefined
    this.historyBackfillTask = undefined
    this.lastHistoryBackfillAt = undefined
    this.pumping = false
    this.pumpAgain = false
    this.pumpPromise = undefined
    this.retryTimer = undefined
    this.digestTimer = undefined
    this.digestDueAt = undefined
    this.digestRunning = false
    this.abort = undefined
    this.relay = new ApprovalRelay({
      ctx,
      runtime: this,
      log: (level, ...args) => this.log(level, ...args),
    })
    /** @type {OneBotClient | undefined} */
    this.client = undefined
    this.offAgentCreated = undefined
    this.offAgentDisposed = undefined
    this.offAgentStatus = undefined
    this.offVolatileUpdate = undefined
    this.offWorkspaceRoute = undefined
    this.offToolGuard = undefined
    this.sessionCompletionNotifier = undefined
    this.selfCompactionPending = false
    this.selfCompactionTask = undefined
    this.lastSelfCompaction = undefined
    this.localDocsStore = undefined
    this.localDocsStoreKey = undefined
    this.memorySearchStore = undefined
    this.memorySearchStoreKey = undefined
    this.historySemanticIndex = undefined
    this.historySemanticIndexKey = undefined
    this.offHistoryArchiveChange = undefined
    this.lastAutoMemoryRecall = undefined
    this.lastAutoHistoryRecall = undefined
    this.lastAutoMemeRecall = undefined
    // Outcome of the most recent jev digest-gate decision (undefined until the
    // gate has run at least once): { outcome: 'wake'|'filtered'|'error'|'timeout', score?, at }.
    this.lastJevDecision = undefined
    // Fingerprint of the last jev configuration that was enabled but incomplete;
    // the warn is emitted once per distinct fingerprint, never every digest tick.
    this.lastJevIncompleteWarn = undefined
    this.offSelfReloadGuard = undefined
    this.reloadPaused = false
    this.lastSelfReloadGuard = undefined
    this.trackedPrompts = new Map()
    this.qqTurnStates = new Map()
    this.currentQqTurn = undefined
    this.currentSupervisorStep = undefined
    this.currentStepReasoning = undefined
    this.styleTextStreak = new Map()
    this.offAgentInboxClaimed = undefined
    this.offAgentInboxDiscarded = undefined
    this.offSessionEvent = undefined
    this.sendRecall = undefined
    this.sendRecallStream = undefined
    // Cross-mechanism recall dedupe: keys of the memory chunks injected into
    // the current turn's context by the automatic wake recall. Cleared at the
    // start of every wake and after stop()/turn tracking resets, and read by
    // the pre-send thought recall through the getter/registrar passed below.
    this.recalledMemoryKeys = new Set()
    this.offCompactionGuard = undefined
    // Live-config side-effect bookkeeping (see syncVolatileConfig): the last
    // applied snapshot keeps unrelated volatile updates from re-arming
    // timers/reinstalling notifiers, and the generation counter invalidates
    // in-flight history-index setup chains across stop()/restarts.
    this.lastVolatileSync = undefined
    this.volatileSyncGeneration = 0
    this.historySemanticSetupTask = undefined
    this.volatileMirrorTask = undefined
    // Group administration/invites/recall live in their own service; all
    // shared state stays on this runtime and is read through service.rt.
    this.groupAdminService = new GroupAdminService(this)
    // Media attachments/downloads and remote history fetches live in their
    // own service; all shared state stays on this runtime (service.rt).
    this.attachmentsService = new AttachmentsService(this)
    // Emoji reactions (send/notice/sync/pending-delivered bookkeeping) live in
    // their own service; the refresh map and backfill set are exclusive to it.
    this.reactionsService = new ReactionsService(this)
    // Automatic per-wake recall (memory/history/meme) lives in its own service;
    // all shared state stays on this runtime and is read through service.rt.
    this.autoRecallService = new AutoRecallService(this)
    // MEMORY.md cache, qq_memory writes, the semantic store and the history
    // index lifecycle live in their own service; shared state stays here too.
    this.memoryService = new MemoryService(this)
    // Supervisor session lifecycle (ensure/create/adopt/fork/archive, agent
    // attachment), self-compaction and completion notices live in their own
    // service; all shared state stays on this runtime (service.rt).
    this.supervisorSessionService = new SupervisorSessionService(this)
    // Workspace subsystem (settings editor/route, root restore/prepare/apply,
    // membership/create/status, qq_cd migration and settings relocation) lives
    // in its own service; all shared state stays on this runtime (service.rt).
    this.workspaceService = new WorkspaceService(this)
    // Outbound QQ sends (sendQQ/sendFile/sendPoke, receipts/idempotent replay,
    // style gate, sticker combo counting and outbound-file echo bookkeeping)
    // live in their own service; shared state stays on this runtime
    // (service.rt), the sticker-combo promise chain is exclusive to it.
    this.qqSendService = new QqSendService(this)
  }

  log(level, ...args) {
    const logger = this.logger
    const fn = logger?.[level] ?? logger?.info
    if (typeof fn === 'function') {
      try { fn.call(logger, '[qq-supervisor]', ...args) } catch { /* logging must never break work */ }
    }
  }

  /**
   * Outcome of the most recent jev digest-gate decision (public getter over
   * lastJevDecision, which tests and dsh_status may also read directly).
   * @returns {{ outcome: 'wake'|'filtered'|'error'|'timeout', score?: number, at: number } | undefined}
   */
  getLastJevDecision() {
    return this.lastJevDecision
  }

  /**
   * Why a self-reload/deploy must wait. Q-dsh's agent-scoped sections carry
   * retirement notices that DSH injects as soon as runtime.stop() detaches
   * them, so replacing the plugin mid-turn would replace the QQ persona and
   * remove qq_chat from the next model step. The guard installed below delays
   * plugin-manager operations on this plugin until all of these are clear.
   */
  #selfReloadBusyReason() {
    if (this.sessionId !== undefined) {
      if (Number.isSafeInteger(this.currentQqTurn)) return 'supervisor-turn-active'
      let agent
      try { agent = lookupService(this.ctx, 'agents')?.get?.(this.sessionId) } catch { /* treat as unknown below */ }
      if (agent?.status === 'running') return 'supervisor-agent-running'
      try {
        // 0.4's public Inbox contract exposes the two pending queues;
        // hasPending is an implementation detail, not part of the contract.
        const inbox = agent?.inbox
        const pending = (inbox?.nextTurn?.length ?? 0) + (inbox?.nextStep?.length ?? 0) > 0
        if (pending) return 'supervisor-queue-pending'
      } catch { /* an unavailable inbox check must not prove idleness */ }
      if (this.trackedPrompts.size > 0) return 'prompts-awaiting-claim'
    }
    if (this.pumping === true) return 'inbox-pump-active'
    try {
      const inbox = this.domain?.table('inbox')?.get(INBOX_KEY)?.items ?? []
      if (inbox.length > 0) return 'supervisor-inbox-pending'
    } catch { /* ignore unavailable storage while guarding */ }
    if (this.workspaceSwitch !== undefined) return 'workspace-switch-in-progress'
    return undefined
  }

  /**
   * Wrap pluginManager operations that could unload/replace this plugin.
   * A self-reload waits (bounded) for the supervisor to be idle and pauses new
   * QQ prompt dispatch while the manager applies the change. An operation
   * issued by the active supervisor turn itself is refused rather than queued,
   * to avoid deadlocking that turn. The method is public so tests (and host
   * diagnostics) can install it without starting OneBot.
   * @returns {boolean}
   */
  installSelfReloadGuard() {
    if (this.offSelfReloadGuard !== undefined) return true
    const manager = lookupService(this.ctx, 'pluginManager')
    if (manager === null || manager === undefined || typeof manager.setPluginEnabled !== 'function') return false
    try {
      this.offSelfReloadGuard = installSupervisorSelfReloadGuard(manager, {
        isBusy: () => this.#selfReloadBusyReason(),
        isSelfCaller: () => {
          try {
            const initiator = lookupService(this.ctx, 'agents')?.currentInitiator?.()
            return initiator !== undefined && this.sessionId !== undefined && String(initiator.id) === String(this.sessionId)
          } catch {
            return false
          }
        },
        onQueued: reason => {
          this.lastSelfReloadGuard = { at: Date.now(), outcome: 'queued', reason }
          this.log('warn', `self reload/deploy deferred until supervisor idle (${reason})`)
        },
        onApplyStart: () => { this.reloadPaused = true },
        onApplyEnd: () => {
          if (this.stopping) return
          this.reloadPaused = false
          this.schedulePump()
        },
        onRefused: error => {
          this.lastSelfReloadGuard = { at: Date.now(), outcome: 'refused', code: error.code, reason: error.message }
          this.log('warn', `self reload/deploy refused: ${error.message}`)
        },
      })
      this.log('info', 'self reload/deploy guard installed')
      return true
    } catch (error) {
      this.offSelfReloadGuard = undefined
      this.log('warn', `could not install self reload/deploy guard: ${String(error?.message ?? error)}`)
      return false
    }
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  async start() {
    if (this.started) return
    this.started = true
    this.stopping = false
    this.abort = new AbortController()
    this.domain = await this.ctx.storageDomain.open(qqSupervisorDomainSpec)
    await this.#ensureTables()
    this.historyStore = new QQHistoryStore(this.config.historyFile).open()
    this.importLedgerIntoHistory()
    const startMeta = this.domain.table('meta').get(META_KEY) ?? { ...DEFAULT_META }
    await this.restoreWorkspaceRoot(startMeta)
    await this.prepareWorkspace()

    const meta = this.domain.table('meta').get(META_KEY) ?? startMeta
    this.sessionId = meta.supervisorSessionId
    this.tools = buildTools(this)
    this.installComputerUseGuard()
    // Seed the provider fingerprint before the index is built: the first
    // syncVolatileConfig call below then sees "no change" instead of treating
    // the provider as just switched and restarting the index a second time.
    this.lastVolatileSync = { ...(this.lastVolatileSync ?? {}), embeddingProvider: this.#embeddingProviderFingerprint() }
    await this.setupHistorySemanticIndex()

    // Thought-side memory recall is split out of this runtime: the service
    // owns indexing/formatting/one-per-turn state, and the stream middleware
    // owns the llm/stream + deferred-step injection mechanics.
    this.sendRecall = new SendRecallService({
      getMemorySearchStore: () => this.getSendRecallVlStore(),
      enabled: this.config.stickerEmbeddingEnabled !== false,
      timeoutMs: this.config.sendRecallTimeoutMs,
      memoryReasoningMinSimilarity: this.config.sendRecallMemoryReasoningMinSimilarity,
      memoryTextMinSimilarity: this.config.sendRecallMemoryTextMinSimilarity,
      slangReasoningMinSimilarity: this.config.sendRecallSlangReasoningMinSimilarity,
      slangTextMinSimilarity: this.config.sendRecallSlangTextMinSimilarity,
      // The pre-send recall shares the turn's already-injected memory keys
      // with the automatic wake recall (runtime owns the Set; services never
      // import each other).
      getRecalledKeys: () => this.getRecalledMemoryKeys(),
      onRecalledKeys: hits => this.markRecalledMemoryHits(hits),
      log: (level, message) => this.log(level, message),
    })
    this.sendRecallStream = new SendRecallStream({
      ctx: this.ctx,
      getSessionId: () => this.sessionId,
      getCurrentTurn: () => this.currentQqTurn,
      getAgent: sessionId => lookupService(this.ctx, 'agents')?.get?.(sessionId),
      recall: this.sendRecall,
      log: (level, message) => this.log(level, message),
    })
    this.sendRecallStream.install()
    this.offCompactionGuard = installQqCompactionGuard(this.ctx, {
      getSessionId: () => this.sessionId,
      getPersonaText: () => this.personaPromptText(),
      log: (level, message) => this.log(level, message),
    })

    this.offAgentCreated = subscribe(this.ctx, DSH_EVENTS.agentCreated, payload => this.onAgentCreated(payload))
    this.offAgentDisposed = subscribe(this.ctx, DSH_EVENTS.agentDisposed, payload => this.onAgentDisposed(payload))
    this.installSessionCompletionNotifications()
    this.offAgentStatus = subscribe(this.ctx, DSH_EVENTS.agentStatus, ({ agent, status }) => {
      this.observeAgentStatus(agent, status)
    }, { global: true })
    this.offAgentInboxClaimed = subscribe(this.ctx, DSH_EVENTS.agentInboxClaimed, payload => {
      this.observeAgentInboxClaimed(payload)
    }, { global: true })
    this.offAgentInboxDiscarded = subscribe(this.ctx, DSH_EVENTS.agentInboxDiscarded, payload => {
      this.observeAgentInboxDiscarded(payload)
    }, { global: true })
    this.offSessionEvent = subscribe(this.ctx, DSH_EVENTS.sessionEvent, (session, event) => {
      const reminder = this.observeSessionEvent(session, event)
      if (reminder !== undefined) {
        void reminder.catch(error => this.log('warn', `missing-send reminder scheduling failed: ${String(error?.message ?? error)}`))
      }
    }, { global: true })
    this.offVolatileUpdate = subscribe(this.ctx, DSH_EVENTS.loaderVolatileUpdate, () => {
      this.syncVolatileConfig()
    })

    this.relay.install()
    this.installWorkspaceRoute()

    if (this.config.transport === 'client' && !this.config.wsUrl) {
      this.log('error', 'transport is "client" but wsUrl is empty; OneBot link will not start')
      this.clientInitError = 'transport is "client" but wsUrl is empty'
    } else {
      this.client = new OneBotClient({
        mode: this.config.transport === 'client' ? 'client' : 'server',
        url: this.config.wsUrl || undefined,
        listenHost: this.config.listenHost,
        listenPort: this.config.listenPort,
        listenPath: this.config.listenPath,
        token: this.config.token,
        expectedSelfId: this.config.expectedSelfId || undefined,
        actionTimeoutMs: this.config.actionTimeoutMs,
        heartbeatIntervalMs: this.config.heartbeatIntervalMs,
        heartbeatTimeoutMs: this.config.heartbeatTimeoutMs,
        reconnectMinMs: this.config.reconnectMinMs,
        reconnectMaxMs: this.config.reconnectMaxMs,
        logger: {
          info: (...args) => this.log('info', ...args),
          warn: (...args) => this.log('warn', ...args),
          error: (...args) => this.log('error', ...args),
        },
      })
      this.client.on('event', event => this.#onOneBotEvent(event))
      this.client.on('state', state => {
        if (state.status === 'failed') this.log('error', `OneBot link failed: ${state.lastError ?? 'unknown error'}`)
        if (state.ready === true) this.#scheduleHistoryBackfill()
      })
      if (this.config.transport !== 'client' && this.config.token === undefined) {
        this.log('warn', 'OneBot reverse WS has no token configured; any local process that can reach the loopback port could connect')
      }
      this.client.start()
    }

    try {
      await this.ensureSupervisor()
    } catch (error) {
      this.log('error', `could not initialize supervisor session: ${String(error?.message ?? error)}`)
      this.sessionInitError = String(error?.message ?? error)
    }

    this.installSelfReloadGuard()

    this.#armDigestTimer(this.config.digestIntervalMs)
    // Seed the volatile side-effect snapshot from the values start() actually
    // applied (digest timer, client timeout, paths, indexes, send recall,
    // notifier), so the first settings save only fires effects for fields
    // that really changed.
    this.syncVolatileConfig()

    const buffered = this.domain.table('buffer').get(BUFFER_KEY)?.items ?? []
    if (buffered.length > 0) setTimeout(() => { void this.#runDigestTick() }, 200).unref?.()
    this.schedulePump()
    // Start the multimodal sticker model in the background. start() must not
    // wait for CUDA/Python/model loading; a failure is logged and the normal
    // lazy search path remains able to retry later.
    this.startStickerSemanticPrewarm()
  }

  async stop() {
    if (this.stopping) return
    this.volatileSyncGeneration += 1
    // Drain any in-flight volatile persona-mirror write before teardown so a
    // late atomic rename cannot recreate files in a workspace being removed.
    try { await this.volatileMirrorTask } catch { /* syncPersonaMirror logs its own failure */ }
    this.volatileMirrorTask = undefined
    try { this.offSelfReloadGuard?.() } catch { /* restore the plugin-manager methods */ }
    this.offSelfReloadGuard = undefined
    this.stopping = true
    try { this.relay.dispose() } catch (error) { this.log('warn', `relay dispose: ${String(error?.message ?? error)}`) }
    try { this.sessionCompletionNotifier?.dispose() } catch (error) { this.log('warn', `session completion notifier dispose: ${String(error?.message ?? error)}`) }
    this.sessionCompletionNotifier = undefined
    try { this.sendRecallStream?.dispose() } catch (error) { this.log('warn', `send recall stream dispose: ${String(error?.message ?? error)}`) }
    this.sendRecallStream = undefined
    this.sendRecall = undefined
    this.selfCompactionPending = false
    try { this.abort?.abort(new Error('QQ supervisor stopping')) } catch { /* ignore */ }
    try { await this.client?.stop() } catch (error) { this.log('warn', `OneBot stop: ${String(error?.message ?? error)}`) }
    try { await this.historyBackfillTask } catch { /* the task reports its own bounded failures */ }
    this.historyBackfillTask = undefined
    if (this.digestTimer !== undefined) clearTimeout(this.digestTimer)
    this.digestTimer = undefined
    this.digestDueAt = undefined
    if (this.retryTimer !== undefined) clearTimeout(this.retryTimer)
    this.retryTimer = undefined
    try { this.offAgentCreated?.() } catch { /* ignore */ }
    try { this.offAgentDisposed?.() } catch { /* ignore */ }
    try { this.offAgentStatus?.() } catch { /* ignore */ }
    try { this.offAgentInboxClaimed?.() } catch { /* ignore */ }
    try { this.offAgentInboxDiscarded?.() } catch { /* ignore */ }
    try { this.offSessionEvent?.() } catch { /* ignore */ }
    try { this.offVolatileUpdate?.() } catch { /* ignore */ }
    try { this.offWorkspaceRoute?.() } catch { /* ignore */ }
    try { this.offToolGuard?.() } catch { /* ignore */ }
    try { this.offCompactionGuard?.() } catch { /* ignore */ }
    this.offAgentCreated = undefined
    this.offAgentDisposed = undefined
    this.offAgentStatus = undefined
    this.offAgentInboxClaimed = undefined
    this.offAgentInboxDiscarded = undefined
    this.offSessionEvent = undefined
    this.trackedPrompts.clear()
    this.qqTurnStates.clear()
    this.currentQqTurn = undefined
    this.currentSupervisorStep = undefined
    this.currentStepReasoning = undefined
    this.clearRecalledMemoryKeys()
    this.offVolatileUpdate = undefined
    this.offWorkspaceRoute = undefined
    this.offToolGuard = undefined
    this.offCompactionGuard = undefined
    for (const [agent, dispose] of [...this.attachments]) {
      try { dispose() } catch { /* ignore */ }
      this.attachments.delete(agent)
    }
    try { await this.ingestChain } catch { /* ignore */ }
    try { await this.pumpPromise } catch { /* ignore */ }
    try { await this.memeGalleryIngestChain } catch { /* each capture logs its own warning */ }
    try { await this.stickerMigration } catch { /* ignore */ }
    try { await this.stickerSemantic?.stop() } catch (error) { this.log('warn', `sticker semantic index stop: ${String(error?.message ?? error)}`) }
    const stickerPrewarm = this.stickerSemanticPrewarm
    this.stickerSemanticPrewarm = undefined
    if (stickerPrewarm !== undefined) {
      try { await stickerPrewarm } catch { /* startStickerSemanticPrewarm catches and logs */ }
    }
    this.stickerSemantic = undefined
    this.stickerSemanticKey = undefined
    try { await this.stickerEmbeddingWorker?.stop() } catch (error) { this.log('warn', `sticker embedding worker stop: ${String(error?.message ?? error)}`) }
    this.stickerEmbeddingWorker = undefined
    this.stickerEmbeddingWorkerKey = undefined
    this.sendRecallVlStore = undefined
    this.sendRecallVlStoreKey = undefined
    this.memeGallery = undefined
    this.memeGalleryKey = undefined
    this.memeGalleryIngestChain = Promise.resolve()
    this.lastPokeAt.clear()
    this.recentOutboundFiles.length = 0
    try { this.offHistoryArchiveChange?.() } catch { /* ignore */ }
    this.offHistoryArchiveChange = undefined
    try { await this.historySemanticIndex?.stop() } catch (error) { this.log('warn', `history semantic index stop: ${String(error?.message ?? error)}`) }
    this.historySemanticIndex = undefined
    this.historySemanticIndexKey = undefined
    try { this.historyStore?.close() } catch (error) { this.log('warn', `history archive close: ${String(error?.message ?? error)}`) }
    this.historyStore = undefined
    try { await this.domain?.close() } catch (error) { this.log('warn', `storage close: ${String(error?.message ?? error)}`) }
    this.domain = undefined
    this.started = false
    this.lastVolatileSync = undefined
    this.historySemanticSetupTask = undefined
  }

  /**
   * Apply live (volatile) Config changes that need more than a getter:
   * re-arm the digest timer, push the action timeout into the OneBot client,
   * re-resolve memory/persona paths, restart/stop the history semantic index,
   * gate send recall + sticker prewarm, reinstall the completion notifier and
   * sync send-recall thresholds. Called from the loader/volatile-update
   * subscription and safe to call directly (tests). Pure-getter fields need
   * no work here. Each side effect only fires when its own value changed
   * since the previous sync, so an unrelated settings save never churns
   * timers/notifiers/indexes. Never throws; background failures only log.
   */
  syncVolatileConfig() {
    if (this.stopping) return
    const config = this.config
    const previous = this.lastVolatileSync ?? {}
    const next = {
      digestIntervalMs: config.digestIntervalMs,
      actionTimeoutMs: config.actionTimeoutMs,
      memoryFile: config.memoryFile,
      personaFile: config.personaFile,
      historySemanticEnabled: config.historySemanticEnabled !== false,
      stickerEmbeddingEnabled: config.stickerEmbeddingEnabled !== false,
      sessionCompletionNotify: config.sessionCompletionNotify !== false,
      sessionCompletionQuietMs: config.sessionCompletionQuietMs,
      sendRecallTimeoutMs: config.sendRecallTimeoutMs,
      sendRecallMemoryReasoningMinSimilarity: config.sendRecallMemoryReasoningMinSimilarity,
      sendRecallMemoryTextMinSimilarity: config.sendRecallMemoryTextMinSimilarity,
      sendRecallSlangReasoningMinSimilarity: config.sendRecallSlangReasoningMinSimilarity,
      sendRecallSlangTextMinSimilarity: config.sendRecallSlangTextMinSimilarity,
      // Embedding provider selection (remote API vs local models). The full
      // apiEmbedding* options live on the live config getters; this snapshot
      // is only the "did the provider selection change?" fingerprint.
      embeddingProvider: this.#embeddingProviderFingerprint(),
    }
    this.lastVolatileSync = next
    // Existing persona-mirror / sticker-relocation behavior stays unconditional
    // (both are internally deduplicated), matching the previous subscription.
    // The mirror task is tracked so stop() can drain it before teardown.
    // Chain onto any in-flight mirror so volatileMirrorTask always represents
    // ALL pending mirror work; concurrent atomic renames otherwise race
    // teardown (ENOTEMPTY when a late rename lands during temp-dir removal).
    const mirror = (this.volatileMirrorTask ?? Promise.resolve())
      .catch(() => {})
      .then(() => this.syncPersonaMirror())
      .catch(error => this.log('warn', `persona mirror sync failed: ${String(error?.message ?? error)}`))
    this.volatileMirrorTask = mirror
    void mirror.finally(() => {
      if (this.volatileMirrorTask === mirror) this.volatileMirrorTask = undefined
    })
    this.scheduleStickerRelocation()
    if (previous.digestIntervalMs !== next.digestIntervalMs) {
      this.#armDigestTimer(next.digestIntervalMs)
    }
    if (this.client !== undefined && previous.actionTimeoutMs !== next.actionTimeoutMs) {
      this.client.actionTimeoutMs = next.actionTimeoutMs
    }
    if (previous.memoryFile !== next.memoryFile) {
      this.memoryPath = memoryPath(this.workspaceRoot, next.memoryFile)
      void this.refreshMemory().catch(error => this.log('warn', `memory refresh after live memoryFile change failed: ${String(error?.message ?? error)}`))
    }
    if (previous.personaFile !== next.personaFile) {
      this.personaPath = personaPath(this.workspaceRoot, next.personaFile)
      const forced = (this.volatileMirrorTask ?? Promise.resolve())
        .catch(() => {})
        .then(() => this.syncPersonaMirror(true))
        .catch(error => this.log('warn', `persona mirror after live personaFile change failed: ${String(error?.message ?? error)}`))
      this.volatileMirrorTask = forced
      void forced.finally(() => {
        if (this.volatileMirrorTask === forced) this.volatileMirrorTask = undefined
      })
    }
    if (previous.historySemanticEnabled !== next.historySemanticEnabled) {
      if (next.historySemanticEnabled) {
        this.#setupHistorySemanticIndexLive()
      } else {
        this.#teardownHistorySemanticIndexLive()
      }
    } else if (previous.embeddingProvider !== undefined && previous.embeddingProvider !== next.embeddingProvider) {
      // Same live enable/disable semantics, but the provider (local <-> API,
      // model, endpoint, dimensions) changed: drop the derived stores so the
      // next call rebuilds them with the new embedder, then restart the
      // history index if it is enabled and the runtime has been started.
      this.invalidateEmbeddingCaches()
      if (next.historySemanticEnabled && this.historySemanticIndex !== undefined) {
        this.#teardownAndSetupHistorySemanticIndexLive()
      }
    }
    if (this.sendRecall !== undefined) {
      this.sendRecall.enabled = next.stickerEmbeddingEnabled
      this.sendRecall.timeoutMs = next.sendRecallTimeoutMs
      this.sendRecall.memoryReasoningMinSimilarity = next.sendRecallMemoryReasoningMinSimilarity
      this.sendRecall.memoryTextMinSimilarity = next.sendRecallMemoryTextMinSimilarity
      this.sendRecall.slangReasoningMinSimilarity = next.sendRecallSlangReasoningMinSimilarity
      this.sendRecall.slangTextMinSimilarity = next.sendRecallSlangTextMinSimilarity
    }
    if (previous.stickerEmbeddingEnabled === false && next.stickerEmbeddingEnabled) {
      // false -> true: start the shared worker prewarm (idempotent; reuses an
      // in-flight task). true -> false intentionally keeps a running worker;
      // every entry point is gated by stickerEmbeddingEnabled already.
      this.startStickerSemanticPrewarm()
    }
    if (previous.sessionCompletionNotify !== next.sessionCompletionNotify) {
      try { this.sessionCompletionNotifier?.dispose() } catch (error) { this.log('warn', `session completion notifier dispose: ${String(error?.message ?? error)}`) }
      this.sessionCompletionNotifier = undefined
      this.installSessionCompletionNotifications()
    } else if (this.sessionCompletionNotifier !== undefined && previous.sessionCompletionQuietMs !== next.sessionCompletionQuietMs) {
      this.sessionCompletionNotifier.quietMs = next.sessionCompletionQuietMs
    }
  }

  /**
   * Serialized live restart of the history semantic index. Chains onto any
   * in-flight setup/teardown so rapid on/off toggles cannot interleave, and
   * re-checks the live flag/generation after each await so a stale chain
   * never resurrects an index that was switched off (or a stopped runtime).
   */
  #setupHistorySemanticIndexLive() {
    const generation = this.volatileSyncGeneration
    const task = (this.historySemanticSetupTask ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        if (this.stopping || this.volatileSyncGeneration !== generation || this.config.historySemanticEnabled === false) return
        await this.setupHistorySemanticIndex()
      })
      .catch(error => this.log('warn', `history semantic index live setup failed: ${String(error?.message ?? error)}`))
    this.historySemanticSetupTask = task
    void task.finally(() => {
      if (this.historySemanticSetupTask === task) this.historySemanticSetupTask = undefined
    })
    return task
  }

  /**
   * Live shutdown branch missing from setupHistorySemanticIndex(): unsubscribe
   * archive inserts, stop the running index and clear it so nothing leaks and
   * a later enable rebuilds cleanly. Also serialized with live setups.
   */
  #teardownHistorySemanticIndexLive() {
    const generation = this.volatileSyncGeneration
    const task = (this.historySemanticSetupTask ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        if (this.volatileSyncGeneration !== generation || this.config.historySemanticEnabled !== false) return
        try { this.offHistoryArchiveChange?.() } catch { /* ignore */ }
        this.offHistoryArchiveChange = undefined
        const index = this.historySemanticIndex
        this.historySemanticIndex = undefined
        this.historySemanticIndexKey = undefined
        try { await index?.stop() } catch (error) { this.log('warn', `history semantic index stop: ${String(error?.message ?? error)}`) }
      })
      .catch(error => this.log('warn', `history semantic index live teardown failed: ${String(error?.message ?? error)}`))
    this.historySemanticSetupTask = task
    void task.finally(() => {
      if (this.historySemanticSetupTask === task) this.historySemanticSetupTask = undefined
    })
    return task
  }

  /**
   * Provider-selection fingerprint used by syncVolatileConfig: changes when
   * the local/API switches, format, base URL, model, requested dimensions or
   * the local model directory change. The API key is deliberately NOT part of it:
   * replacing a key does not change vector space, so it must not rebuild
   * indexes; the next lazily built embedder picks up the new key.
   */
  #embeddingProviderFingerprint() {
    const config = this.config
    return JSON.stringify({
      localEnabled: config.localEmbeddingEnabled !== false,
      enabled: config.apiEmbeddingEnabled === true,
      format: config.apiEmbeddingFormat === 'dashscope' ? 'dashscope' : 'openai',
      baseUrl: String(config.apiEmbeddingBaseUrl ?? '').trim(),
      model: String(config.apiEmbeddingModel ?? '').trim(),
      dimensions: Number(config.apiEmbeddingDimensions),
      localModelDir: String(config.memoryEmbeddingModelDir ?? '').trim(),
      localStickerModelDir: String(config.stickerEmbeddingModelDir ?? '').trim(),
    })
  }

  /**
   * Drop every cached embedding consumer so the next access rebuilds it with
   * the currently selected provider. Nothing here exposes secrets: caches
   * hold embedder instances only in memory. The local worker is left alone
   * (its own lifecycle owns it); only the stores referencing it are dropped.
   */
  invalidateEmbeddingCaches() {
    this.memorySearchStore = undefined
    this.memorySearchStoreKey = undefined
    this.sendRecallVlStore = undefined
    this.sendRecallVlStoreKey = undefined
    this.stickerSemantic = undefined
    this.stickerSemanticKey = undefined
    this.memeGallery = undefined
    this.memeGalleryKey = undefined
    this.apiMultimodalEmbedder = undefined
    this.apiMultimodalEmbedderKey = undefined
  }

  /**
   * Serialized provider-change restart of the history semantic index. Chains
   * onto in-flight setup/teardown so rapid setting changes cannot interleave;
   * a failure is logged and never propagates to the QQ main path.
   */
  #teardownAndSetupHistorySemanticIndexLive() {
    const generation = this.volatileSyncGeneration
    const task = (this.historySemanticSetupTask ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        if (this.stopping || this.volatileSyncGeneration !== generation) return
        try { this.offHistoryArchiveChange?.() } catch { /* ignore */ }
        this.offHistoryArchiveChange = undefined
        const index = this.historySemanticIndex
        this.historySemanticIndex = undefined
        this.historySemanticIndexKey = undefined
        try { await index?.stop() } catch (error) { this.log('warn', `history semantic index stop: ${String(error?.message ?? error)}`) }
        if (this.stopping || this.volatileSyncGeneration !== generation || this.config.historySemanticEnabled === false) return
        await this.setupHistorySemanticIndex()
      })
      .catch(error => this.log('warn', `history semantic index provider switch failed: ${String(error?.message ?? error)}`))
    this.historySemanticSetupTask = task
    void task.finally(() => {
      if (this.historySemanticSetupTask === task) this.historySemanticSetupTask = undefined
    })
    return task
  }

  async #ensureTables() {
    const table = name => this.domain.table(name)
    if (table('meta').get(META_KEY) === undefined) {
      await table('meta').put(META_KEY, { ...DEFAULT_META, createdAt: Date.now() })
    }
    if (table('buffer').get(BUFFER_KEY) === undefined) await table('buffer').put(BUFFER_KEY, { items: [] })
    if (table('inbox').get(INBOX_KEY) === undefined) await table('inbox').put(INBOX_KEY, { items: [] })
  }

  /**
   * Preserve the bounded pre-archive ledger when upgrading an installation.
   * Existing rows are inserted idempotently, so repeated starts add nothing.
   */
  importLedgerIntoHistory() {
    if (this.historyStore === undefined) return
    const records = []
    for (const [, row] of this.domain.table('history').entries()) {
      if (Array.isArray(row?.items)) records.push(...row.items)
    }
    if (records.length === 0) return
    const inserted = this.historyStore.insertMany(records)
    if (inserted > 0) {
      this.log('info', `imported ${inserted} existing QQ ledger messages into the persistent history archive`)
    }
  }

  /**
   * Add a monotonic tool guard that denies Computer Use calls made by the QQ
   * supervisor. The supervisor's registry overlay already hides the CUA tools;
   * this is the last line of defence for a stale call that still reaches the
   * pipeline. Calls by other agents (for example the Web GUI coding session)
   * are ignored and keep their normal Computer Use capability.
   */
  installComputerUseGuard() {
    if (this.offToolGuard !== undefined) return
    const tools = lookupService(this.ctx, 'tools')
    if (typeof tools?.guard !== 'function') return
    this.offToolGuard = tools.guard(execution => cuaDisabledDenial(execution, {
      sessionId: this.sessionId,
    }))
  }

  /**
   * @param {any} agent
   * @param {'idle' | 'running'} status
   */
  observeAgentStatus(agent, status) {
    if (this.stopping) return
      if (
        status === 'idle'
        && this.sessionId !== undefined
        && String(agent?.id ?? '') === String(this.sessionId)
      ) {
        this.maybeStartSelfCompaction(agent)
        return
      }
      if (this.sessionCompletionNotifier === undefined) return
    if (!isOrdinarySessionAgent(agent, { supervisorSessionId: this.sessionId })) return
    this.sessionCompletionNotifier.observe(agent, status)
  }

  resetQqTurnTracking() {
    this.qqTurnStates.clear()
    this.trackedPrompts.clear()
    this.currentQqTurn = undefined
    this.currentSupervisorStep = undefined
    this.currentStepReasoning = undefined
    this.clearRecalledMemoryKeys()
  }

  #newQqTurnState(turn) {
    const state = {
      turn,
      tracked: false,
      sent: false,
      reminderTurn: false,
      reminderQueued: false,
    }
    this.qqTurnStates.set(turn, state)
    if (this.qqTurnStates.size > 80) {
      const turns = [...this.qqTurnStates.keys()].sort((left, right) => left - right)
      while (turns.length > 60) this.qqTurnStates.delete(turns.shift())
    }
    return state
  }

  /**
   * Remember which plugin-delivered prompts are still waiting to be claimed.
   * The request id is preserved by sessionController.prompt as the message's
   * source.rpcId, letting us identify real turns started by QQ/plugin notices
   * without touching prompts from the desktop UI, schedules or other sessions.
   * @param {any} payload
   */
  observeAgentInboxClaimed(payload) {
    if (this.stopping) return
    const agent = payload?.agent
    if (String(agent?.id ?? '') !== String(this.sessionId ?? '')) return
    const requestId = payload?.message?.source?.rpcId
    if (typeof requestId !== 'string' || requestId.length === 0) return
    const kind = this.trackedPrompts.get(requestId)
    if (kind === undefined) return
    this.trackedPrompts.delete(requestId)
    const turn = payload?.turn
    if (!Number.isSafeInteger(turn)) return
    const state = this.qqTurnStates.get(turn) ?? this.#newQqTurnState(turn)
    state.tracked = true
    if (kind === 'reminder') state.reminderTurn = true
  }

  /** @param {any} payload */
  observeAgentInboxDiscarded(payload) {
    if (this.stopping) return
    const agent = payload?.agent
    if (String(agent?.id ?? '') !== String(this.sessionId ?? '')) return
    const requestId = payload?.message?.source?.rpcId
    if (typeof requestId === 'string' && requestId.length > 0) this.trackedPrompts.delete(requestId)
  }

  /**
   * Observe real agent turns of the supervisor. turn/end is the authoritative
   * boundary: each normally completed tracked turn with no confirmed outbound
   * QQ send queues at most one reminder prompt. A cancelled turn (new message
   * interrupts it), an errored turn, a manually/UI-started turn, a scheduled
   * prompt, or a reminder turn itself never triggers another reminder.
   *
   * @param {any} session
   * @param {any} event
   * @returns {Promise<void> | undefined} reminder enqueue task when one is started
   */
  observeSessionEvent(session, event) {
    if (this.stopping) return undefined
    if (String(session?.id ?? '') !== String(this.sessionId ?? '')) return undefined
    const type = event?.type
    const turn = event?.data?.turn
    if (!Number.isSafeInteger(turn)) return undefined
    if (type === 'turn/start') {
      if (!this.qqTurnStates.has(turn)) this.#newQqTurnState(turn)
      this.currentQqTurn = turn
      this.currentSupervisorStep = undefined
      this.currentStepReasoning = undefined
      return undefined
    }
    if (type === 'step/start') {
      const step = event?.data?.step
      if (Number.isSafeInteger(step)) {
        this.currentSupervisorStep = { turn, step }
        this.currentStepReasoning = undefined
      }
      return undefined
    }
    if (type === 'assistant/message') {
      const step = event?.data?.step
      if (this.currentSupervisorStep?.turn === turn && this.currentSupervisorStep?.step === step) {
        const reasoning = reasoningTextFromMessage(event?.data?.message)
        this.currentStepReasoning = reasoning.length > 0 ? reasoning : undefined
      }
      return undefined
    }
    if (type === 'step/end') {
      const step = event?.data?.step
      if (this.currentSupervisorStep?.turn === turn && this.currentSupervisorStep?.step === step) {
        this.currentSupervisorStep = undefined
        this.currentStepReasoning = undefined
      }
      return undefined
    }
    if (type !== 'turn/end') return undefined
    if (this.currentQqTurn === turn) this.currentQqTurn = undefined
    if (this.currentSupervisorStep?.turn === turn) {
      this.currentSupervisorStep = undefined
      this.currentStepReasoning = undefined
    }
    const state = this.qqTurnStates.get(turn)
    if (state === undefined) return undefined
    const reason = event?.data?.reason?.kind
    if (reason !== 'completed') return undefined
    if (!this.config.remindMissingSend || !state.tracked || state.reminderTurn || state.sent || state.reminderQueued) return undefined
    state.reminderQueued = true
    return this.#enqueueMissingSendReminder(turn)
  }

  async #enqueueMissingSendReminder(turn) {
    if (this.stopping || this.domain === undefined) return
    const id = randomUUID()
    this.trackedPrompts.set(id, 'reminder')
    try {
      await this.#appendInbox({ id, kind: 'reminder', text: MISSING_SEND_REMINDER_TEXT, createdAt: Date.now() })
      if (this.stopping) {
        this.trackedPrompts.delete(id)
        return
      }
      this.log('info', `queued missing-send reminder for completed supervisor turn ${turn}`)
      this.schedulePump()
    } catch (error) {
      this.trackedPrompts.delete(id)
      this.log('warn', `could not queue missing-send reminder for turn ${turn}: ${String(error?.message ?? error)}`)
    }
  }

  /** @param {any} result */
  #noteOutboundSuccess(result) {
    if (result?.status !== 'confirmed' && result?.status !== 'partial') return
    if (!Number.isSafeInteger(this.currentQqTurn)) return
    const state = this.qqTurnStates.get(this.currentQqTurn)
    if (state !== undefined) state.sent = true
  }

  /** Digest-cadence hook after a send attempt; implementation stays in the core (#noteSendResult). */
  noteSendResult(result) { return this.#noteSendResult(result) }

  /** Per-turn outbound accounting hook; implementation stays in the core (#noteOutboundSuccess). */
  noteOutboundSuccess(result) { return this.#noteOutboundSuccess(result) }

  // -------------------------------------------------------------------------
  // Supervisor session lifecycle, self-compaction and completion notices
  // (delegates; implementations live in SupervisorSessionService)
  // -------------------------------------------------------------------------

  /** Resolve or create the durable supervisor session; implementation lives in SupervisorSessionService. */
  async ensureSupervisor() { return await this.supervisorSessionService.ensureSupervisor() }

  /** Create a fresh supervisor session in the current workspace root; implementation lives in SupervisorSessionService. */
  async createSupervisorSession() { return await this.supervisorSessionService.createSupervisorSession() }

  /** Adopt an already-created agent as the durable QQ target; implementation lives in SupervisorSessionService. */
  async adoptSupervisorAgent(agent) { return await this.supervisorSessionService.adoptSupervisorAgent(agent) }

  /** Copy the previous supervisor history into a session at the current root; implementation lives in SupervisorSessionService. */
  async forkSupervisorSession(sourceSessionId) { return await this.supervisorSessionService.forkSupervisorSession(sourceSessionId) }

  /** Archive superseded QQ supervisor sessions after a migration; implementation lives in SupervisorSessionService. */
  async archiveSupersededSupervisorSessions(previousSessionId) { return await this.supervisorSessionService.archiveSupersededSupervisorSessions(previousSessionId) }

  /** Detach our tools/sections from an agent; implementation lives in SupervisorSessionService. */
  detachAgent(agent) { return this.supervisorSessionService.detachAgent(agent) }

  /** agent/created bridge for start(); implementation lives in SupervisorSessionService. */
  onAgentCreated(payload) { return this.supervisorSessionService.onAgentCreated(payload) }

  /** agent/disposed bridge for start(); implementation lives in SupervisorSessionService. */
  onAgentDisposed(payload) { return this.supervisorSessionService.onAgentDisposed(payload) }

  /** Start a pending self-compaction once the supervisor is idle; implementation lives in SupervisorSessionService. */
  maybeStartSelfCompaction(agent) { return this.supervisorSessionService.maybeStartSelfCompaction(agent) }

  /** dsh_sessions compact bridge; implementation lives in SupervisorSessionService. */
  requestSelfCompaction(sessionId) { return this.supervisorSessionService.requestSelfCompaction(sessionId) }

  /** Completion-notice collection bridge; implementation lives in SupervisorSessionService. */
  async collectSessionCompletion(agent) { return await this.supervisorSessionService.collectSessionCompletion(agent) }

  /** Install the ordinary-session completion notifier; implementation lives in SupervisorSessionService. */
  installSessionCompletionNotifications() { return this.supervisorSessionService.installSessionCompletionNotifications() }

  #scheduleHistoryBackfill() {
    if (this.config.historyBackfill !== true || this.stopping || this.historyStore === undefined) return
    if (this.historyBackfillTask !== undefined) return
    const now = Date.now()
    if (this.lastHistoryBackfillAt !== undefined && now - this.lastHistoryBackfillAt < HISTORY_BACKFILL_INTERVAL_MS) return
    this.lastHistoryBackfillAt = now
    this.historyBackfillTask = Promise.resolve()
      .then(() => this.backfillRecentHistory())
      .catch(error => this.log('warn', `history backfill failed: ${String(error?.message ?? error)}`))
      .finally(() => { this.historyBackfillTask = undefined })
  }

  /**
   * Best-effort startup backfill from OneBot's server-side cache for chats the
   * bridge already knows. It only fills the durable archive (never the bounded
   * ledger or inbox), skips self messages and access-denied senders, and is
   * bounded to a few pages/chats. NapCat may only expose the current session;
   * any missing history or failed RPC is harmless and live archiving continues.
   */
  async backfillRecentHistory() {
    const store = this.historyStore
    const client = this.client
    if (this.config.historyBackfill !== true || store === undefined || client?.ready !== true || !client.selfId) return
    const chats = [...this.domain.table('chats').entries()]
      .map(([, row]) => row)
      .filter(row => row && typeof row.key === 'string' && typeof row.kind === 'string')
      .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
      .slice(0, HISTORY_BACKFILL_MAX_CHATS)
    if (chats.length === 0) return
    let added = 0
    let unavailable = 0
    for (const chat of chats) {
      if (this.stopping || this.historyStore !== store || client.ready !== true) break
      try {
        let cursor
        for (let page = 0; page < HISTORY_BACKFILL_PAGES; page++) {
          const rows = await this.fetchRemoteHistory(chat.key, {
            limit: HISTORY_BACKFILL_LIMIT,
            ...(cursor === undefined ? {} : { messageSeq: cursor }),
          })
          if (rows.length === 0) break
          for (const row of rows) {
            const isSelf = row.senderId === client.selfId
            if (!isSelf && !passesAccess(this.config, { chatKey: chat.key, senderId: row.senderId })) continue
            const quoted = row.replyTo === undefined ? undefined : store.findMessage(chat.key, row.replyTo)
            if (store.insert({
              ...row,
              chatKey: chat.key,
              ...(chat.name === undefined ? {} : { chatName: chat.name }),
              addressed: false,
              isSelf,
              ...(quoted === undefined ? {} : { replyExcerpt: clipUtf8(quoted.text, 600) }),
            })) added++
          }
          const sequences = rows.map(row => row.messageSeq).filter(value => value !== undefined && value !== null)
          if (sequences.length === 0 || !sequences.every(value => /^-?\d+$/.test(String(value)))) break
          const oldest = sequences.reduce((best, value) => BigInt(value) < BigInt(best) ? value : best)
          const nextCursor = String(oldest)
          if (nextCursor === cursor) break
          cursor = nextCursor
          if (this.stopping || this.historyStore !== store) break
        }
      } catch (error) {
        unavailable++
        this.log('warn', `history backfill skipped ${chat.key}: ${String(error?.message ?? error)}`)
      }
    }
    if (added > 0 || unavailable > 0) {
      this.log('info', `history backfill finished: ${added} archived, ${unavailable} chat(s) unavailable`)
    }
  }

  /** Expose the workspace panel's owner-only API on the Web GUI's HTTP carrier. */
  installWorkspaceRoute() { return this.workspaceService.installWorkspaceRoute() }

  /** Apply a new plugin workspace root without moving any files. */
  applyWorkspaceRoot(root) { return this.workspaceService.applyWorkspaceRoot(root) }

  /**
   * A qq_cd migration persists the new root in meta. Use it on the next start
   * only while the configured cwd has not changed since the migration.
   */
  async restoreWorkspaceRoot(meta) { return await this.workspaceService.restoreWorkspaceRoot(meta) }

  /** Create the workspace/media/sticker directories and load memory/persona; implementation lives in WorkspaceService. */
  async prepareWorkspace() { return await this.workspaceService.prepareWorkspace() }

  /**
   * Account the supervisor session in its Workspace so the DSH sidebar lists
   * it. sessionController.create({ cwd }) does not attach a session by itself;
   * only a create({ workspaceId }) request or an explicit attachSession does.
   * attachSession validates the stored cwd and is idempotent.
   */
  async ensureWorkspaceMembership(sessionId) { return await this.workspaceService.ensureWorkspaceMembership(sessionId) }

  // -------------------------------------------------------------------------
  // Inbound OneBot events
  // -------------------------------------------------------------------------

  #onOneBotEvent(event) {
    this.ingestChain = this.ingestChain
      .then(() => this.handleOneBotEvent(event))
      .catch(error => this.log('error', `inbound handler failed: ${String(error?.message ?? error)}`))
  }

  /**
   * Process one OneBot event. Kept callable by tests that inject a minimal
   * client/domain fixture; production reaches it through the serial event chain.
   * @param {any} event
   */
  async handleOneBotEvent(event) {
    if (this.stopping || !this.started) return
    const selfId = this.client?.selfId
    if (selfId === undefined) return
    if (event?.post_type === 'notice' && event?.notice_type === 'group_msg_emoji_like') {
      await this.handleGroupReactionNotice(event)
      return
    }
    const selfName = typeof this.client?.selfName === 'string' && this.client.selfName.trim().length > 0
      ? this.client.selfName.trim()
      : undefined
    const observedAt = Date.now()
    const poke = normalizePokeEvent(event, { selfId, now: observedAt, selfName })
    const debounceSetting = Number(this.config.pokeDebounceMs)
    const debounceMs = Number.isFinite(debounceSetting) && debounceSetting > 0 ? Math.trunc(debounceSetting) : 0
    const pokeKey = poke === null ? undefined : `${poke.chatKey}\u0000${poke.senderId}`
    const normalized = poke ?? normalizeMessageEvent(event, { selfId, now: observedAt, selfName })
    if (normalized === null) return

    const seenKey = `${selfId}:${normalized.messageId}`
    let duplicate = false
    await this.domain.table('meta').update(META_KEY, current => {
      const seen = Array.isArray(current.seen) ? current.seen : []
      if (seen.includes(seenKey)) {
        duplicate = true
        return current
      }
      return { ...current, seen: [...seen.slice(-(SEEN_LIMIT - 1)), seenKey] }
    })
    if (duplicate) return

    if (this.isOutboundFileEcho(normalized)) {
      this.log('info', `ignored QQ event echoing an outbound file in ${normalized.chatKey}`)
      return
    }

    if (pokeKey !== undefined && debounceMs > 0) {
      const last = this.lastPokeAt.get(pokeKey)
      if (last !== undefined && observedAt - last < debounceMs) {
        this.log('info', `ignored repeated QQ poke from ${poke.chatKey}/${poke.senderId} within ${debounceMs}ms`)
        return
      }
    }

    if (!passesAccess(this.config, normalized)) {
      this.log('info', `ignored QQ message from ${normalized.chatKey} (access rules)`)
      return
    }

    // A real inbound chat message from the other side ends the previous
    // consecutive-text streak. Pokes, system notices, scheduled/agent prompts
    // and plugin notices are not ordinary chat messages and do not reset it.
    if (poke === null) this.styleTextStreak.delete(normalized.chatKey)

    if (normalized.senderId === OWNER_QQ) {
      let invite
      try {
        invite = parseGroupInviteCard(event)
      } catch (error) {
        this.log('warn', `could not parse a group-invite card: ${String(error?.message ?? error)}`)
      }
      if (invite !== null && invite !== undefined) {
        normalized.text = `${normalized.text}\n${describeGroupInviteCard(invite)}`
        if (this.config.autoAcceptGroupInvites !== false && normalized.addressed === true) {
          let result
          try {
            result = await this.acceptGroupInviteNow({
              flag: invite.flag,
              groupId: invite.groupId,
              groupName: invite.groupName,
            })
          } catch (error) {
            result = { status: 'failed', accepted: false, error: clipUtf8(String(error?.message ?? error), 500) }
          }
          normalized.text = `${normalized.text}\n${describeGroupInviteAutoResult(invite, result)}`
          this.log(
            result.status === 'confirmed' ? 'info' : 'warn',
            `automatic group invite ${result.status} for group ${result.group?.groupId ?? invite.groupId}`,
          )
        }
      }
    }

    if (Array.isArray(normalized.attachments) && normalized.attachments.length > 0) {
      await this.rememberAttachments(normalized)
      if (this.config.mediaDownload && (normalized.addressed || this.config.mediaDownloadAmbient)) {
        await this.downloadRecordAttachments(normalized)
      }
    }

    const chatTable = this.domain.table('chats')
    const historyTable = this.domain.table('history')
    const kind = normalized.chatKey.startsWith('group:') ? 'group' : 'private'
    const id = normalized.chatKey.slice(normalized.chatKey.indexOf(':') + 1)
    const existingChat = chatTable.get(normalized.chatKey)
    const history = historyTable.get(normalized.chatKey)?.items ?? []

    if (normalized.chatName === undefined && existingChat?.name !== undefined) normalized.chatName = existingChat.name
    if (normalized.replyTo !== undefined) {
      const quoted = history.find(item => item.messageId === normalized.replyTo)
        ?? this.historyStore?.findMessage(normalized.chatKey, normalized.replyTo)
      if (quoted !== undefined) normalized.replyExcerpt = clipUtf8(quoted.text, 600)
    }
    const chatName = normalized.chatName ?? (kind === 'private' ? normalized.senderName : existingChat?.name)
    if (chatName !== undefined) normalized.chatName = chatName
    await chatTable.put(normalized.chatKey, {
      key: normalized.chatKey,
      kind,
      id,
      ...(chatName === undefined ? {} : { name: chatName }),
      updatedAt: Date.now(),
    })
    if (kind === 'group' && chatName === undefined) this.#requestGroupName(normalized.chatKey, id)

    if (this.historyStore !== undefined) {
      try {
        this.historyStore.insert(normalized)
      } catch (error) {
        // Do not leave the message marked seen when its durable archive row
        // could not be written; a reconnect/redelivery may then retry it.
        await this.domain.table('meta').update(META_KEY, current => ({
          ...current,
          seen: (Array.isArray(current.seen) ? current.seen : []).filter(key => key !== seenKey),
        }))
        this.log('error', `QQ history archive insert failed for ${normalized.chatKey}/${normalized.messageId}: ${String(error?.message ?? error)}`)
        throw error
      }
    }

    const nextHistory = [...history, normalized].slice(-this.config.historyMaxMessages)
    await historyTable.put(normalized.chatKey, { items: nextHistory, updatedAt: Date.now() })
    if (normalized.addressed) await this.syncRecentReactionsForInbound(normalized)
    if (this.config.memeGalleryEnabled !== false && this.config.stickerEmbeddingEnabled !== false) {
      this.scheduleMemeGalleryIngest(normalized, history)
    }

    if (normalized.addressed) {
      let wakeRecord = normalized
      if (normalized.chatKey.startsWith('group:')) {
        // Group @ and group pokes both fold the chat's waiting unread context
        // into the wake. Build the body inside the atomic buffer update so a
        // failure leaves the buffer untouched and degrades to a bare wake.
        try {
          let foldedText = null
          await this.domain.table('buffer').update(BUFFER_KEY, current => {
            const items = Array.isArray(current?.items) ? current.items : []
            const selected = takeGroupMentionContext(items, {
              chatKey: normalized.chatKey,
              referenceMs: normalized.timeMs,
              excludeMessageId: normalized.messageId,
            })
            foldedText = buildGroupMentionBody(normalized, selected.preceding, {
              selfId,
              selfName: this.client?.selfName,
              trigger: poke === null ? 'mention' : 'poke',
            })
            return { ...(current ?? {}), items: selected.remaining }
          })
          if (foldedText !== null) wakeRecord = { ...normalized, text: foldedText }
        } catch (error) {
          this.log('warn', `could not fold group unread context into ${normalized.chatKey} wake: ${String(error?.message ?? error)}`)
          wakeRecord = normalized
        }
      }
      const relatedReactions = await this.pendingReactionsForChats([wakeRecord.chatKey])
      await this.#appendInbox({
        id: randomUUID(),
        kind: 'immediate',
        interrupt: true,
        chatKey: wakeRecord.chatKey,
        messageId: wakeRecord.messageId,
        ...(Array.isArray(wakeRecord.attachments) ? { attachments: wakeRecord.attachments } : {}),
        memeText: normalized.text,
        text: buildMessageEnvelope(wakeRecord, { relatedReactions }),
        createdAt: Date.now(),
      })
      await this.markReactionRowsDelivered(relatedReactions)
      this.schedulePump()
    } else {
      await this.domain.table('buffer').update(BUFFER_KEY, current => ({
        items: [...current.items, normalized],
      }))
    }
    if (pokeKey !== undefined && debounceMs > 0) {
      this.lastPokeAt.delete(pokeKey)
      this.lastPokeAt.set(pokeKey, Date.now())
      while (this.lastPokeAt.size > 512) {
        const oldest = this.lastPokeAt.keys().next().value
        if (oldest === undefined) break
        this.lastPokeAt.delete(oldest)
      }
    }
  }

  #requestGroupName(chatKey, id) {
    const now = Date.now()
    const last = this.groupNameRequests.get(chatKey) ?? 0
    if (now - last < 600_000) return
    this.groupNameRequests.set(chatKey, now)
    void Promise.resolve().then(async () => {
      if (!this.client?.ready) return
      const data = await this.client.call('get_group_info', { group_id: Number(id) })
      const name = typeof data?.group_name === 'string' ? data.group_name
        : typeof data?.groupName === 'string' ? data.groupName : undefined
      if (name === undefined || name.length === 0) return
      const table = this.domain.table('chats')
      const existing = table.get(chatKey)
      if (existing !== undefined) {
        await table.put(chatKey, { ...existing, name, updatedAt: Date.now() })
      }
    }).catch(error => this.log('warn', `group name lookup failed: ${String(error?.message ?? error)}`))
  }

  // -------------------------------------------------------------------------
  // Digest batching
  // -------------------------------------------------------------------------

  /**
   * Arm a one-shot digest timer. After the tick finishes, the next normal
   * interval is armed only if a successful QQ send did not already arm a
   * shorter one while the tick was running.
   * @param {number} delayMs
   */
  #armDigestTimer(delayMs) {
    if (this.stopping || !this.started) return
    if (this.digestTimer !== undefined) clearTimeout(this.digestTimer)
    const fallback = Number(this.config.digestIntervalMs)
    const numeric = Number.isFinite(delayMs) ? delayMs : fallback
    const delay = Math.max(1, Math.trunc(Number.isFinite(numeric) && numeric > 0 ? numeric : 1))
    const timer = setTimeout(() => {
      if (this.digestTimer !== timer) return
      this.digestTimer = undefined
      this.digestDueAt = undefined
      void this.#runDigestTick()
        .catch(error => this.log('error', `digest tick failed: ${String(error?.message ?? error)}`))
        .finally(() => {
          if (this.stopping || !this.started || !this.domain || this.digestTimer !== undefined) return
          this.#armDigestTimer(this.config.digestIntervalMs)
        })
    }, delay)
    timer.unref?.()
    this.digestTimer = timer
    this.digestDueAt = Date.now() + delay
  }

  /**
   * A message was actually (or possibly) sent to QQ, so the supervisor may
   * expect an answer. Bring the next digest forward to the short interval,
   * without postponing a tick that is already due sooner.
   */
  #scheduleDigestAfterSend() {
    if (this.stopping || !this.started) return
    const normal = Number(this.config.digestIntervalMs)
    const fast = Number(this.config.digestAfterSendIntervalMs)
    if (!Number.isFinite(normal) || !Number.isFinite(fast) || fast <= 0 || fast >= normal) return
    const now = Date.now()
    const desiredDueAt = now + Math.max(1, Math.trunc(fast))
    if (this.digestDueAt !== undefined && this.digestDueAt <= desiredDueAt) return
    this.#armDigestTimer(desiredDueAt - now)
  }

  /**
   * Start the short follow-up round only when at least one part was accepted,
   * or the receipt is uncertain and the message may have reached QQ. Failed
   * sends must not change the normal digest rhythm.
   * @param {{ status?: string }} result
   */
  #noteSendResult(result) {
    if (result?.status === 'confirmed' || result?.status === 'partial' || result?.status === 'uncertain') {
      this.#scheduleDigestAfterSend()
    }
  }

  async #runDigestTick() {
    if (this.stopping || !this.domain) return
    if (this.digestRunning) return
    this.digestRunning = true
    try {
      const bufferTable = this.domain.table('buffer')
      const buffer = bufferTable.get(BUFFER_KEY)?.items ?? []
      if (buffer.length === 0) return
      const now = Date.now()
      const windowStart = Math.min(this.lastDigestTickAt ?? now - this.config.digestIntervalMs, buffer[0].timeMs ?? now)
      const windowEnd = now
      const selection = selectDigestPrefix(buffer, this.config.digestMaxBytes, windowStart, windowEnd)
      this.lastDigestTickAt = now
      if (selection.included.length === 0) return
      const reactionChats = [...new Set(selection.included.map(record => record.chatKey))]
      const relatedReactions = await this.pendingReactionsForChats(reactionChats)
      const digestText = buildDigestEnvelope(selection.included, windowStart, windowEnd, { relatedReactions })
      const take = selection.included.length
      await bufferTable.update(BUFFER_KEY, current => ({ items: current.items.slice(take) }))
      await this.#appendInbox({
        id: randomUUID(),
        kind: 'digest',
        text: digestText,
        createdAt: now,
      })
      await this.markReactionRowsDelivered(relatedReactions)
      this.schedulePump()
    } finally {
      this.digestRunning = false
    }
  }

  // -------------------------------------------------------------------------
  // Inbox pump: the only place that writes into the supervisor Session
  // -------------------------------------------------------------------------

  async #appendInbox(item) {
    await this.domain.table('inbox').update(INBOX_KEY, current => ({ items: [...current.items, item] }))
  }

  schedulePump() {
    if (this.stopping) return
    if (this.reloadPaused === true) {
      this.pumpAgain = true
      return
    }
    if (this.workspaceSwitch !== undefined) {
      // Messages stay in the durable inbox until the new supervisor session is
      // active, so a workspace switch cannot send them to the old session.
      this.pumpAgain = true
      return
    }
    if (this.pumping) {
      this.pumpAgain = true
      return
    }
    this.pumping = true
    this.pumpAgain = false
    const promise = this.#pumpLoop()
      .catch(error => this.log('error', `inbox pump failed: ${String(error?.message ?? error)}`))
      .finally(() => {
        this.pumping = false
        if (this.pumpAgain && !this.stopping) {
          this.pumpAgain = false
          queueMicrotask(() => this.schedulePump())
        }
      })
    this.pumpPromise = promise
  }

  async #pumpLoop() {
    for (;;) {
      if (this.stopping) return
      if (this.reloadPaused === true) return
      if (this.workspaceSwitch !== undefined) {
        try { await this.workspaceSwitch } catch { /* the switch call reports its own error */ }
        continue
      }
      if (this.sessionInitError !== undefined || this.sessionId === undefined) {
        try {
          await this.ensureSupervisor()
        } catch (error) {
          this.log('warn', `supervisor session not ready: ${String(error?.message ?? error)}`)
          this.#schedulePumpRetry()
          return
        }
      }
      const inbox = this.domain.table('inbox').get(INBOX_KEY)?.items ?? []
      const item = inbox[0]
      if (item === undefined) return
      if (item.kind === 'reminder' && this.config.remindMissingSend !== true) {
        await this.domain.table('inbox').update(INBOX_KEY, current => ({
          items: current.items.filter(candidate => candidate.id !== item.id),
        }))
        continue
      }
      if (item.kind === 'digest') {
        // jev wake gate: only 5-minute group digests are scored. Immediate
        // messages, reminders, approvals and other notices never pass here.
        const gate = await this.#gateDigestItem(item)
        if (gate.outcome === 'filtered') continue
        if (gate.outcome === 'wake' && this.stopping) return
        if (gate.outcome === 'wake') item.text = gate.text
      }
      try {
        const live = lookupService(this.ctx, 'agents')?.get?.(this.sessionId)
        if (item.kind === 'immediate' && item.interrupt === true) {
          if (live?.status === 'running') {
            try {
              await this.ctx.sessionController.cancel({ sessionId: this.sessionId })
              this.log('info', 'supervisor turn interrupted by a new QQ wakeup')
            } catch (error) {
              this.log('warn', `could not interrupt the running supervisor turn: ${String(error?.message ?? error)}`)
            }
          }
        }
        // A QQ wakeup always replaces the sender credential. A plugin notice
        // (approval/question/session-completion) must not erase the owner
        // authorization of an already running QQ turn when it is steered into
        // that turn; when it starts its own turn, leave the notice as a
        // non-owner envelope so privileged QQ tools fail closed.
        if (avatarSenderIds(item.text).length > 0 || live?.status !== 'running') {
          this.currentInboundText = item.text
        }
        this.trackedPrompts.set(item.id, item.kind === 'reminder' ? 'reminder' : 'normal')
        // A new wake starts a fresh turn context: the automatic recall below
        // re-registers whatever memory chunks it actually injects.
        this.clearRecalledMemoryKeys()
        const [autoMemoryRecall, autoHistoryRecall, autoMemeRecall] = await Promise.all([
          this.autoMemoryRecallForItem(item),
          this.autoHistoryRecallForItem(item),
          this.autoMemeRecallForItem(item),
        ])
        const content = [{ type: 'text', text: item.text }]
        if (autoMemoryRecall !== undefined) content.push({ type: 'text', text: autoMemoryRecall })
        if (autoHistoryRecall !== undefined) content.push({ type: 'text', text: autoHistoryRecall })
        if (autoMemeRecall !== undefined) content.push({ type: 'text', text: autoMemeRecall })
        await this.ctx.sessionController.prompt(
          {
            requestId: item.id,
            sessionId: this.sessionId,
            mode: item.kind === 'immediate' ? 'steer' : 'queue',
            content,
          },
          this.abort.signal,
        )
      } catch (error) {
        this.trackedPrompts.delete(item.id)
        if (this.stopping) return
        const code = error?.code ?? ''
        this.log('warn', `delivery to supervisor failed (${code}): ${String(error?.message ?? error)}`)
        if (code === 'session/not-found' && this.sessionId !== undefined) {
          // The stored session vanished. Recreating on the next pump is safer
          // than keeping every QQ message stuck behind a dead id.
          this.log('warn', `supervisor session ${this.sessionId} is unavailable; will reinitialize`)
          await this.domain.table('meta').update(META_KEY, current => {
            const { supervisorSessionId: _drop, ...rest } = current
            return rest
          })
          this.sessionId = undefined
          this.sessionInitError = 'reinitialize'
        }
        this.#schedulePumpRetry()
        return
      }
      await this.domain.table('inbox').update(INBOX_KEY, current => ({
        items: current.items.filter(candidate => candidate.id !== item.id),
      }))
      if (this.stopping) return
    }
  }

  #schedulePumpRetry() {
    if (this.stopping || this.retryTimer !== undefined) return
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined
      this.schedulePump()
    }, 3_000)
    this.retryTimer.unref?.()
  }

  /**
   * jev digest gate. Only called for `item.kind === 'digest'`.
   *
   * - jev off, or enabled but baseUrl/model/key incomplete: skip (no fetch).
   *   Incomplete configuration warns once per distinct config fingerprint and
   *   lets the digest through unchanged.
   * - Digest with no parseable <qq-message> records: let through, no fetch.
   * - Score >= jevScoreThreshold: wake. Returns the decision header plus the
   *   original digest text; the caller puts it into item.text before the
   *   normal prompt path (auto recall / mode queue unchanged).
   * - Score below threshold: remove the digest item from the durable inbox and
   *   return 'filtered' (the original #pumpLoop body is skipped; the history
   *   archive is written earlier when the message was ingested, never here).
   * - Error/timeout: fail open (return 'skip'); the digest text is untouched.
   *
   * Every path updates lastJevDecision and never throws.
   * @param {{ id?: string, kind: string, text?: string, createdAt?: number }} item
   * @returns {Promise<{ outcome: 'wake', text: string } | { outcome: 'filtered' | 'skip' }>}
   */
  async #gateDigestItem(item) {
    if (this.config.jevEnabled !== true) return { outcome: 'skip' }
    const baseUrl = String(this.config.jevBaseUrl ?? '').trim()
    const model = String(this.config.jevModel ?? '').trim()
    const apiKey = String(this.config.jevKey ?? '').trim()
    if (baseUrl.length === 0 || model.length === 0 || apiKey.length === 0) {
      const fingerprint = JSON.stringify({ baseUrl, model, hasKey: apiKey.length > 0 })
      if (this.lastJevIncompleteWarn !== fingerprint) {
        this.lastJevIncompleteWarn = fingerprint
        this.log('warn', 'jev: jevEnabled is on but jevBaseUrl/jevModel/jevKey is incomplete; digest gate skipped and digests pass through unchanged')
      }
      return { outcome: 'skip' }
    }
    const records = parseDigestMessages(item.text)
    if (records.length === 0) return { outcome: 'skip' }
    const timeoutMs = Number(this.config.jevTimeoutMs)
    const threshold = Number(this.config.jevScoreThreshold)
    const window = extractDigestWindow(item.text)
    const now = new Date().toISOString()
    let decision
    try {
      const client = new JevDecisionClient({
        baseUrl,
        model,
        apiKey,
        timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : undefined,
        fetchImpl: this.fetchImpl,
      })
      decision = await client.decide({
        messages: records,
        windowStart: window.window_start,
        windowEnd: window.window_end,
        now,
      })
    } catch (error) {
      const code = String(error?.code ?? '')
      const timeout = code === 'JEV_TIMEOUT'
      this.lastJevDecision = { outcome: timeout ? 'timeout' : 'error', at: Date.now() }
      this.log('warn', `jev digest gate ${timeout ? 'timed out' : 'failed'} (${code || 'JEV_FAILED'}); failing open and waking the supervisor with the original digest: ${scrubJevSecret(String(error?.message ?? error), apiKey)}`)
      return { outcome: 'skip' }
    }
    const score = typeof decision?.score === 'number' ? decision.score : Number.NaN
    const at = Date.now()
    if (jevHit(score, threshold)) {
      const text = `本轮jev判断需要回复（jev 置信度 ${score.toFixed(2)}），消息摘要如下：\n` + item.text
      this.lastJevDecision = { outcome: 'wake', score, at }
      this.log('info', `jev digest gate: wake (score ${score.toFixed(2)} >= ${threshold})`)
      return { outcome: 'wake', text }
    }
    await this.domain.table('inbox').update(INBOX_KEY, current => ({
      items: current.items.filter(candidate => candidate.id !== item.id),
    }))
    this.lastJevDecision = { outcome: 'filtered', score, at }
    this.log('info', `jev digest gate: filtered (score ${Number.isFinite(score) ? score.toFixed(2) : 'n/a'} < ${threshold}); digest item dropped without waking, history archive unaffected`)
    return { outcome: 'filtered' }
  }

  // -------------------------------------------------------------------------
  // Notices to the supervisor (used by the approval relay)
  // -------------------------------------------------------------------------

  async notifySupervisor(text, kind = 'immediate') {
    if (this.stopping || !this.domain) return
    await this.#appendInbox({ id: randomUUID(), kind, text, createdAt: Date.now() })
    this.schedulePump()
  }

  // -------------------------------------------------------------------------
  // QQ side helpers used by tools
  // -------------------------------------------------------------------------

  listChats(limit = 100) {
    const rows = []
    for (const [, chat] of this.domain.table('chats').entries()) {
      rows.push({ chat: chat.key, kind: chat.kind, name: chat.name, updatedAt: chat.updatedAt })
    }
    rows.sort((a, b) => b.updatedAt - a.updatedAt)
    return rows.slice(0, limit)
  }

  getHistory(chatKey, limit = 20) {
    const row = this.domain.table('history').get(chatKey)
    const items = row?.items ?? []
    return items.slice(-limit).map(item => this.#historyMessage(item))
  }

  /**
   * Public history shape shared by the recent ledger and the full archive.
   * Attachment status/path is refreshed from the media table when possible.
   * @param {any} item
   */
  #historyMessage(item) {
    const chatRow = this.domain?.table('chats')?.get?.(item.chatKey)
    const chatName = chatRow?.name ?? item.chatName
    const attachments = Array.isArray(item.attachments)
      ? item.attachments.map(attachment => {
          const live = this.domain?.table('media')?.get?.(attachment.id)
          return publicAttachment(live ?? attachment)
        })
      : []
    let reactions = Array.isArray(item.reactions) ? item.reactions : undefined
    if ((reactions === undefined || reactions.length === 0) && this.historyStore !== undefined) {
      try {
        const stored = this.historyStore.findMessage(item.chatKey, item.messageId)
        if (Array.isArray(stored?.reactions) && stored.reactions.length > 0) reactions = stored.reactions
      } catch { /* reaction lookup must not hide the message */ }
    }
    return compact({
      messageId: item.messageId,
      chat: item.chatKey,
      chatName,
      senderId: item.senderId,
      senderName: item.senderName,
      time: item.timeMs,
      timeIso: formatLocalIso(item.timeMs),
      text: item.text,
      addressed: item.addressed,
      isSelf: item.isSelf === true,
      replyTo: item.replyTo,
      replyExcerpt: item.replyExcerpt,
      attachments: attachments.length > 0 ? attachments : undefined,
      reactions: reactions !== undefined && reactions.length > 0 ? reactions : undefined,
    })
  }

  /**
   * Search the durable archive newest-first. The current QQ envelope is the
   * authorization credential, matching qq_avatar's sender convention.
   * @param {Record<string, any>} [input]
   */
  searchHistory(input = {}) {
    const mode = input?.mode === undefined || input?.mode === null ? 'keyword' : String(input.mode)
    if (mode !== 'keyword' && mode !== 'semantic') {
      throw new Error('mode must be "keyword" or "semantic"')
    }
    if (mode === 'semantic') return this.searchHistorySemantic(input)
    const scope = resolveHistoryScope(this.currentInboundText)
    const options = normalizeHistorySearch(input)
    authorizeHistoryChat(scope, options.chat)
    if (this.historyStore === undefined) throw new Error('QQ history archive is not open')
    const result = this.historyStore.search({
      ...options,
      ...(scope.owner ? {} : { allowedChats: scope.allowedChats }),
    })
    return {
      source: 'archive',
      messages: result.messages.map(item => this.#historyMessage(item)),
      total: result.total,
      limit: result.limit,
      offset: result.offset,
      hasMore: result.hasMore,
      ...(result.hasMore ? { nextOffset: result.offset + result.messages.length } : {}),
    }
  }

  /**
   * Manual local semantic search over the chat archive. Permissions match
   * qq_chat search: the owner may cross all chats; another sender is scoped to
   * their own private chat/current group. The automatic recall path above is
   * the only cross-chat wake-time reader.
   * @param {Record<string, any>} [input]
   */
  async searchHistorySemantic(input = {}) {
    const scope = resolveHistoryScope(this.currentInboundText)
    const options = normalizeHistorySearch(input)
    authorizeHistoryChat(scope, options.chat)
    if (options.query === undefined) throw new Error('query is required for mode="semantic"')
    if (options.offset + options.limit > 100) {
      throw new Error('semantic history search supports offset + limit up to 100')
    }
    let minSimilarity = 0.45
    const requestedMin = input.min_similarity ?? input.minSimilarity
    if (requestedMin !== undefined && requestedMin !== null) {
      const value = Number(requestedMin)
      if (!Number.isFinite(value) || value < 0 || value > 1) {
        throw new Error('min_similarity must be a number between 0 and 1')
      }
      minSimilarity = value
    }
    const index = this.historySemanticIndex ?? await this.getHistorySemanticIndex()
    if (index === undefined) throw new Error('chat-archive semantic index is disabled or unavailable')
    const result = await index.search({
      query: options.query,
      topK: options.offset + options.limit,
      minSimilarity,
      mode: input.semanticMode === 'semantic' ? 'semantic' : 'hybrid',
      ...(options.chat === undefined ? {} : { chat: options.chat }),
      ...(options.sender === undefined ? {} : { sender: options.sender }),
      ...(options.after === undefined ? {} : { after: options.after }),
      ...(options.before === undefined ? {} : { before: options.before }),
      ...(scope.owner ? {} : { allowedChats: scope.allowedChats }),
    })
    const page = result.results.slice(options.offset, options.offset + options.limit)
    const total = Number.isFinite(result.total) ? result.total : result.returned
    const messages = page.map(hit => {
      const archived = this.historyStore?.findMessage?.(hit.chat ?? hit.chatKey, hit.messageId)
      const base = archived === undefined
        ? {
            messageId: hit.messageId,
            chat: hit.chat ?? hit.chatKey,
            ...(hit.chatName === undefined ? {} : { chatName: hit.chatName }),
            senderId: hit.senderId,
            senderName: hit.senderName,
            time: hit.time ?? hit.timeMs,
            timeIso: hit.timeIso,
            text: hit.text,
            addressed: hit.addressed === true,
            isSelf: hit.isSelf === true,
          }
        : this.#historyMessage(archived)
      return {
        ...base,
        similarity: hit.similarity,
        keywordScore: hit.keywordScore,
        score: hit.score,
        ...(hit.matchedText === undefined ? {} : { matchedText: hit.matchedText }),
        ...(hit.chunkCount > 1 ? { chunkIndex: hit.chunkIndex, chunkCount: hit.chunkCount } : {}),
      }
    })
    const hasMore = options.offset + page.length < total
    return {
      source: 'archive-semantic',
      mode: 'semantic',
      query: options.query,
      messages,
      returned: messages.length,
      total,
      limit: options.limit,
      offset: options.offset,
      hasMore,
      ...(hasMore ? { nextOffset: options.offset + page.length } : {}),
      minSimilarity,
      ...(result.index === undefined ? {} : { index: result.index }),
      ...(result.hint === undefined ? {} : { hint: result.hint }),
    }
  }

  /**
   * Chat key imputed from a get_msg response, for binding a message_id lookup
   * to the requested chat. Fields vary by OneBot implementation; unknown is
   * returned as undefined and non-owner callers must then match the archive.
   * @param {any} data
   */
  #forwardMessageChat(data) {
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return undefined
    const groupId = data.group_id ?? data.groupId
    if (data.message_type === 'group' || (data.message_type === undefined && groupId !== undefined && groupId !== null)) {
      const id = positiveNumericId(groupId)
      return id === undefined ? undefined : `group:${id}`
    }
    if (data.message_type === 'private' || data.message_type === undefined) {
      const sender = data.sender !== null && typeof data.sender === 'object' ? data.sender : {}
      const senderId = positiveNumericId(sender.user_id ?? sender.userId ?? data.user_id ?? data.userId)
      const explicitPeer = positiveNumericId(data.peer_id ?? data.peerId ?? data.target_id ?? data.targetId)
      if (explicitPeer !== undefined) return `private:${explicitPeer}`
      if (senderId !== undefined && String(senderId) !== String(this.client?.selfId ?? '')) return `private:${senderId}`
    }
    return undefined
  }

  /** @param {string} chatKey @param {string} messageId */
  #hasForwardArchivedMessage(chatKey, messageId) {
    const items = this.domain?.table('history')?.get?.(chatKey)?.items
    if (Array.isArray(items) && items.some(item => String(item.messageId) === messageId)) return true
    try {
      const found = this.historyStore?.findMessage?.(chatKey, messageId)
      return found !== undefined && found !== null
    } catch {
      return false
    }
  }

  /** @param {string} forwardId */
  async #getForwardMessagesById(forwardId) {
    if (this.client === undefined || this.client.ready !== true) throw new Error('OneBot is not connected; merged-forward reading is unavailable')
    const data = await this.client.call('get_forward_msg', { message_id: forwardId }, {
      timeoutMs: Math.max(Number(this.config.actionTimeoutMs) || 15_000, 30_000),
    })
    return extractForwardMessages(data)
  }

  /**
   * Download one image-looking forward segment to the plugin media cache.
   * Direct segment URLs/files are tried first, then NapCat's get_image/get_file
   * as a source refresh. Raw URLs and OneBot ids never enter the returned value.
   * @param {any} image
   * @param {AbortSignal | undefined} signal
   */
  async #downloadForwardImage(image, signal) {
    const name = typeof image?.name === 'string' && image.name.trim().length > 0 ? image.name.trim() : '图片'
    const base = { name, ...(Number.isFinite(image?.size) ? { sourceBytes: image.size } : {}) }
    if (this.config.mediaDownload !== true) {
      return { ...base, status: 'skipped', error: 'QQ media download is disabled (mediaDownload=false)' }
    }
    const isDirectSource = value => typeof value === 'string' && value.length > 0
      && (/^(?:https?:\/\/|base64:\/\/|data:|file:\/\/)/i.test(value) || path.isAbsolute(value))
    const options = {
      maxBytes: this.config.mediaMaxBytes,
      timeoutMs: this.config.mediaTimeoutMs,
      signal,
      ...(this.fetchImpl === undefined ? {} : { fetchImpl: this.fetchImpl }),
    }
    const tried = new Set()
    let lastError
    const trySources = async sources => {
      for (const source of sources) {
        if (!isDirectSource(source) || tried.has(source)) continue
        tried.add(source)
        try {
          const bytes = await readMediaSource(source, options)
          const saved = await saveMediaBytes(this.mediaRoot, { kind: 'image', name, bytes })
          return saved
        } catch (error) {
          lastError = error
        }
      }
      return undefined
    }
    let saved = await trySources([image?.url, image?.file])
    if (saved === undefined && this.client?.ready === true) {
      const params = {}
      if (typeof image?.fileId === 'string' && image.fileId.length > 0) params.file_id = image.fileId
      if (typeof image?.file === 'string' && image.file.length > 0) params.file = image.file
      if (Object.keys(params).length > 0) {
        for (const action of ['get_image', 'get_file']) {
          try {
            const data = await this.client.call(action, params, {
              timeoutMs: Math.max(Number(this.config.actionTimeoutMs) || 15_000, 30_000),
            })
            const fresh = []
            if (typeof data?.url === 'string' && data.url.length > 0) fresh.push(data.url)
            if (typeof data?.base64 === 'string' && data.base64.length > 0) {
              fresh.push(data.base64.startsWith('base64://') ? data.base64 : `base64://${data.base64}`)
            }
            if (typeof data?.file === 'string' && data.file.length > 0
              && (/^(?:https?:\/\/|base64:\/\/|data:|file:\/\/)/i.test(data.file) || path.isAbsolute(data.file))) fresh.push(data.file)
            saved = await trySources(fresh)
            if (saved !== undefined) break
          } catch (error) {
            lastError = error
          }
        }
      }
    }
    if (saved !== undefined) {
      return compact({
        ...base,
        status: 'downloaded',
        path: saved.path,
        mime: saved.mime,
        bytes: saved.bytes,
        cached: saved.cached === true ? true : undefined,
      })
    }
    const message = lastError === undefined ? 'no downloadable source was found for this forward image' : String(lastError?.message ?? lastError)
    return { ...base, status: 'failed', error: clipUtf8(message, 300) }
  }

  /**
   * Read and recursively expand a merged-forward message. Owner scope follows
   * qq_chat search: the owner may read any chat; another sender may read only
   * their own private chat or the group chat of their current message. A bare
   * forward_id has no chat to bind, so only the owner may use it directly.
   * Non-owners must give chat + message_id and the get_msg response must agree
   * with that chat (or the local archive must contain that message in it).
   *
   * @param {{ chat?: string, messageId?: string, forwardId?: string, limit?: number, offset?: number, signal?: AbortSignal }} input
   */
  async readForward(input = {}) {
    if (this.client === undefined || this.client.ready !== true) {
      throw new Error('OneBot is not connected; merged-forward reading is unavailable')
    }
    const scope = resolveHistoryScope(this.currentInboundText)
    const rawChat = typeof input.chat === 'string' ? input.chat.trim() : ''
    let chatKey
    if (rawChat.length > 0) {
      const parsed = parseChatKey(rawChat)
      chatKey = `${parsed.kind}:${parsed.id}`
    }
    const hasMessageId = input.messageId !== undefined && input.messageId !== null && String(input.messageId).trim().length > 0
    const hasForwardId = input.forwardId !== undefined && input.forwardId !== null && String(input.forwardId).trim().length > 0
    const messageId = hasMessageId ? opaqueQqId(input.messageId, 'message_id') : undefined
    const requestedForwardId = hasForwardId ? opaqueQqId(input.forwardId, 'forward_id') : undefined
    if (!hasMessageId && !hasForwardId) throw new Error('provide chat + message_id, or forward_id from a [合并转发 id=...] placeholder')
    if (input.signal?.aborted) throw input.signal.reason ?? new Error('forward read aborted')
    const timeoutMs = Math.max(Number(this.config.actionTimeoutMs) || 15_000, 30_000)
    let forwardId
    let rootMessages
    let via
    let rootSource
    if (messageId !== undefined) {
      if (chatKey === undefined) throw new Error('chat is required when reading a merged forward by message_id')
      authorizeHistoryChat(scope, chatKey)
      let message
      try {
        message = await this.client.call('get_msg', { message_id: messageId }, { timeoutMs })
      } catch (error) {
        throw new Error(`get_msg failed for message ${messageId}: ${String(error?.message ?? error)}`)
      }
      const actualChat = this.#forwardMessageChat(message)
      if (actualChat !== undefined && actualChat !== chatKey) {
        throw new Error(`message ${messageId} belongs to ${actualChat}, not ${chatKey}`)
      }
      if (actualChat === undefined && !scope.owner && !this.#hasForwardArchivedMessage(chatKey, messageId)) {
        const error = new Error(`permission denied: cannot verify that message ${messageId} belongs to ${chatKey} for a non-owner; use the message_id from the current chat envelope`)
        error.code = 'HISTORY_FORBIDDEN'
        throw error
      }
      const segments = forwardSegmentsFromMessage(message)
      if (segments.length === 0) throw new Error(`message ${messageId} does not contain a merged-forward segment with a forward id`)
      const segment = segments[0]
      const actualForwardId = forwardIdOfSegment(segment)
      if (requestedForwardId !== undefined && actualForwardId !== undefined && requestedForwardId !== actualForwardId) {
        throw new Error(`forward_id ${requestedForwardId} does not match the merged forward in message ${messageId} (${actualForwardId})`)
      }
      if (actualForwardId === undefined && requestedForwardId !== undefined && !scope.owner) {
        const error = new Error('permission denied: the message segment has no readable forward id to bind to a non-owner request')
        error.code = 'HISTORY_FORBIDDEN'
        throw error
      }
      forwardId = actualForwardId ?? requestedForwardId
      if (forwardId === undefined) throw new Error(`the merged-forward segment in message ${messageId} has no readable forward id`)
      const embeddedRoot = extractForwardMessages(segment.data)
      if (embeddedRoot.length > 0) {
        rootMessages = embeddedRoot
        rootSource = 'embedded'
      } else {
        try {
          rootMessages = await this.#getForwardMessagesById(forwardId)
        } catch (error) {
          throw new Error(`get_forward_msg failed for forward ${forwardId}: ${String(error?.message ?? error)}`)
        }
        rootSource = 'get_forward_msg'
      }
      via = 'message_id'
    } else {
      if (!scope.owner) {
        const error = new Error('permission denied: a non-owner must read a merged forward with chat + message_id from their own private chat or current group chat; a bare forward_id is owner-only')
        error.code = 'FORWARD_FORBIDDEN'
        throw error
      }
      forwardId = requestedForwardId
      try {
        rootMessages = await this.#getForwardMessagesById(forwardId)
      } catch (error) {
        throw new Error(`get_forward_msg failed for forward ${forwardId}: ${String(error?.message ?? error)}`)
      }
      via = 'forward_id'
      rootSource = 'get_forward_msg'
    }

    const expanded = await expandForwardMessages(rootMessages, {
      selfId: this.client?.selfId ?? null,
      now: Date.now(),
      maxDepth: 8,
      maxNodes: 2_000,
      ancestors: new Set([forwardId]),
      loadNested: async nestedId => await this.#getForwardMessagesById(nestedId),
    })
    const limit = Number.isSafeInteger(input.limit) ? Math.max(0, Math.min(input.limit, 100)) : 20
    const offset = Number.isSafeInteger(input.offset) ? Math.max(0, Math.min(input.offset, 1_000_000)) : 0
    const page = expanded.nodes.slice(offset, offset + limit)
    const publicNodes = []
    let imageBudget = 24
    for (const node of page) {
      const { images, ...rest } = node
      const output = {
        ...rest,
        ...(node.timeMs === undefined ? {} : { time: formatLocalIso(node.timeMs) }),
      }
      if (Array.isArray(images) && images.length > 0) {
        const publicImages = []
        for (const image of images) {
          if (imageBudget <= 0) {
            publicImages.push({ name: image.name ?? '图片', status: 'skipped', error: 'per-call forward image download limit (24) reached' })
            continue
          }
          imageBudget -= 1
          publicImages.push(await this.#downloadForwardImage(image, input.signal))
        }
        output.images = publicImages
      }
      publicNodes.push(output)
    }
    const layerCounts = new Map()
    for (const node of expanded.nodes) layerCounts.set(node.depth, (layerCounts.get(node.depth) ?? 0) + 1)
    const layers = [...layerCounts.entries()].sort((left, right) => left[0] - right[0]).map(([depth, nodes]) => ({ depth, nodes }))
    const hasMore = offset + publicNodes.length < expanded.totalNodes
    return compact({
      ok: true,
      forwardId,
      via,
      rootSource,
      ...(chatKey === undefined ? {} : { chat: chatKey }),
      ...(messageId === undefined ? {} : { messageId }),
      rootNodeCount: rootMessages.length,
      totalNodes: expanded.totalNodes,
      returned: publicNodes.length,
      limit,
      offset,
      hasMore,
      nextOffset: hasMore ? offset + publicNodes.length : undefined,
      layers,
      truncated: expanded.truncated,
      truncationReason: expanded.truncationReason,
      incompleteForwards: expanded.incompleteForwards > 0 ? expanded.incompleteForwards : undefined,
      note: limit === 0 ? 'limit=0 returns only the summary/layer counts; call again with limit/offset to page through nodes' : undefined,
      nodes: publicNodes,
    })
  }

  /**
   * Search images through DeepSeek's Search API using DSH's DeepSeek
   * authorization. This bypasses the DSH web_search contract (which currently
   * has no image fields) without reading or changing any credential or model
   * route: ctx.deepseekAuth releases the headers for this single request.
   *
   * @param {{ mode?: string, query?: string, imagePath?: string, imageUrl?: string,
   *   region?: unknown, count?: number, downloadImages?: boolean,
   *   agent?: any, signal?: AbortSignal }} input
   */
  async imageSearch(input = {}) {
    const deepseekAuth = lookupService(this.ctx, 'deepseekAuth')
    if (deepseekAuth === undefined || deepseekAuth === null || typeof deepseekAuth.authorize !== 'function') {
      throw new Error('DeepSeek image search is unavailable: this DSH profile has no deepseekAuth service. No request was sent.')
    }
    const rawPath = typeof input.imagePath === 'string' ? input.imagePath.trim() : ''
    const rawUrl = typeof input.imageUrl === 'string' ? input.imageUrl.trim() : ''
    if (rawPath.length > 0 && rawUrl.length > 0) throw new Error('provide only one of image_path or image_url')
    const mode = resolveImageSearchMode({ mode: input.mode, hasImage: rawPath.length > 0 || rawUrl.length > 0 })
    let imageBase64
    if (rawPath.length > 0) {
      const cwd = this.currentDirectory(input.agent)
      const absolute = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath)
      let stat
      try {
        stat = await fs.stat(absolute)
      } catch (error) {
        throw new Error(`image_path is not accessible: ${String(error?.message ?? error)}`)
      }
      if (!stat.isFile()) throw new Error('image_path must be a regular image file')
      if (stat.size <= 0) throw new Error('image_path is empty')
      if (stat.size > 32 * 1024 * 1024) throw new Error('image_path is larger than 32 MiB (DeepSeek image search limit)')
      const bytes = await fs.readFile(absolute)
      if (sniffImageType(bytes) === undefined) {
        throw new Error('image_path must be JPEG, PNG, GIF or WebP (detected from the file bytes)')
      }
      imageBase64 = bytes.toString('base64')
    }
    let route
    try {
      route = input.agent?.model?.current?.()?.provider
      if (typeof route !== 'string' || route.length === 0) {
        route = lookupService(this.ctx, 'agents')?.currentInitiator?.()?.session?.requestContext?.()?.provider
      }
    } catch { /* route is optional; auto billing falls back to API key then account */ }
    const response = await fetchDeepSeekImageSearch({
      deepseekAuth,
      ...(typeof route === 'string' && route.length > 0 ? { route } : {}),
      signal: input.signal,
      fetchImpl: this.fetchImpl ?? globalThis.fetch,
      input: {
        mode,
        query: input.query,
        count: input.count,
        ...(imageBase64 === undefined ? {} : { imageBase64 }),
        ...(rawUrl.length === 0 ? {} : { imageUrl: rawUrl }),
        ...(input.region === undefined ? {} : { region: input.region }),
      },
    })
    const downloadImages = input.downloadImages !== false
    const results = []
    for (let index = 0; index < response.results.length; index++) {
      const row = response.results[index]
      const image = {}
      const alt = clipUtf8(row.image.alt ?? '', 320, '…')
      if (alt.length > 0) image.alt = alt
      if (typeof row.image.url === 'string' && row.image.url.length > 0) image.url = row.image.url
      if (downloadImages) {
        let saved
        let lastAttempt
        for (const candidate of new Set([row.image.url, row.image.thumbnailUrl, row.image.originUrl])) {
          if (typeof candidate !== 'string' || candidate.length === 0) continue
          const attempt = await this.#downloadForwardImage({
            name: row.image.alt || row.title || `image-${index + 1}`,
            url: candidate,
          }, input.signal)
          lastAttempt = attempt
          if (attempt.status === 'downloaded') {
            saved = attempt
            break
          }
        }
        if (saved !== undefined) {
          image.path = saved.path
          image.mime = saved.mime
          image.bytes = saved.bytes
          image.downloadStatus = 'downloaded'
          if (saved.cached === true) image.cached = true
        } else {
          image.downloadStatus = lastAttempt?.status ?? 'unavailable'
          image.downloadError = lastAttempt?.error ?? 'no downloadable image URL was returned'
        }
      }
      const summary = clipUtf8(row.summary ?? row.snippet ?? '', 1200, '…')
      const source = {
        url: row.pageUrl,
        ...(row.siteName === undefined ? {} : { name: row.siteName }),
        ...(row.date === undefined ? {} : { date: row.date }),
        ...(row.authority === undefined ? {} : { authority: row.authority }),
      }
      results.push(compact({
        rank: index + 1,
        title: clipUtf8(row.title || 'Untitled', 320, '…'),
        ...(summary.length > 0 ? { summary } : {}),
        source,
        image,
        ...(row.rerankScore === undefined ? {} : { score: row.rerankScore }),
      }))
    }
    return {
      ok: true,
      mode: response.type,
      requestedCount: response.count,
      returned: results.length,
      ...(downloadImages ? {} : { downloadImages: false }),
      results,
    }
  }

  // -------------------------------------------------------------------------
  // Embedding ecosystem (delegates; implementations live in the services)
  // -------------------------------------------------------------------------

  /** Current effective sticker directory (follows the live stickerDir setting). */
  stickerRoot() { return this.stickerService.stickerRoot() }

  /** Queue a sticker-cache relocation after a live stickerDir setting change. */
  scheduleStickerRelocation() { return this.stickerService.scheduleStickerRelocation() }

  /** Move the existing sticker cache when the live stickerDir setting changed. */
  async relocateStickerCacheIfNeeded() { return await this.stickerService.relocateStickerCacheIfNeeded() }

  /** @param {{ query?: string, limit?: number }} [options] */
  async stickerList(options = {}) { return await this.stickerService.stickerList(options) }

  /**
   * Save an image from a QQ attachment or a local image path into the sticker
   * cache with a safe, human-readable name.
   *
   * @param {{ attachmentId?: string, path?: string, name?: string, agent?: any, signal?: AbortSignal }} input
   */
  async stickerSave(input = {}) { return await this.stickerService.stickerSave(input) }

  /** @param {string} spec */
  async stickerRemove(spec) { return await this.stickerService.stickerRemove(spec) }

  /**
   * Resolve the local model, Python and vector-cache locations. Defaults point
   * at the E drive so installing the QQ runtime never puts a multimodal model
   * or its cache under the DSH home on C.
   */
  getStickerEmbeddingPaths() { return this.embeddingService.getStickerEmbeddingPaths() }

  /**
   * One resident Python/Qwen worker shared by sticker image search and the
   * text-side pre-send memory recall. Keeping one instance is what avoids a
   * second 4 GB model load.
   */
  getStickerEmbeddingWorker() { return this.embeddingService.getStickerEmbeddingWorker() }

  /** Remote embedding API settings from the live config (or `{configured:false, reason}`). */
  getApiEmbeddingSettings() { return this.embeddingService.getApiEmbeddingSettings() }

  /** Current embedding provider cache identity (API key or local model dir). */
  getEmbeddingProviderKey() { return this.embeddingService.getEmbeddingProviderKey() }

  /** Shared ApiEmbedder instance for the multimodal paths, or undefined when the API is incomplete. */
  getApiMultimodalEmbedder() { return this.embeddingService.getApiMultimodalEmbedder() }

  /**
   * Unified text embedder selection (qq_memory, history archive): remote API
   * when fully configured, else local ONNX. Incomplete config fails open.
   * @returns {{ embedder: any, provider: 'api' | 'local', modelDir: string, key: string }}
   */
  resolveTextEmbedder() { return this.embeddingService.resolveTextEmbedder() }

  /**
   * Unified multimodal embedder selection (sticker search, meme gallery,
   * send-recall VL text tower): remote API when fully configured, else the
   * resident local Python/Qwen worker.
   * @returns {{ embedder: any, provider: 'api' | 'local', modelDir: string, modelId: string | undefined, key: string }}
   */
  resolveMultimodalEmbedder() { return this.embeddingService.resolveMultimodalEmbedder() }

  /** Resolved local memory embedding model directory (text index fallback). */
  getMemoryEmbeddingModelDir() { return this.memoryService.memoryEmbeddingModelDir() }

  /** Sticker semantic index over the shared embedding worker; implementation lives in StickerService. */
  getStickerSemanticIndex() { return this.stickerService.getStickerSemanticIndex() }

  /**
   * Search the cached stickers by meaning or pictured gesture. This only
   * returns candidates; it never sends a message or changes the cache.
   *
   * @param {{ query?: string, limit?: number, minScore?: number, signal?: AbortSignal }} [input]
   */
  async stickerSearch(input = {}) { return await this.stickerService.stickerSearch(input) }

  /** Load the sticker vector index and make the local model worker resident. */
  async warmStickerSemanticIndex() { return await this.stickerService.warmStickerSemanticIndex() }

  /** Send-recall VL store over the shared embedding worker; implementation lives in EmbeddingService. */
  getSendRecallVlStore() { return this.embeddingService.getSendRecallVlStore() }

  /**
   * Build/load the separate 2048-dimensional MEMORY.md + slang indexes for
   * pre-send recall. This uses the shared resident worker but never touches
   * memory-semantic-index.json or slang-semantic-index.json (the manual BGE
   * indexes). Called only from the background prewarm task.
   */
  async warmSendRecallVlStore() { return await this.embeddingService.warmSendRecallVlStore() }

  /** Independent per-chat meme gallery; implementation lives in MemeService. */
  getMemeGallery() { return this.memeService.getMemeGallery() }

  /** Load the separate meme gallery metadata/vectors during background prewarm. */
  async warmMemeGallery() { return await this.memeService.warmMemeGallery() }

  /**
   * Queue the independent meme-gallery capture for one accepted QQ message.
   * Only image rows are downloaded for this hook; usual addressed/ambient
   * media download semantics are unchanged for other callers. Text-only
   * messages still update the after-context of recent images in that chat.
   */
  scheduleMemeGalleryIngest(record, previousHistory) { return this.memeService.scheduleMemeGalleryIngest(record, previousHistory) }

  /**
   * Fire-and-forget background prewarm for the sticker embedding worker.
   * This is safe to call more than once: the in-flight promise is reused. It
   * never throws and never delays runtime start. If the feature is disabled
   * or the runtime is stopping, no worker or index is created.
   */
  startStickerSemanticPrewarm() { return this.embeddingService.startStickerSemanticPrewarm() }

  /** @param {string} spec */
  async readStickerForSend(spec) { return await this.stickerService.readStickerForSend(spec) }

  /** Current working directory of the calling supervisor session; implementation lives in WorkspaceService. */
  currentDirectory(agent) { return this.workspaceService.currentDirectory(agent) }

  // -------------------------------------------------------------------------
  // Editable workspace (delegates; implementations live in WorkspaceService)
  // -------------------------------------------------------------------------

  /**
   * Contents of the settings-page workspace panel: the current root, the
   * special file names and a bounded recursive text-file listing.
   */
  async workspaceState() { return await this.workspaceService.workspaceState() }

  /** @param {unknown} relativePath */
  async workspaceReadFile(relativePath) { return await this.workspaceService.workspaceReadFile(relativePath) }

  /**
   * Save one text file from the workspace panel. Ordinary files are written
   * directly; the live memory file immediately refreshes the prompt cache; the
   * persona mirror writes its text back to the active persona slot and stays a
   * mirror. All three paths use the same revision check.
   *
   * @param {{ path?: unknown, content?: unknown, expectedRevision?: unknown }} input
   */
  async workspaceWriteFile(input = {}) { return await this.workspaceService.workspaceWriteFile(input) }

  /** Current supervisor workspace and session (read-only). */
  async workspaceStatus() { return await this.workspaceService.workspaceStatus() }

  /**
   * Read-only aggregate for the settings page's setup-status panel (the
   * owner-only GET /qq-supervisor/workspace/setup-status route). Every entry
   * is best-effort: a failing subsystem degrades to { error } or null and
   * never sinks the rest of the snapshot. Nothing here loads models, spawns
   * workers, scans the workspace recursively (workspaceStatus, not
   * workspaceState) or needs a QQ envelope (memeGallery/localDocs stay out;
   * their status methods require an owner chat context HTTP cannot provide).
   */
  async setupStatus() {
    const attempt = async read => {
      try {
        return await read()
      } catch (error) {
        return { error: String(error?.message ?? error) }
      }
    }
    // liveFields is derived from the Config schema itself so the client's
    // edit gating always matches what actually applies without a reload.
    const liveFields = await attempt(() => Object.entries(Config.dict)
      .filter(([, node]) => node?.meta?.volatile === true)
      .map(([key]) => key))
    const onebot = await attempt(() => this.client?.state ?? null)
    const backlog = await attempt(() => this.backlog())
    const workspace = await attempt(() => this.workspaceStatus())
    const persona = await attempt(() => {
      const active = this.effectivePersona()
      return { id: active.id, name: active.name, custom: active.custom }
    })
    const worker = await attempt(() => ({
      prewarmRunning: this.stickerSemanticPrewarm !== undefined,
      workerCreated: this.stickerEmbeddingWorker !== undefined,
      indexCreated: this.stickerSemantic !== undefined,
    }))
    const archive = await attempt(() => this.historyStore?.archiveStats?.() ?? null)
    const historySemantic = await attempt(() => this.historySemanticStatus())
    const memory = await attempt(() => this.memorySearchStatus())
    const memeGallery = await attempt(() => ({ created: this.memeGallery !== undefined }))
    const sessionId = await attempt(() => this.sessionId ?? null)
    const reloadGuard = await attempt(() => ({
      installed: this.offSelfReloadGuard !== undefined,
      paused: this.reloadPaused === true,
    }))
    const notifierInstalled = await attempt(() => this.sessionCompletionNotifier !== undefined)
    return compact({
      liveFields,
      onebot,
      clientInitError: this.clientInitError,
      sessionInitError: this.sessionInitError,
      backlog,
      workspace,
      persona,
      worker,
      archive,
      historySemantic,
      memory,
      memeGallery,
      sessionId,
      reloadGuard,
      notifierInstalled,
    })
  }

  /**
   * Create a genuinely new, independent DSH workspace for the supervisor.
   *
   * This intentionally does not touch the supervisor's current workspace,
   * session, memory files or QQ routing. DSH identifies a workspace by its
   * canonical directory, so an already-registered directory is rejected
   * instead of being silently reused, renamed or replaced.
   * @param {unknown} target
   * @param {unknown} title
   */
  async createWorkspace(target, title) { return await this.workspaceService.createWorkspace(target, title) }

  /**
   * Move the supervisor workspace from the settings page. Files use the same
   * migration as qq_cd, but the DSH workspace binding cannot move with
   * workingDirectory.set: Workspace accounting validates a session's immutable
   * stored header cwd. Create and activate a fresh supervisor session in the
   * new root so subsequent QQ messages land there, and leave the previous
   * session (and its history) in the old workspace.
   * @param {unknown} target
   */
  async relocateWorkspaceFromSettings(target) { return await this.workspaceService.relocateWorkspaceFromSettings(target) }

  // -------------------------------------------------------------------------
  // QQ attachments and remote history
  // -------------------------------------------------------------------------

  /** Attachment metadata persistence bridge for handleOneBotEvent; delegates to the attachments service. */
  async rememberAttachments(record) { return await this.attachmentsService.rememberAttachments(record) }

  /** Record attachment download bridge for handleOneBotEvent; delegates to the attachments service. */
  async downloadRecordAttachments(record) { return await this.attachmentsService.downloadRecordAttachments(record) }

  /** Public bridge for the meme service and attachment callers; implementation lives in AttachmentsService. */
  async downloadMediaRow(row, signal) { return await this.attachmentsService.downloadMediaRow(row, signal) }

  /** Tool-facing download by attachment id; implementation lives in AttachmentsService. */
  async downloadAttachments(ids, signal) { return await this.attachmentsService.downloadAttachments(ids, signal) }

  /** NapCat server-side history fetch; implementation lives in AttachmentsService. */
  async fetchRemoteHistory(chatKey, options = {}) { return await this.attachmentsService.fetchRemoteHistory(chatKey, options) }

  /** Owner-only group-invite acceptance; implementation lives in GroupAdminService. */
  async acceptGroupInvite(input = {}) { return await this.groupAdminService.acceptGroupInvite(input) }

  /** Auto-accept bridge for handleOneBotEvent; delegates to the group-admin service. */
  async acceptGroupInviteNow(input = {}) { return await this.groupAdminService.acceptGroupInviteNow(input) }

  /** Owner-only QQ group administration; implementation lives in GroupAdminService. */
  async groupAdmin(input = {}) { return await this.groupAdminService.groupAdmin(input) }

  /** Owner-only recall shared by qq_chat and qq_group_admin; implementation lives in GroupAdminService. */
  async recallMessage(input = {}) { return await this.groupAdminService.recallMessage(input) }

  /** Message-belongs/self lookup bridge for reactToMessage; delegates to the group-admin service. */
  async recallMessageInfo(address, chat, messageId) { return await this.groupAdminService.recallMessageInfo(address, chat, messageId) }

  // -------------------------------------------------------------------------
  // Emoji reactions (delegates; implementation lives in ReactionsService)
  // -------------------------------------------------------------------------

  /** Group reaction notice bridge for handleOneBotEvent; delegates to the reactions service. */
  async handleGroupReactionNotice(event) { return await this.reactionsService.handleGroupReactionNotice(event) }

  /** Wake-time reaction sync bridge for handleOneBotEvent; delegates to the reactions service. */
  async syncRecentReactionsForInbound(record) { return await this.reactionsService.syncRecentReactionsForInbound(record) }

  /** Pending reaction snapshots bridge for envelopes/digest; delegates to the reactions service. */
  async pendingReactionsForChats(chatKeys) { return await this.reactionsService.pendingReactionsForChats(chatKeys) }

  /** Mark shown reaction rows delivered bridge; delegates to the reactions service. */
  async markReactionRowsDelivered(rows) { return await this.reactionsService.markReactionRowsDelivered(rows) }

  /** Call a read-only contact action through the connected OneBot link. */
  async #callOneBotContacts(action, params) {
    if (this.client === undefined || this.client.ready !== true) {
      throw new Error('OneBot is not connected; QQ contacts are unavailable')
    }
    return await this.client.call(action, params, {
      timeoutMs: Math.max(this.config.actionTimeoutMs ?? 15_000, 30_000),
    })
  }

  /**
   * Read-only friends/groups/group-member lookup from OneBot/NapCat. Results
   * are normalized and paginated locally, and only identifying fields leave
   * the plugin (no phone/email/birthday/age profile details).
   *
   * @param {'friends' | 'groups' | 'group_members'} action
   * @param {{ group?: string, query?: string, limit?: number, offset?: number }} [options]
   */
  async fetchContacts(action, options = {}) {
    if (action !== 'friends' && action !== 'groups' && action !== 'group_members') {
      throw new Error('action must be friends, groups or group_members')
    }
    const limit = Number.isSafeInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, 500) : 100
    const offset = Number.isSafeInteger(options.offset) && options.offset >= 0 ? options.offset : 0
    const query = typeof options.query === 'string' ? options.query.trim() : ''

    if (action === 'friends') {
      const data = await this.#callOneBotContacts('get_friend_list', {})
      if (!Array.isArray(data)) throw new Error('OneBot get_friend_list returned an unexpected response')
      const filtered = filterContacts(normalizeFriends(data), query, ['userId', 'nickname', 'remark'])
      const page = paginateContacts(filtered, { limit, offset })
      return {
        action,
        ...(query.length === 0 ? {} : { query }),
        total: page.total,
        offset: page.offset,
        limit: page.limit,
        hasMore: page.hasMore,
        friends: page.items,
      }
    }

    if (action === 'groups') {
      const data = await this.#callOneBotContacts('get_group_list', {})
      if (!Array.isArray(data)) throw new Error('OneBot get_group_list returned an unexpected response')
      const filtered = filterContacts(normalizeGroups(data), query, ['groupId', 'groupName', 'groupRemark'])
      const page = paginateContacts(filtered, { limit, offset })
      return {
        action,
        ...(query.length === 0 ? {} : { query }),
        total: page.total,
        offset: page.offset,
        limit: page.limit,
        hasMore: page.hasMore,
        groups: page.items,
      }
    }

    const rawGroup = typeof options.group === 'string' || typeof options.group === 'number'
      ? String(options.group).trim()
      : ''
    if (rawGroup.length === 0) {
      throw new Error('group_members requires group (group number, group:<id>, or group name)')
    }
    const groupData = await this.#callOneBotContacts('get_group_list', {})
    if (!Array.isArray(groupData)) throw new Error('OneBot get_group_list returned an unexpected response')
    const groups = normalizeGroups(groupData)
    let group
    const numeric = /^(?:group:)?(\d+)$/i.exec(rawGroup)
    if (numeric !== null) {
      group = groups.find(entry => entry.groupId === numeric[1]) ?? { groupId: numeric[1] }
    } else {
      const needle = rawGroup.toLowerCase()
      const exact = groups.filter(entry =>
        [entry.groupName, entry.groupRemark].some(name => typeof name === 'string' && name.length > 0 && name.toLowerCase() === needle))
      const candidates = exact.length > 0
        ? exact
        : groups.filter(entry =>
          [entry.groupName, entry.groupRemark].some(name => typeof name === 'string' && name.length > 0 && name.toLowerCase().includes(needle)))
      if (candidates.length === 0) {
        throw new Error(`no QQ group matched "${rawGroup}"; call qq_contacts action groups first`)
      }
      if (candidates.length > 1) {
        const names = candidates.slice(0, 10).map(entry => `${entry.groupId} (${entry.groupName ?? 'unnamed'})`).join(', ')
        throw new Error(`QQ group "${rawGroup}" is ambiguous; use one of: ${names}`)
      }
      group = candidates[0]
    }
    const memberData = await this.#callOneBotContacts('get_group_member_list', { group_id: Number(group.groupId) })
    if (!Array.isArray(memberData)) throw new Error('OneBot get_group_member_list returned an unexpected response')
    const filtered = filterContacts(normalizeGroupMembers(memberData), query, ['userId', 'nickname', 'card', 'role', 'title'])
    const page = paginateContacts(filtered, { limit, offset })
    return {
      action,
      group: compact({
        groupId: group.groupId,
        groupName: group.groupName,
        groupRemark: group.groupRemark,
      }),
      ...(query.length === 0 ? {} : { query }),
      total: page.total,
      offset: page.offset,
      limit: page.limit,
      hasMore: page.hasMore,
      members: page.items,
    }
  }

  /**
   * Resolve a friend or group member by display name. Ambiguous names are
   * rejected with a short candidate list; the caller must use an explicit QQ
   * number for those. No sensitive profile fields are returned.
   *
   * @param {string} name
   * @param {string} [group]
   */
  async #resolveAvatarContact(name, group) {
    const needle = name.trim().toLowerCase()
    const hasGroup = typeof group === 'string' && group.trim().length > 0
    if (hasGroup) {
      const result = await this.fetchContacts('group_members', { group, query: name, limit: 20, offset: 0 })
      const rows = Array.isArray(result.members) ? result.members : []
      const exact = rows.filter(row =>
        [row.nickname, row.card].some(value => typeof value === 'string' && value.trim().toLowerCase() === needle))
      const chosen = exact.length === 1 ? exact[0] : (result.total === 1 && rows.length === 1 ? rows[0] : undefined)
      if (chosen !== undefined) {
        return {
          qq: chosen.userId,
          matchedName: chosen.card || chosen.nickname || name,
          ...(result.group === undefined ? {} : { group: result.group }),
        }
      }
      const candidates = (exact.length > 1 ? exact : rows).slice(0, 10)
        .map(row => `${row.userId} (${row.card || row.nickname || 'unnamed'})`)
        .join(', ')
      if (candidates.length === 0) {
        throw new Error(`no group member matched "${name}" in the specified group`)
      }
      throw new Error(`group member "${name}" is ambiguous; use a QQ number or one of: ${candidates}`)
    }
    const result = await this.fetchContacts('friends', { query: name, limit: 20, offset: 0 })
    const rows = Array.isArray(result.friends) ? result.friends : []
    const exact = rows.filter(row =>
      [row.nickname, row.remark].some(value => typeof value === 'string' && value.trim().toLowerCase() === needle))
    const chosen = exact.length === 1 ? exact[0] : (result.total === 1 && rows.length === 1 ? rows[0] : undefined)
    if (chosen !== undefined) {
      return { qq: chosen.userId, matchedName: chosen.remark || chosen.nickname || name }
    }
    const candidates = (exact.length > 1 ? exact : rows).slice(0, 10)
      .map(row => `${row.userId} (${row.remark || row.nickname || 'unnamed'})`)
      .join(', ')
    if (candidates.length === 0) {
      throw new Error(`no friend matched "${name}"; for a group member pass group as well, or use qq_contacts first`)
    }
    throw new Error(`friend "${name}" is ambiguous; use a QQ number or one of: ${candidates}`)
  }

  /**
   * Download a QQ avatar into the plugin's media cache. The saved extension and
   * MIME type come from the actual bytes, so the returned path can be passed to
   * read_image directly. The target is permission-checked against the current
   * delivered QQ envelope (see resolveAvatarTarget).
   *
   * @param {{ qq?: unknown, name?: unknown, group?: unknown, size?: unknown }} [options]
   * @param {AbortSignal | undefined} [signal]
   */
  async fetchQQAvatar(options = {}, signal) {
    const rawName = options.name === undefined || options.name === null ? undefined : String(options.name).trim()
    if (rawName !== undefined && rawName.length === 0) throw new Error('name must not be empty')
    if (rawName !== undefined && options.qq !== undefined && options.qq !== null) {
      throw new Error('provide either qq or name, not both')
    }
    if (rawName === undefined && options.group !== undefined && options.group !== null && String(options.group).trim().length > 0) {
      throw new Error('group is only used together with name')
    }
    let requested = options.qq
    let resolved
    if (rawName !== undefined) {
      const group = options.group === undefined || options.group === null ? undefined : String(options.group).trim()
      resolved = await this.#resolveAvatarContact(rawName, group)
      requested = resolved.qq
    }
    const target = resolveAvatarTarget({
      requested,
      selfId: this.client?.selfId,
      requestText: this.currentInboundText,
    })
    const size = normalizeAvatarSize(options.size)
    const url = avatarUrl(target.qq, size)
    let bytes
    try {
      bytes = await readMediaSource(url, {
        maxBytes: Math.min(this.config.mediaMaxBytes, 8 * 1024 * 1024),
        timeoutMs: this.config.mediaTimeoutMs,
        signal,
        ...(this.fetchImpl === undefined ? {} : { fetchImpl: this.fetchImpl }),
      })
    } catch (error) {
      throw new Error(`could not download QQ avatar for ${target.qq}: ${String(error?.message ?? error)}`)
    }
    let saved
    try {
      saved = await saveMediaBytes(this.mediaRoot, {
        kind: 'image',
        name: `avatar-${target.qq}-${size}.jpg`,
        bytes,
      })
    } catch (error) {
      throw new Error(`QQ avatar for ${target.qq} is not a supported image: ${String(error?.message ?? error)}`)
    }
    const resolvedBy = resolved !== undefined
      ? (resolved.group === undefined ? 'friend' : 'group_member')
      : (target.selection === 'self' ? 'self' : 'qq')
    return compact({
      qq: target.qq,
      size,
      path: saved.path,
      kind: 'image',
      mime: saved.mime,
      ext: saved.ext,
      bytes: saved.bytes,
      cached: saved.cached,
      sourceUrl: url,
      resolvedBy,
      ...(resolved?.matchedName === undefined ? {} : { matchedName: resolved.matchedName }),
      ...(resolved?.group === undefined ? {} : { group: resolved.group }),
    })
  }

  /**
   * Change the supervisor session's working directory for DSH file/shell
   * tools. The plugin's MEMORY.md, PERSONA.md, media cache and sticker cache
   * automatically move with it. The new root is persisted for the next start.
   * The session itself keeps the workspace it was created in, because DSH
   * workspace accounting is keyed by the immutable stored header cwd; the
   * settings-page relocation creates a fresh session when a true workspace
   * switch is needed.
   * @param {any} agent
   * @param {string | undefined} target
   * @param {AbortSignal | undefined} signal
   */
  async changeWorkingDirectory(agent, target, signal) { return await this.workspaceService.changeWorkingDirectory(agent, target, signal) }

  // -------------------------------------------------------------------------
  // Outbound QQ sends (delegates; implementations live in QqSendService)
  // -------------------------------------------------------------------------

  /**
   * Tool-owned last-mile content finalizer for qq_chat. DSH replaces a
   * successful tool result with ABORTED when the caller turn is cancelled after
   * the tool body started. A QQ send may already have been confirmed by
   * OneBot at that point, so expose the durable receipt's actual delivery state
   * instead of leaving the model with only "tool call aborted". Must be total
   * and synchronous (DSH finalizeContent contract); all failures preserve the
   * framework's original content by returning undefined.
   *
   * @param {any} exec
   * @param {any} result
   */
  finalizeQqChatToolContent(exec, result) { return this.qqSendService.finalizeQqChatToolContent(exec, result) }

  /**
   * A confirmed non-sticker send/file/poke/recall advances the negative
   * combo. The first miss after a positive streak breaks it to 0; further
   * consecutive misses in that chat go -1, -2, ... . Sending any sticker
   * later restarts the positive combo at 1. Only successful actions reach
   * here, so failed/uncertain sends never change the combo.
   *
   * @returns {Promise<number|undefined>} the new signed count, for the receipt
   */
  advanceStickerComboMiss(chatKey, reason = 'other') { return this.qqSendService.advanceStickerComboMiss(chatKey, reason) }

  /**
   * @param {{ chat: string, text?: string, sticker?: string, replyTo?: string, at?: (string|number)[], callId?: string, signal?: AbortSignal, allowLong?: boolean }} input
   */
  async sendQQ(input) { return await this.qqSendService.sendQQ(input) }

  /**
   * Upload a local regular file into a QQ private chat or group file storage.
   * Private chats use upload_private_file and groups use upload_group_file.
   * A confirmed upload is archived as an isSelf message with a file attachment;
   * the upload is also remembered briefly so protocol-side echo events can be
   * recognized and ignored.
   *
   * @param {{ chat: string, file: string, name?: string, agent?: any, callId?: string }} input
   */
  async sendFile(input = {}) { return await this.qqSendService.sendFile(input) }

  /**
   * True when an inbound message is just a protocol-side echo of a file this
   * plugin recently uploaded. Prefer an exact file id; when an implementation
   * omits or changes the id, fall back to the same name/size in the same chat
   * during the short echo window.
   * @param {any} record
   */
  isOutboundFileEcho(record) { return this.qqSendService.isOutboundFileEcho(record) }

  /**
   * Send a NapCat OneBot extension poke. `send_poke` takes user_id and, for a
   * group poke, group_id. Pokes have no message id/receipt, so a transport
   * timeout is reported as uncertain rather than retried automatically.
   *
   * @param {{ chat: string, userId?: string | number }} input
   */
  async sendPoke(input = {}) { return await this.qqSendService.sendPoke(input) }

  /** Add/remove an emoji reaction on one message; implementation lives in ReactionsService. */
  async reactToMessage(input = {}) { return await this.reactionsService.reactToMessage(input) }

  /** Split outgoing text by maxMessageChars; implementation lives in QqSendService. */
  splitOutgoing(text) { return this.qqSendService.splitOutgoing(text) }

  // -------------------------------------------------------------------------
  // Persona helpers used by the prompt section, plugin settings and qq_persona
  // -------------------------------------------------------------------------

  /**
   * Effective persona from the live Config fields. Saves from the plugin
   * settings form and qq_persona edits are visible on the next model step.
   */
  effectivePersona() {
    const selected = this.config.personaPreset
    if (selected === 'custom') {
      return {
        id: 'custom',
        name: 'custom',
        text: typeof this.config.personaPrompt === 'string' ? this.config.personaPrompt : '',
        custom: true,
      }
    }
    const preset = findPersonaPreset(selected) ?? findPersonaPreset('default')
    const field = PERSONA_PROMPT_FIELDS[preset.id]
    const configured = field === undefined ? undefined : this.config[field]
    const text = typeof configured === 'string' && configured.trim().length > 0 ? configured : presetText(preset)
    return { id: preset.id, name: preset.name, text, custom: false }
  }

  /** Rendered as the agent-scope `deployment:persona-prefix` section. */
  personaPromptText() {
    const text = this.effectivePersona().text
    if (text.trim().length === 0) return ''
    return personaForPrompt(text, this.config.personaPromptMaxBytes)
  }

  /**
   * Keep PERSONA.md as a human-readable mirror of the settings-driven persona.
   * The Config fields are authoritative; this file is never read back as the
   * live prompt. lastMirrorText skips duplicate volatile-update notifications.
   */
  async syncPersonaMirror(force = false) {
    try {
      const source = this.effectivePersona().text.replace(/\r\n/g, '\n').trimEnd()
      const content = source.length === 0 ? '' : `${source}\n`
      if (!force && content === this.lastMirrorText) return
      if (Buffer.byteLength(content, 'utf8') > this.config.personaMaxBytes) {
        this.log('warn', 'effective persona exceeds personaMaxBytes; PERSONA.md mirror not updated')
        return
      }
      await replacePersona(this.workspaceRoot, this.config.personaFile, content, this.config.personaMaxBytes)
      this.lastMirrorText = content
    } catch (error) {
      this.log('warn', `persona mirror write failed: ${String(error?.message ?? error)}`)
    }
  }

  /**
   * Persist live persona fields through the official config editor. Volatile
   * fields update in place in the Loader; the plugin is not remounted.
   */
  updatePluginConfig(patch) { return this.#updatePluginConfig(patch) }

  async #updatePluginConfig(patch) {
    const editor = lookupService(this.ctx, 'configEditor')
    const entry = this.ctx.fiber?.entry
    if (editor === undefined || typeof editor.edit !== 'function' || entry === undefined) {
      throw new Error('persona settings cannot be saved: no config editor is available in this profile')
    }
    await editor.edit(entry, current => ({ ...current, ...patch }))
    await this.syncPersonaMirror()
  }

  async personaRead() {
    const active = this.effectivePersona()
    return {
      file: this.personaPath,
      bytes: Buffer.byteLength(active.text, 'utf8'),
      preset: active.id,
      content: clipUtf8(active.text.trim(), Math.max(this.config.personaMaxBytes, this.config.personaPromptMaxBytes)),
    }
  }

  async personaList() {
    return {
      file: this.personaPath,
      active: this.effectivePersona().id,
      presets: listPersonaPresets(),
    }
  }

  async personaReplace(text) {
    if (typeof text !== 'string') throw new Error('persona text must be a string')
    const bytes = Buffer.byteLength(text, 'utf8')
    if (bytes > this.config.personaMaxBytes) {
      throw new Error(`persona would be ${bytes} bytes, over the ${this.config.personaMaxBytes}-byte limit`)
    }
    await this.#updatePluginConfig({ personaPreset: 'custom', personaPrompt: text })
    return { file: this.personaPath, bytes, preset: 'custom' }
  }

  async personaAppend(text) {
    if (typeof text !== 'string') throw new Error('persona text must be a string')
    const before = this.effectivePersona().text
    const separator = before.length === 0 || before.endsWith('\n') ? '' : '\n'
    const after = `${before}${separator}${text.endsWith('\n') ? text : `${text}\n`}`
    const bytes = Buffer.byteLength(after, 'utf8')
    if (bytes > this.config.personaMaxBytes) {
      throw new Error(`persona would be ${bytes} bytes, over the ${this.config.personaMaxBytes}-byte limit`)
    }
    await this.#updatePluginConfig({ personaPreset: 'custom', personaPrompt: after })
    return { file: this.personaPath, bytes, added: bytes - Buffer.byteLength(before, 'utf8'), preset: 'custom' }
  }

  async personaUse(idOrName) {
    const preset = findPersonaPreset(idOrName)
    if (preset === undefined) throw new Error(`unknown persona preset: ${String(idOrName)}; use qq_persona list to see available ids`)
    await this.#updatePluginConfig({ personaPreset: preset.id })
    return { file: this.personaPath, preset: preset.id, name: preset.name, bytes: Buffer.byteLength(this.effectivePersona().text, 'utf8') }
  }

  async personaReset() {
    // Reset also restores the editable default slot to its built-in text;
    // otherwise a previous edit to that slot would survive the reset.
    await this.#updatePluginConfig({ personaPreset: 'default', [PERSONA_PROMPT_FIELDS.default]: DEFAULT_PERSONA })
    return { file: this.personaPath, preset: 'default', bytes: Buffer.byteLength(this.effectivePersona().text, 'utf8') }
  }

  // -------------------------------------------------------------------------
  // Memory and automatic recall (delegates; implementations live in the services)
  // -------------------------------------------------------------------------

  /** Reload the bounded MEMORY.md prompt cache; implementation lives in MemoryService. */
  async refreshMemory() { return await this.memoryService.refreshMemory() }

  /** qq_memory read bridge; implementation lives in MemoryService. */
  async memoryRead() { return await this.memoryService.memoryRead() }

  /** qq_memory append bridge; implementation lives in MemoryService. */
  async memoryAppend(text) { return await this.memoryService.memoryAppend(text) }

  /** qq_memory slang_append bridge; implementation lives in MemoryService. */
  async memorySlangAppend(text) { return await this.memoryService.memorySlangAppend(text) }

  /** qq_memory search bridge; implementation lives in MemoryService. */
  async memorySearch(input = {}) { return await this.memoryService.memorySearch(input) }

  /** qq_memory status bridge; implementation lives in MemoryService. */
  async memorySearchStatus() { return await this.memoryService.memorySearchStatus() }

  /** qq_memory reindex bridge; implementation lives in MemoryService. */
  async memoryReindex(input = {}) { return await this.memoryService.memoryReindex(input) }

  /** Combined history-index + automatic-recall status for operators/tests; implementation lives in MemoryService. */
  async historySemanticStatus() { return await this.memoryService.historySemanticStatus() }

  /** Local multi-source MEMORY.md/slang semantic store; implementation lives in MemoryService. */
  getMemorySearchStore() { return this.memoryService.getMemorySearchStore() }

  /** History semantic index over the local embedder; implementation lives in MemoryService. */
  getHistorySemanticIndex() { return this.memoryService.getHistorySemanticIndex() }

  /** Start the background history index and archive subscription; implementation lives in MemoryService. */
  async setupHistorySemanticIndex() { return await this.memoryService.setupHistorySemanticIndex() }

  /** Clamped automatic memory-recall settings; implementation lives in AutoRecallService. */
  autoMemoryRecallSettings() { return this.autoRecallService.autoMemoryRecallSettings() }

  /** Clamped automatic history-recall settings; implementation lives in AutoRecallService. */
  autoHistoryRecallSettings() { return this.autoRecallService.autoHistoryRecallSettings() }

  /** Clamped automatic meme-recall settings; implementation lives in AutoRecallService. */
  autoMemeRecallSettings() { return this.autoRecallService.autoMemeRecallSettings() }

  /** Per-wake automatic memory recall bridge for the inbox pump; implementation lives in AutoRecallService. */
  async autoMemoryRecallForItem(item) { return await this.autoRecallService.autoMemoryRecallForItem(item) }

  /** Per-wake automatic history recall bridge for the inbox pump; implementation lives in AutoRecallService. */
  async autoHistoryRecallForItem(item) { return await this.autoRecallService.autoHistoryRecallForItem(item) }

  /** Per-wake automatic meme recall bridge for the inbox pump; implementation lives in AutoRecallService. */
  async autoMemeRecallForItem(item) { return await this.autoRecallService.autoMemeRecallForItem(item) }

  /**
   * Register memory chunk keys that were injected into the current turn's
   * context by the automatic wake recall. The pre-send thought recall reads
   * this set to skip chunks already present in the same turn. Best-effort:
   * failures are swallowed so recall bookkeeping never blocks a prompt.
   * @param {any[]} hits
   */
  markRecalledMemoryHits(hits) {
    try {
      const set = this.recalledMemoryKeys instanceof Set ? this.recalledMemoryKeys : (this.recalledMemoryKeys = new Set())
      for (const hit of Array.isArray(hits) ? hits : []) {
        if (hit === null || typeof hit !== 'object') continue
        set.add(recallChunkKey(hit))
      }
    } catch { /* bookkeeping must never break recall */ }
  }

  /** Keys of memory chunks already injected in this turn; empty Set on failure. */
  getRecalledMemoryKeys() {
    try {
      return this.recalledMemoryKeys instanceof Set ? this.recalledMemoryKeys : new Set()
    } catch {
      return new Set()
    }
  }

  /** Forget which memory chunks were injected; called at every wake and on stop/reset. */
  clearRecalledMemoryKeys() {
    try {
      if (this.recalledMemoryKeys instanceof Set) this.recalledMemoryKeys.clear()
      else this.recalledMemoryKeys = new Set()
    } catch { /* ignore */ }
  }

  /**
   * Manual, current-chat-only image search over the independently stored QQ
   * meme gallery. Never sends a QQ message or changes the gallery.
   *
   * @param {{ query?: string, imagePath?: string, attachmentId?: string, limit?: number, minSimilarity?: number }} input
   */
  async memeSearch(input = {}) { return await this.memeService.memeSearch(input) }

  /** Current-chat gallery counts plus aggregate sizes; no other-chat content. */
  async memeGalleryStatus() { return await this.memeService.memeGalleryStatus() }

  #getLocalDocsStore() {
    const indexFile = path.join(path.dirname(this.config.historyFile), 'local-docs-index.json')
    const key = JSON.stringify({
      workspaceRoot: this.workspaceRoot,
      docsDir: this.config.localDocsDir,
      extraFiles: this.config.localDocsFiles,
      indexFile,
    })
    if (this.localDocsStore === undefined || this.localDocsStoreKey !== key) {
      this.localDocsStore = new LocalDocsIndex({
        indexFile,
        workspaceRoot: this.workspaceRoot,
        docsDir: this.config.localDocsDir,
        extraFiles: this.config.localDocsFiles,
      })
      this.localDocsStoreKey = key
    }
    return this.localDocsStore
  }

  /**
   * On-demand search over local notes. This never injects note content into
   * the prompt or memory; hits are returned only to the caller. The current
   * QQ envelope must be a direct owner message because the notes contain
   * historical chat material and are intentionally owner-only.
   *
   * @param {{ action?: string, query?: string, mode?: string, match?: string, source?: string,
   *   limit?: number, offset?: number }} input
   */
  async localDocs(input = {}) {
    if (!isOwnerDirectQqRequest(this.currentInboundText)) {
      const error = new Error(
        `permission denied: qq_local_docs is available only in the supervisor's own session and only for a direct owner private chat or owner-addressed QQ message (owner QQ ${OWNER_QQ})`,
      )
      error.code = 'LOCAL_DOCS_FORBIDDEN'
      throw error
    }
    const action = typeof input.action === 'string' ? input.action.trim() : ''
    const store = this.#getLocalDocsStore()
    switch (action) {
      case 'search':
        return { ok: true, action: 'search', ...(await store.search(input)) }
      case 'status':
        return { ok: true, action: 'status', ...(await store.status()) }
      case 'refresh':
        return { ok: true, action: 'refresh', ...(await store.refresh()) }
      default:
        throw new Error(`unknown qq_local_docs action: ${action}`)
    }
  }

  backlog() {
    return {
      inbox: this.domain?.table('inbox').get(INBOX_KEY)?.items?.length ?? 0,
      bufferedGroupMessages: this.domain?.table('buffer').get(BUFFER_KEY)?.items?.length ?? 0,
    }
  }
}
