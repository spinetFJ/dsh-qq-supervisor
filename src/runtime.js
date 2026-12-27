/**
 * The QQ supervisor runtime: owns the OneBot link, the single persistent
 * supervisor session, inbound buffering/delivery, outbound QQ sends and the
 * admin tool attachments. DSH services are used through ctx; no import from
 * @deepseek-ai/dsh-* runtime packages is needed.
 */

import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { OneBotClient } from './onebot/client.js'
import { normalizeMessageEvent, normalizePokeEvent } from './onebot/records.js'
import { buildDigestEnvelope, buildMessageEnvelope, selectDigestPrefix } from './lib/envelope.js'
import {
  mergeKnownReactionUsers,
  normalizeReactionSnapshot,
  normalizeReactionUsers,
  normalizeStoredReactions,
  resolveReactionEmoji,
} from './reactions.js'
import { buildGroupMentionBody, takeGroupMentionContext } from './group-mention-context.js'
import { parseChatKey } from './lib/keys.js'
import { passesAccess, resolveConfig } from './config.js'
import { readMediaSource, resolveMediaRoot, saveMediaBytes, sniffImageType } from './media.js'
import { moveDirectoryContents, moveFileSafely } from './fs-migrate.js'
import { listStickers, removeSticker, resolveSticker, saveSticker } from './stickers.js'
import { StickerEmbeddingWorker, StickerSemanticIndex } from './sticker-semantic.js'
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
import { ensureMemoryFile, appendMemory, appendMarkdownFile, readMemory, replaceMemory, memoryPath } from './memory.js'
import {
  DEFAULT_PERSONA,
  replacePersona,
  personaForPrompt,
  personaPath,
} from './persona.js'
import { PERSONA_PROMPT_FIELDS, findPersonaPreset, listPersonaPresets, presetText } from './personas.js'
import {
  WORKSPACE_EDIT_MAX_BYTES,
  assertWorkspaceRevision,
  listWorkspaceFiles,
  normalizeWorkspaceRelativePath,
  readWorkspaceFile,
  workspaceEditError,
  writeWorkspaceFile,
} from './workspace-editor.js'
import { WORKSPACE_ROUTE_PREFIX, createWorkspaceHandler } from './workspace-route.js'
import { buildTools, SUPERVISOR_NATIVE_TOOL_NAMES } from './tools/index.js'
import { buildPromptText } from './prompt.js'
import { ApprovalRelay } from './approval-relay.js'
import { clipUtf8, formatLocalIso, splitText } from './lib/text.js'
import { QQHistoryStore, authorizeHistoryChat, normalizeHistorySearch, resolveHistoryScope } from './history.js'
import { cuaDisabledDenial } from './computer-use.js'
import { authorizeFileSendTarget } from './file-send.js'
import {
  describeGroupInviteAutoResult,
  describeGroupInviteCard,
  isOwnerDirectQqRequest,
  parseGroupInviteCard,
} from './group-invite.js'
import {
  groupAdminError,
  groupRoleCanManage,
  normalizeAdminMember,
  normalizeAtAllRemain,
  normalizeGroupAdminInfo,
  normalizeGroupNotices,
  normalizeGroupShutList,
} from './group-admin.js'
import { LocalDocsIndex } from './local-docs.js'
import { getLocalMemoryEmbedder, MultiSourceMemorySearch } from './memory-search.js'
import { QwenTextEmbedder, sendRecallVlIndexPaths } from './send-recall-vl.js'
import { autoRecallQueriesForItem, formatAutoMemoryRecallBlock, parseAutoRecallMessages, selectAutoRecallHits } from './memory-auto-recall.js'
import { HistorySemanticIndex } from './history-semantic-index.js'
import { formatAutoHistoryRecallBlock, selectAutoHistoryHits } from './history-auto-recall.js'
import { MemeGallery, MEME_GALLERY_DEFAULT_DIR, extractMemeChatKeys, isMemeChatKey } from './meme-gallery.js'
import { formatAutoMemeRecallBlock, selectMemeRecallHits } from './meme-auto-recall.js'
import { installSupervisorSelfReloadGuard } from './safe-reload.js'
import { assertQqStyleSendAllowed } from './qq-style-gate.js'
import { reasoningTextFromMessage } from './send-semantic-query.js'
import { SendRecallService } from './send-recall.js'
import { SendRecallStream } from './send-recall-stream.js'
import { installQqCompactionGuard } from './compaction-persona.js'
import {
  installSupervisorToolSurfaceOverlay,
  slimSupervisorPromptAssembly,
} from './supervisor-surface.js'
import {
  expandForwardMessages,
  extractForwardMessages,
  forwardIdOfSegment,
  forwardSegmentsFromMessage,
} from './forward.js'
import { buildInterruptedOutboundContent, isAbortedQqChatOutbound } from './interrupted-send.js'
import { fetchDeepSeekImageSearch, resolveImageSearchMode } from './image-search.js'
import { OWNER_QQ } from './owner.js'
import {
  SessionCompletionNotifier,
  buildSessionCompletionNotice,
  completionFromEvents,
  isOrdinarySessionAgent,
} from './session-notifications.js'
import { attachSessionToWorkspace, ensureWorkspace, workspaceMainDirectory, workspaceTitleForPath } from './dsh/workspace.js'
import { lookupService } from './dsh/services.js'
import { DSH_EVENTS, subscribe } from './dsh/events.js'

const SEEN_LIMIT = 2000
const MEMORY_REFRESH_BYTES = 4 * 1024 * 1024
const SLANG_APPEND_MAX_BYTES = 1_048_576
const HISTORY_BACKFILL_LIMIT = 50
const HISTORY_BACKFILL_PAGES = 2
const HISTORY_BACKFILL_MAX_CHATS = 30
const HISTORY_BACKFILL_INTERVAL_MS = 6 * 60 * 60 * 1000
const OUTBOUND_FILE_ECHO_TTL_MS = 10 * 60 * 1000
const MAX_RECENT_OUTBOUND_FILES = 100
export const MISSING_SEND_REMINDER_TEXT = '系统提醒：上一轮没有成功调用发送 QQ 的工具（qq_chat send / send_file / send_poke），对方没有收到你的回复。如果本该在 QQ 回复，请现在补发；不需要的话忽略本条。'
export const QQ_PERSONA_PREFIX_ORDER = -2000
export const QQ_OPERATING_PROMPT_ORDER = 9000

function compact(value) {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined))
}

/** @param {unknown} value */
function positiveNumericId(value) {
  const text = typeof value === 'number' && Number.isSafeInteger(value)
    ? String(value)
    : typeof value === 'string' ? value.trim() : ''
  return /^[1-9]\d*$/.test(text) ? text : undefined
}

/** @param {unknown} value */
function recallMessageId(value) {
  const messageId = typeof value === 'number' && Number.isFinite(value)
    ? String(value)
    : typeof value === 'string' ? value.trim() : ''
  if (messageId.length === 0 || messageId.length > 128 || /[\u0000-\u001f\u007f]/.test(messageId)) {
    throw new Error('message_id is required')
  }
  return messageId
}

/** @param {unknown} value */
function groupInviteFlag(value) {
  const text = typeof value === 'number' && Number.isFinite(value)
    ? String(value)
    : typeof value === 'string' ? value.trim() : ''
  if (text.length === 0) throw new Error('flag is required (the invite msgseq or pending-request flag)')
  if (text.length > 1024 || /[\u0000-\u001f\u007f]/.test(text)) throw new Error('flag is invalid')
  return text
}

/** QQ message/forward ids are opaque: keep exact strings (64-bit ids lose precision as JS numbers). */
function opaqueQqId(value, label) {
  let text
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`${label} must be passed as an exact string (not a large JS number)`)
    }
    text = String(value)
  } else if (typeof value === 'string') {
    text = value.trim()
  } else {
    throw new Error(`${label} must be a non-empty string`)
  }
  if (text.length === 0 || text.length > 200 || /[\u0000-\u001f\u007f]/.test(text)) {
    throw new Error(`${label} is invalid`)
  }
  return text
}

/** The model sees attachment metadata without raw signed URLs or download ids. */
function publicAttachment(row) {
  return compact({
    id: row.id,
    kind: row.kind,
    name: row.name,
    size: row.size,
    path: row.path,
    status: row.status,
    error: row.error,
  })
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
    this.reactionRefreshes = new Map()
    this.reactionBackfillDone = new Set()
    this.groupNameRequests = new Map()
    this.lastPokeAt = new Map()
    this.recentOutboundFiles = []
    this.memoryText = ''
    this.workspaceRoot = this.config.cwd
    this.memoryPath = memoryPath(this.workspaceRoot, this.config.memoryFile)
    this.personaPath = personaPath(this.workspaceRoot, this.config.personaFile)
    this.mediaRoot = resolveMediaRoot(this.workspaceRoot, this.config.mediaDir)
    this.lastStickerRoot = this.stickerRoot()
    this.stickerMigration = Promise.resolve()
    this.stickerSemantic = undefined
    this.stickerSemanticKey = undefined
    this.stickerEmbeddingWorker = undefined
    this.stickerEmbeddingWorkerKey = undefined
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
    this.offSelfReloadGuard = undefined
    this.reloadPaused = false
    this.lastSelfReloadGuard = undefined
    this.trackedPrompts = new Map()
    this.qqTurnStates = new Map()
    this.currentQqTurn = undefined
    this.currentSupervisorStep = undefined
    this.currentStepReasoning = undefined
    this.styleTextStreak = new Map()
    this.stickerComboQueue = Promise.resolve()
    this.offAgentInboxClaimed = undefined
    this.offAgentInboxDiscarded = undefined
    this.offSessionEvent = undefined
    this.sendRecall = undefined
    this.sendRecallStream = undefined
    this.offCompactionGuard = undefined
  }

  log(level, ...args) {
    const logger = this.logger
    const fn = logger?.[level] ?? logger?.info
    if (typeof fn === 'function') {
      try { fn.call(logger, '[qq-supervisor]', ...args) } catch { /* logging must never break work */ }
    }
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
        const pending = agent?.inbox?.hasPending
        if (pending === true || (typeof pending === 'function' && pending.call(agent.inbox) === true)) return 'supervisor-queue-pending'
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
    await this.#prepareWorkspace()

    const meta = this.domain.table('meta').get(META_KEY) ?? startMeta
    this.sessionId = meta.supervisorSessionId
    this.tools = buildTools(this)
    this.installComputerUseGuard()
    await this.#setupHistorySemanticIndex()

    // Thought-side memory recall is split out of this runtime: the service
    // owns indexing/formatting/one-per-turn state, and the stream middleware
    // owns the llm/stream + deferred-step injection mechanics.
    this.sendRecall = new SendRecallService({
      getMemorySearchStore: () => this.#getSendRecallVlStore(),
      enabled: this.config.stickerEmbeddingEnabled !== false,
      timeoutMs: this.config.sendRecallTimeoutMs,
      memoryReasoningMinSimilarity: this.config.sendRecallMemoryReasoningMinSimilarity,
      memoryTextMinSimilarity: this.config.sendRecallMemoryTextMinSimilarity,
      slangReasoningMinSimilarity: this.config.sendRecallSlangReasoningMinSimilarity,
      slangTextMinSimilarity: this.config.sendRecallSlangTextMinSimilarity,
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

    this.offAgentCreated = subscribe(this.ctx, DSH_EVENTS.agentCreated, payload => this.#onAgentCreated(payload))
    this.offAgentDisposed = subscribe(this.ctx, DSH_EVENTS.agentDisposed, payload => this.#onAgentDisposed(payload))
    this.#installSessionCompletionNotifications()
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
      void this.syncPersonaMirror()
      this.#scheduleStickerRelocation()
    })

    this.relay.install()
    this.#installWorkspaceRoute()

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
      await this.#ensureSupervisor()
    } catch (error) {
      this.log('error', `could not initialize supervisor session: ${String(error?.message ?? error)}`)
      this.sessionInitError = String(error?.message ?? error)
    }

    this.installSelfReloadGuard()

    this.#armDigestTimer(this.config.digestIntervalMs)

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

  #installSessionCompletionNotifications() {
    if (this.config.sessionCompletionNotify !== true) return
    this.sessionCompletionNotifier = new SessionCompletionNotifier({
      quietMs: this.config.sessionCompletionQuietMs,
      getAgent: id => lookupService(this.ctx, 'agents')?.get?.(id),
      collect: agent => this.collectSessionCompletion(agent),
      notify: async completions => {
        const notice = buildSessionCompletionNotice(completions)
        if (notice.length > 0) await this.notifySupervisor(notice, 'immediate')
        },
        log: message => this.log('warn', message),
      })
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
        this.#maybeStartSelfCompaction(agent)
        return
      }
      if (this.sessionCompletionNotifier === undefined) return
    if (!isOrdinarySessionAgent(agent, { supervisorSessionId: this.sessionId })) return
    this.sessionCompletionNotifier.observe(agent, status)
  }

  #resetQqTurnTracking() {
    this.qqTurnStates.clear()
    this.trackedPrompts.clear()
    this.currentQqTurn = undefined
    this.currentSupervisorStep = undefined
    this.currentStepReasoning = undefined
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

  /**
   * Queue one manual compaction of the supervisor's own session. It runs via
   * the same agent-scoped `/compact` command that the DSH client uses, but
   * only after the current turn becomes idle. The tool call itself cannot
   * compact synchronously because manual compaction requires an idle agent.
   *
   * @param {string | undefined} sessionId
   */
  requestSelfCompaction(sessionId) {
    if (this.stopping) throw new Error('the QQ supervisor is stopping; compaction cannot be scheduled')
    if (sessionId !== undefined && sessionId !== null && String(sessionId) !== String(this.sessionId)) {
      throw new Error('compact is available only for the supervisor\'s own session; omit session_id or pass the current session id')
    }
    const target = String(this.sessionId ?? '')
    if (target.length === 0) throw new Error('the supervisor session is not initialized')
    if (this.selfCompactionTask !== undefined) {
      return { status: 'running', sessionId: target, message: 'a self-compaction is already running' }
    }
    if (this.selfCompactionPending) {
      return { status: 'already_scheduled', sessionId: target, when: 'after_current_turn', message: 'a self-compaction is already scheduled for the end of the current turn' }
    }
    const agents = lookupService(this.ctx, 'agents')
    const agent = agents?.get?.(this.sessionId)
    if (agent === undefined || agent === null) throw new Error('the live supervisor agent is unavailable; cannot schedule compaction')
    const access = this.#selfCompactionAccess(agent)
    if (!access.hasCommand && typeof access.compaction?.compactNow !== 'function') {
      const error = new Error('this supervisor session has no `/compact` command or manual compaction service available')
      error.code = 'COMPACTION_UNAVAILABLE'
      throw error
    }
    this.selfCompactionPending = true
    if (agent.status === 'idle') this.#maybeStartSelfCompaction(agent)
    return {
      status: 'scheduled',
      sessionId: target,
      when: 'after_current_turn',
      message: 'native /compact will run after this turn becomes idle; do not wait inside the current turn',
    }
  }

  /** @param {any} agent */
  #selfCompactionAccess(agent) {
    const commands = lookupService(this.ctx, 'commands')
    let commandAvailable = false
    try {
      commandAvailable = typeof commands?.execute === 'function'
        && (typeof commands.find !== 'function' || commands.find(agent, 'compact') !== undefined)
    } catch { /* the direct compaction service below is still usable */ }
    const compaction = (agent?.ctx ? lookupService(agent.ctx, 'compaction') : undefined) ?? lookupService(this.ctx, 'compaction')
    return {
      commands,
      hasCommand: commandAvailable,
      compaction,
    }
  }

  /** @param {any} agent */
  #maybeStartSelfCompaction(agent) {
    if (this.stopping || !this.selfCompactionPending || this.selfCompactionTask !== undefined) return
    if (String(agent?.id ?? '') !== String(this.sessionId ?? '')) return
    if (typeof this.backlog === 'function' && this.backlog().inbox > 0) return
    const task = this.#runSelfCompaction(agent)
    this.selfCompactionTask = task
    void task.finally(() => {
      if (this.selfCompactionTask === task) this.selfCompactionTask = undefined
    })
  }

  /** @param {any} agent */
  async #runSelfCompaction(agent) {
    const signal = this.abort?.signal ?? new AbortController().signal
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
      if (this.stopping) {
        this.selfCompactionPending = false
        this.#recordSelfCompaction('cancelled', {})
        return
      }
      this.selfCompactionPending = false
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
      if (busy && !this.stopping) {
        this.#recordSelfCompaction('busy', { text: message })
        this.log('info', 'self compaction deferred because the supervisor is busy or another compaction is active')
        return
      }
      this.selfCompactionPending = false
      const status = this.stopping || code === 'cancelled' ? 'cancelled' : 'failed'
      this.#recordSelfCompaction(status, {
        ...(message.length > 0 ? { text: clipUtf8(message, 800) } : {}),
        ...(code.length > 0 ? { errorCode: code } : {}),
      })
      if (status === 'failed') this.log('warn', `self compaction failed: ${clipUtf8(message, 800)}`)
    }
  }

  /** @param {any} execution */
  #settleSelfCompactionCommand(execution) {
    const commandId = execution?.commandId === undefined ? undefined : String(execution.commandId)
    const result = execution?.result
    const text = typeof result?.text === 'string' ? result.text : ''
    if (this.stopping) {
      this.selfCompactionPending = false
      this.#recordSelfCompaction('cancelled', { text, ...(commandId === undefined ? {} : { commandId }) })
      return
    }
    if (result?.kind === 'success') {
      this.selfCompactionPending = false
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
      this.log('info', `self compaction ${status}: ${clipUtf8(text || 'completed', 240)}`)
      return
    }
    if (/^Compaction is unavailable because/.test(text)) {
      this.#recordSelfCompaction('busy', {
        ...(text.length > 0 ? { text } : {}),
        ...(commandId === undefined ? {} : { commandId }),
      })
      this.log('info', 'self compaction deferred because the supervisor is busy or another compaction is active')
      return
    }
    this.selfCompactionPending = false
    const status = /^Compaction cancelled\.?$/.test(text) ? 'cancelled' : 'failed'
    this.#recordSelfCompaction(status, {
      ...(text.length > 0 ? { text } : {}),
      ...(commandId === undefined ? {} : { commandId }),
    })
    if (status === 'failed') this.log('warn', `self compaction failed: ${clipUtf8(text || 'unknown error', 800)}`)
  }

  #recordSelfCompaction(status, details) {
    const at = Date.now()
    this.lastSelfCompaction = {
      at,
      timeIso: formatLocalIso(at),
      status,
      ...details,
    }
  }

  /** @param {any} session */
  #sessionCompletionTitle(session) {
    try {
      const service = lookupService(this.ctx, 'sessionProjections')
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
      summaryMaxChars: this.config.sessionCompletionSummaryChars,
    }
    let completion = completionFromEvents(events, options)
    if ((completion === undefined || completion.summary.length === 0) && fromSeq > 0) {
      events = await session.readEvents()
      completion = completionFromEvents(events, options)
    }
    return completion
  }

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
  #installWorkspaceRoute() {
    const web = lookupService(this.ctx, 'webServer')
    if (web === undefined || typeof web.register !== 'function') return
    try {
      const dispose = web.register({
        kind: 'prefix',
        path: WORKSPACE_ROUTE_PREFIX,
        auth: 'required',
        handler: createWorkspaceHandler(this),
      })
      this.offWorkspaceRoute = typeof dispose === 'function' ? dispose : undefined
    } catch (error) {
      this.log('warn', `could not register the workspace settings route: ${String(error?.message ?? error)}`)
    }
  }

  /** Apply a new plugin workspace root without moving any files. */
  #applyWorkspaceRoot(root) {
    this.workspaceRoot = root
    this.memoryPath = memoryPath(root, this.config.memoryFile)
    this.personaPath = personaPath(root, this.config.personaFile)
    this.mediaRoot = resolveMediaRoot(root, this.config.mediaDir)
    this.lastStickerRoot = this.stickerRoot()
  }

  /**
   * A qq_cd migration persists the new root in meta. Use it on the next start
   * only while the configured cwd has not changed since the migration.
   */
  async restoreWorkspaceRoot(meta) {
    if (typeof meta?.workspaceCwd !== 'string' || meta.workspaceCwd.length === 0) return
    if (meta.workspaceConfigCwd !== this.config.cwd) return
    if (meta.workspaceCwd === this.workspaceRoot) return
    try {
      const info = await fs.stat(meta.workspaceCwd)
      if (!info.isDirectory()) return
    } catch (error) {
      this.log('warn', `saved supervisor workspace ${meta.workspaceCwd} is unavailable; using configured cwd: ${String(error?.message ?? error)}`)
      return
    }
    this.#applyWorkspaceRoot(meta.workspaceCwd)
  }

  async #prepareWorkspace() {
    try {
      await fs.mkdir(this.workspaceRoot, { recursive: true })
    } catch (error) {
      this.log('error', `cannot create supervisor workspace ${this.workspaceRoot}: ${String(error?.message ?? error)}`)
      throw error
    }
    try {
      await fs.mkdir(this.mediaRoot, { recursive: true })
    } catch (error) {
      this.log('warn', `cannot create media directory ${this.mediaRoot}: ${String(error?.message ?? error)}`)
    }
    try {
      await fs.mkdir(this.stickerRoot(), { recursive: true })
    } catch (error) {
      this.log('warn', `cannot create sticker directory ${this.stickerRoot()}: ${String(error?.message ?? error)}`)
    }
    await ensureMemoryFile(this.workspaceRoot, this.config.memoryFile)
    await this.syncPersonaMirror(true)
    await this.refreshMemory()
    try {
      await ensureWorkspace(lookupService(this.ctx, 'workspaceRegistry'), this.workspaceRoot)
    } catch (error) {
      this.log('warn', `workspace registration skipped: ${String(error?.message ?? error)}`)
    }
  }

  /**
   * Account the supervisor session in its Workspace so the DSH sidebar lists
   * it. sessionController.create({ cwd }) does not attach a session by itself;
   * only a create({ workspaceId }) request or an explicit attachSession does.
   * attachSession validates the stored cwd and is idempotent.
   */
  async #ensureWorkspaceMembership(sessionId) {
    return await attachSessionToWorkspace(lookupService(this.ctx, 'workspaceRegistry'), {
      cwd: this.workspaceRoot,
      sessionId,
      log: message => this.log('warn', message),
    })
  }

  // -------------------------------------------------------------------------
  // Supervisor session and per-agent tool attachment
  // -------------------------------------------------------------------------

  async #ensureSupervisor() {
    const meta = this.domain.table('meta').get(META_KEY) ?? { ...DEFAULT_META }
    let id = meta.supervisorSessionId
    if (typeof id === 'string' && id.length > 0) {
      this.sessionId = id
      const found = await this.ctx.sessionController.resolveAgent(id)
      if ('agent' in found) {
        this.#attachAgent(found.agent)
        this.sessionInitError = undefined
        await this.#ensureWorkspaceMembership(id)
        await this.#ensureToolVisibility(found.agent)
        return found.agent
      }
      const code = found?.error?.code
      if (code !== 'session/not-found') {
        throw new Error(`cannot resolve supervisor session ${id}: ${code ?? found?.error?.message ?? 'unknown error'}`)
      }
      // A session may have been archived; try to bring it back before giving up.
      const registry = lookupService(this.ctx, 'workspaceRegistry')
      if (registry?.archivedSessionIds?.includes?.(id)) {
        try {
          await registry.unarchiveSession(id)
          const retried = await this.ctx.sessionController.resolveAgent(id)
          if ('agent' in retried) {
            this.#attachAgent(retried.agent)
            this.sessionInitError = undefined
            await this.#ensureWorkspaceMembership(id)
            await this.#ensureToolVisibility(retried.agent)
            return retried.agent
          }
        } catch (error) {
          this.log('warn', `could not unarchive supervisor session ${id}: ${String(error?.message ?? error)}`)
        }
      }
      this.log('warn', `stored supervisor session ${id} no longer exists; creating a new one`)
    }

    return await this.#createSupervisorSession()
  }

  /**
   * Create a fresh supervisor session in the current workspace root and make
   * it the durable QQ target. DSH workspace membership is pinned to a
   * session's immutable stored header cwd, so a workspace switch must create a
   * session here rather than only calling workingDirectory.set on the old one.
   */
  async #createSupervisorSession() {
    const newId = randomUUID()
    const created = await this.ctx.sessionController.create({
      sessionId: newId,
      cwd: this.workspaceRoot,
      agentPreset: 'qq-supervisor',
    })
    const actual = String(created?.sessionId ?? newId)
    const found = await this.ctx.sessionController.resolveAgent(actual)
    if (!('agent' in found)) {
      throw new Error(`created supervisor session ${actual} but could not resolve it: ${found?.error?.code ?? 'unknown error'}`)
    }
    const agent = found.agent
    return await this.#adoptSupervisorAgent(agent)
  }

  /**
   * Make `agent` the durable QQ target after its header is already stored with
   * the current workspace root. Shared by blank-session creation and the
   * history-preserving fork used by a settings workspace move.
   */
  async #adoptSupervisorAgent(agent) {
    const actual = String(agent.id)
    await this.domain.table('meta').update(META_KEY, current => ({
      ...current,
      supervisorSessionId: actual,
      createdAt: current?.createdAt ?? Date.now(),
    }))
    if (String(this.sessionId ?? '') !== actual) this.#resetQqTurnTracking()
    this.sessionId = actual
    this.#attachAgent(agent)
    this.sessionInitError = undefined
    const attached = await this.#ensureWorkspaceMembership(actual)
    if (attached !== true && lookupService(this.ctx, 'workspaceRegistry') !== undefined) {
      this.log('warn', `supervisor session ${actual} was created but could not be attached to workspace ${this.workspaceRoot}`)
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
   * @param {string} sourceSessionId
   */
  async #forkSupervisorSession(sourceSessionId) {
    const query = lookupService(this.ctx, 'sessionQuery')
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
      const events = Array.isArray(observation.events) ? observation.events : []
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
        meta: { cwd: this.workspaceRoot, agentPreset: presetId },
      })
      let agentOptions
      const chosen = this.config.provider.length > 0 && this.config.model.length > 0
        ? { provider: this.config.provider, model: this.config.model }
        : lookupService(this.ctx, 'agentDefaultModel')?.currentSelection?.()
      if (typeof chosen?.provider === 'string' && typeof chosen?.model === 'string' && chosen.provider.length > 0 && chosen.model.length > 0) {
        agentOptions = {
          provider: chosen.provider,
          model: chosen.model,
          ...(chosen.reasoningEffort === undefined ? {} : { reasoningEffort: chosen.reasoningEffort }),
        }
      }
      let setup
      const composer = lookupService(this.ctx, 'sessionController')?.agents
      if (composer !== undefined && typeof composer.composeAgent === 'function') {
        const composition = await composer.composeAgent(presetId)
        setup = composition.setup
      } else {
        const presets = lookupService(this.ctx, 'agentPresets')
        if (presets !== undefined && typeof presets.resolve === 'function' && typeof presets.mount === 'function') {
          const resolved = await presets.resolve(presetId)
          setup = async (agentCtx) => { await presets.mount(agentCtx, resolved.id) }
        }
      }
      if (typeof this.ctx.agents?.createFromData !== 'function') {
        throw new Error('agents.createFromData is unavailable; cannot activate the copied history')
      }
      const handle = await this.ctx.agents.createFromData(data, {
        mode: 'create',
        ...(agentOptions === undefined ? {} : { agentOptions }),
        ...(setup === undefined ? {} : { setup }),
      })
      return await this.#adoptSupervisorAgent(handle.agent)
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
  async #archiveSupersededSupervisorSessions(previousSessionId) {
    const registry = lookupService(this.ctx, 'workspaceRegistry')
    if (registry === undefined || typeof registry.archiveSession !== 'function') return { archived: [], errors: [] }
    const archivedIds = new Set(Array.isArray(registry.archivedSessionIds) ? registry.archivedSessionIds : [])
    const candidates = new Set()
    if (typeof previousSessionId === 'string' && previousSessionId.length > 0) candidates.add(previousSessionId)
    const query = lookupService(this.ctx, 'sessionQuery')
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
        this.log('warn', `could not list old QQ supervisor sessions for archiving: ${String(error?.message ?? error)}`)
      }
    }
    candidates.delete(this.sessionId)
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
        this.log('warn', `could not archive old QQ supervisor session ${id}: ${String(error?.message ?? error)}`)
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
    const names = [...this.tools.map(tool => tool.name), ...SUPERVISOR_NATIVE_TOOL_NAMES]
      .filter(name => name !== 'read_image' || lookupService(this.ctx, 'attachments') !== undefined)
    const missing = () => {
      try {
        const visible = new Set(agent.ctx.tools.getAll(agent).map(tool => tool.name))
        return names.filter(name => !visible.has(name))
      } catch (error) {
        this.log('warn', `could not inspect supervisor tools: ${String(error?.message ?? error)}`)
        return []
      }
    }
    if (missing().length === 0) return
    if (agent.status === 'running') {
      this.log('warn', 'supervisor preset is stale for new tools but a turn is running; they will appear after a restart')
      return
    }
    const presets = lookupService(this.ctx, 'agentPresets')
    if (!presets || typeof presets.recompose !== 'function') return
    try {
      const dispose = this.attachments.get(agent)
      if (dispose !== undefined) {
        try { dispose() } catch { /* ignore */ }
        this.attachments.delete(agent)
      }
      await presets.recompose(agent.ctx, 'qq-supervisor')
      this.#attachAgent(agent)
      const still = missing()
      if (still.length > 0) {
        this.log('warn', `supervisor tools still hidden after preset rebind: ${still.join(', ')}`)
      } else {
        this.log('info', 'supervisor preset rebound to the current revision for its new tools')
      }
    } catch (error) {
      this.log('warn', `could not rebind supervisor preset for new tools: ${String(error?.message ?? error)}`)
    }
  }

  async #applySupervisorDefaults(agent) {
    const presets = lookupService(this.ctx, 'permissionPresets')
    if (presets && typeof presets.set === 'function') {
      try {
        const names = presets.names ?? (presets.catalog?.().options?.map?.(option => option.value) ?? [])
        if (names.includes('danger-full-access')) {
          presets.set(agent.session, 'danger-full-access')
          this.log('info', 'supervisor session permission preset set to danger-full-access')
        } else {
          this.log('warn', 'danger-full-access permission preset is not available; plugin_manager may require approval')
        }
      } catch (error) {
        this.log('warn', `could not set supervisor permission preset: ${String(error?.message ?? error)}`)
      }
    }
    await this.#applyConfiguredModel(agent)
    try {
      await this.ctx.sessionController.rename({ sessionId: String(agent.id), title: 'QQ 总控' })
    } catch (error) {
      this.log('warn', `could not rename supervisor session: ${String(error?.message ?? error)}`)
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
    if (this.config.provider.length === 0 || this.config.model.length === 0) return
    const selected = { provider: this.config.provider, model: this.config.model }
    try {
      const llm = lookupService(this.ctx, 'llm')
      if (typeof llm?.resolveCallConfig === 'function') await llm.resolveCallConfig(selected)
      if (typeof agent.model?.select !== 'function') throw new Error('agent has no model selector')
      agent.model.select(selected)
    } catch (error) {
      this.log('warn', `could not apply supervisor model ${selected.provider}/${selected.model}: ${String(error?.message ?? error)}`)
    }
  }

  #onAgentCreated(payload) {
    const agent = payload?.agent
    if (agent === undefined) return
    if (this.sessionId !== undefined && String(agent.id) === String(this.sessionId)) {
      this.#attachAgent(agent)
    }
  }

  #onAgentDisposed(payload) {
    const agent = payload?.agent
    if (agent === undefined) return
    if (this.sessionId !== undefined && String(agent.id) === String(this.sessionId)) {
      this.currentSupervisorStep = undefined
      this.currentStepReasoning = undefined
    }
    this.#detachAgent(agent)
  }

  #detachAgent(agent) {
    const dispose = this.attachments.get(agent)
    if (dispose !== undefined) {
      try { dispose() } catch { /* ignore */ }
      this.attachments.delete(agent)
    }
  }

  #attachAgent(agent) {
    if (this.attachments.has(agent)) return
    try {
      const dispose = agent.ctx.effect(() => {
        const offTools = []
        for (const tool of this.tools) offTools.push(agent.ctx.tools.register(tool))
        // DSH's harness:identity is fixed at -1000. Register the supervisor
        // persona at -2000 so it opens the system prompt; do not change DSH's
        // own identity section. Section selection is by name (nearest agent
        // scope wins), independent of order, so our same-name registration
        // still overrides the preset's static deployment persona fallback.
        const offPersona = agent.ctx.systemPrompt.section({
          name: 'deployment:persona-prefix',
          order: QQ_PERSONA_PREFIX_ORDER,
          text: () => this.personaPromptText(),
          // Prompt text is user-editable (and memory content can contain
          // braces); do not run DSH's {{variable}} template interpolation.
          interpolate: false,
          retirement: 'QQ 总控插件已停用，之前的人格提示词不再适用。',
        })
        const offPrompt = agent.ctx.systemPrompt.section({
          name: 'qq-supervisor:operating',
          order: QQ_OPERATING_PROMPT_ORDER,
          text: () => buildPromptText(this),
          interpolate: false,
          retirement: 'QQ 总控插件已停用，其操作规则和总控工具不再适用。',
        })
        const offCuaPrompt = typeof agent.ctx.on === 'function'
          ? subscribe(agent.ctx, DSH_EVENTS.systemPromptAssemble, async (_assembly, context, next) => {
            const assembly = await next()
            return slimSupervisorPromptAssembly(assembly, context, agent)
          }, { prepend: true })
          : undefined
        const offToolSurface = installSupervisorToolSurfaceOverlay(agent.ctx.tools, agent)
        return () => {
          try { offCuaPrompt?.() } catch { /* ignore */ }
          try { offToolSurface?.() } catch { /* ignore */ }
          try { offPersona?.() } catch { /* ignore */ }
          try { offPrompt?.() } catch { /* ignore */ }
          for (const off of offTools.reverse()) {
            try { off?.() } catch { /* ignore */ }
          }
        }
      }, 'qq-supervisor:agent')
      this.attachments.set(agent, dispose)
      this.log('info', `attached management tools to supervisor agent ${String(agent.id)}`)
    } catch (error) {
      this.log('error', `could not attach tools to supervisor agent: ${String(error?.message ?? error)}`)
    }
  }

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
      await this.#handleGroupReactionNotice(event)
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

    if (this.#isOutboundFileEcho(normalized)) {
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
            result = await this.#acceptGroupInviteNow({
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
      await this.#rememberAttachments(normalized)
      if (this.config.mediaDownload && (normalized.addressed || this.config.mediaDownloadAmbient)) {
        await this.#downloadRecordAttachments(normalized)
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
    if (normalized.addressed) await this.#syncRecentReactionsForInbound(normalized)
    if (this.config.memeGalleryEnabled !== false && this.config.stickerEmbeddingEnabled !== false) {
      this.#scheduleMemeGalleryIngest(normalized, history)
    }

    if (normalized.addressed) {
      let wakeRecord = normalized
      if (poke === null && normalized.chatKey.startsWith('group:')) {
        let preceding = []
        await this.domain.table('buffer').update(BUFFER_KEY, current => {
          const items = Array.isArray(current?.items) ? current.items : []
          const selected = takeGroupMentionContext(items, {
            chatKey: normalized.chatKey,
            referenceMs: normalized.timeMs,
            excludeMessageId: normalized.messageId,
          })
          preceding = selected.preceding
          return { ...(current ?? {}), items: selected.remaining }
        })
        wakeRecord = {
          ...normalized,
          text: buildGroupMentionBody(normalized, preceding, {
            selfId,
            selfName: this.client?.selfName,
          }),
        }
      }
      const relatedReactions = await this.#pendingReactionsForChats([wakeRecord.chatKey])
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
      await this.#markReactionRowsDelivered(relatedReactions)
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

  /**
   * NapCat's group reaction push identifies the actor. It is a notice, not a
   * chat message: store the refreshed snapshot and let the next envelope carry
   * it, rather than waking the supervisor for every reaction.
   * @param {any} event
   */
  async #handleGroupReactionNotice(event) {
    if (this.client?.ready !== true || typeof this.client.call !== 'function' || this.historyStore === undefined) return
    const groupId = /^[1-9]\d*$/.test(String(event.group_id ?? '').trim()) ? String(event.group_id).trim() : ''
    const messageId = String(event.message_id ?? '').trim()
    if (groupId.length === 0 || !/^\d+$/.test(messageId) || messageId === '0') return
    const actorId = /^[1-9]\d*$/.test(String(event.user_id ?? '').trim()) ? String(event.user_id).trim() : ''
    const seeds = []
    if (actorId.length > 0) {
      const likes = Array.isArray(event.likes) ? event.likes : []
      for (const like of likes) {
        const emojiId = String(like?.emoji_id ?? like?.emojiId ?? '').trim()
        if (emojiId.length > 0) seeds.push({ emojiId, userId: actorId, add: event.is_add !== false })
      }
    }
    try {
      await this.#refreshMessageReactions(`group:${groupId}`, messageId, seeds)
    } catch (error) {
      this.log('warn', `emoji reaction notice refresh failed for group:${groupId}/${messageId}: ${clipUtf8(String(error?.message ?? error), 300)}`)
    }
  }

  /**
   * Poll a small, bounded set of recent messages when a wake arrives. Group
   * reaction notices are the primary source; this catches reactions on the
   * arriving message, private reactions, and missed notices without scanning
   * the whole archive or polling on a timer.
   * @param {any} record
   */
  async #syncRecentReactionsForInbound(record) {
    if (this.client?.ready !== true || typeof this.client.call !== 'function' || this.historyStore === undefined) return
    if (this.config.reactionSyncEnabled === false) return
    try {
      const firstSync = !this.reactionBackfillDone.has(record.chatKey)
      const recent = this.historyStore.search({
        chat: record.chatKey,
        limit: firstSync ? 10 : 3,
        after: Date.now() - 24 * 60 * 60 * 1000,
      }).messages
      const ids = []
      for (const row of recent) {
        if (/^\d+$/.test(row.messageId) && row.messageId !== '0' && !ids.includes(row.messageId)) ids.push(row.messageId)
      }
      if (typeof record.replyTo === 'string' && /^\d+$/.test(record.replyTo)
        && record.replyTo !== '0' && !ids.includes(record.replyTo)) {
        ids.push(record.replyTo)
      }
      for (const id of ids.slice(0, firstSync ? 10 : 4)) {
        await this.#refreshMessageReactions(record.chatKey, id, [])
      }
      this.reactionBackfillDone.add(record.chatKey)
    } catch (error) {
      this.log('warn', `emoji reaction sync failed for ${record.chatKey}: ${clipUtf8(String(error?.message ?? error), 300)}`)
    }
  }

  /**
   * Refresh one archived message's reaction snapshot from get_msg, resolving
   * actors when a notice seed or the detail API supplies them. Calls are
   * coalesced per message and bounded by a short timeout.
   * @param {string} chatKey
   * @param {string} messageId
   * @param {{ emojiId?: string, userId: string, add: boolean }[]} [seeds]
   */
  async #refreshMessageReactions(chatKey, messageId, seeds = []) {
    if (this.client?.ready !== true || typeof this.client.call !== 'function' || this.historyStore === undefined) return false
    if (!/^\d+$/.test(messageId) || messageId === '0') return false
    const key = `${chatKey}\u0000${messageId}`
    const previousPromise = this.reactionRefreshes.get(key)
    if (previousPromise !== undefined) return await previousPromise
    const task = (async () => {
      const previous = this.historyStore.findMessage(chatKey, messageId)
      if (previous === undefined) return false
      const data = await this.client.call('get_msg', { message_id: messageId }, { timeoutMs: 5_000 })
      const base = normalizeReactionSnapshot(data?.emoji_likes_list)
      const next = []
      for (const reaction of base) {
        const prior = (previous.reactions ?? []).find(item =>
          item.emojiId === reaction.emojiId && item.emojiType === reaction.emojiType)
        let users = normalizeReactionUsers(prior?.users ?? [])
        for (const seed of seeds) {
          if (seed.emojiId !== undefined && seed.emojiId !== reaction.emojiId) continue
          if (seed.add) {
            const current = users.find(user => user.userId === seed.userId)
            if (current === undefined) users.push({ userId: seed.userId })
          } else {
            users = users.filter(user => user.userId !== seed.userId)
          }
        }
        if (users.length < reaction.count) {
          try {
            const details = await this.client.call('get_emoji_likes', {
              message_id: messageId,
              emoji_id: reaction.emojiId,
              emoji_type: reaction.emojiType,
              count: 50,
            }, { timeoutMs: 5_000 })
            const fromApi = normalizeReactionUsers(details?.emoji_like_list ?? details?.emojiLikesList)
            const merged = new Map(users.map(user => [user.userId, user]))
            for (const user of fromApi) {
              const priorUser = merged.get(user.userId)
              merged.set(user.userId, { ...priorUser, ...user })
            }
            users = [...merged.values()]
          } catch (error) {
            this.log('warn', `get_emoji_likes failed for ${chatKey}/${messageId}/${reaction.emojiId}: ${clipUtf8(String(error?.message ?? error), 200)}`)
          }
        }
        users = users.slice(0, reaction.count)
        for (const user of users) {
          if (user.name === undefined) {
            const name = await this.#reactionActorName(chatKey, user.userId)
            if (name !== undefined) user.name = name
          }
        }
        next.push({
          ...reaction,
          ...(users.length > 0 ? { users } : {}),
        })
      }
      const snapshot = normalizeStoredReactions(mergeKnownReactionUsers(previous.reactions ?? [], next))
      const changed = this.historyStore.setMessageReactions(chatKey, messageId, snapshot)
      if (changed) {
        this.log('info', `emoji reactions updated for ${chatKey}/${messageId}: ${snapshot.map(item => `${item.emoji}x${item.count}`).join(', ') || 'none'}`)
      }
      return changed
    })()
    const wrapped = task.finally(() => {
      if (this.reactionRefreshes.get(key) === wrapped) this.reactionRefreshes.delete(key)
    })
    this.reactionRefreshes.set(key, wrapped)
    return await wrapped
  }

  /** @param {string} chatKey @param {string} userId */
  async #reactionActorName(chatKey, userId) {
    if (this.historyStore === undefined || !/^[1-9]\d*$/.test(userId)) return undefined
    try {
      const local = this.historyStore.search({ chat: chatKey, sender: userId, limit: 1 }).messages[0]
      if (local !== undefined && typeof local.senderName === 'string' && local.senderName.trim().length > 0) {
        return local.senderName.trim()
      }
      const anyChat = this.historyStore.search({ sender: userId, limit: 1 }).messages[0]
      if (anyChat !== undefined && typeof anyChat.senderName === 'string' && anyChat.senderName.trim().length > 0) {
        return anyChat.senderName.trim()
      }
    } catch { /* the numeric user id still identifies the actor */ }
    return undefined
  }

  /**
   * Read and shape unreported reaction snapshots for the listed chats.
   * @param {string[]} chatKeys
   */
  async #pendingReactionsForChats(chatKeys) {
    if (this.historyStore === undefined) return []
    const rows = []
    for (const chatKey of [...new Set(chatKeys)]) {
      if (typeof chatKey !== 'string' || chatKey.length === 0) continue
      try {
        for (const row of this.historyStore.pendingReactionMessages(chatKey, 10)) {
          if (!Array.isArray(row.reactions) || row.reactions.length === 0) continue
          rows.push({
            chatKey,
            messageId: row.messageId,
            shownReactions: row.reactions,
            target: {
              chatKey,
              messageId: row.messageId,
              senderId: row.senderId,
              senderName: row.senderName,
              isSelf: row.isSelf === true,
              timeMs: row.timeMs,
              text: row.text,
            },
            reactions: row.reactions,
          })
        }
      } catch (error) {
        this.log('warn', `could not read pending emoji reactions for ${chatKey}: ${clipUtf8(String(error?.message ?? error), 300)}`)
      }
    }
    rows.sort((a, b) => (a.target.timeMs ?? 0) - (b.target.timeMs ?? 0)
      || a.messageId.localeCompare(b.messageId))
    return rows.slice(0, 20)
  }

  /** @param {any[]} rows */
  async #markReactionRowsDelivered(rows) {
    if (!Array.isArray(rows) || rows.length === 0 || this.historyStore === undefined) return
    for (const row of rows) {
      try {
        this.historyStore.markReactionsDelivered(row.chatKey, row.messageId, row.shownReactions)
      } catch (error) {
        this.log('warn', `could not mark emoji reactions delivered for ${row.chatKey}/${row.messageId}: ${clipUtf8(String(error?.message ?? error), 200)}`)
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
      const relatedReactions = await this.#pendingReactionsForChats(reactionChats)
      const digestText = buildDigestEnvelope(selection.included, windowStart, windowEnd, { relatedReactions })
      const take = selection.included.length
      await bufferTable.update(BUFFER_KEY, current => ({ items: current.items.slice(take) }))
      await this.#appendInbox({
        id: randomUUID(),
        kind: 'digest',
        text: digestText,
        createdAt: now,
      })
      await this.#markReactionRowsDelivered(relatedReactions)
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
          await this.#ensureSupervisor()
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
        const [autoMemoryRecall, autoHistoryRecall, autoMemeRecall] = await Promise.all([
          this.#autoMemoryRecallForItem(item),
          this.#autoHistoryRecallForItem(item),
          this.#autoMemeRecallForItem(item),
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
    const index = this.historySemanticIndex ?? this.#getHistorySemanticIndex()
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
      const cwd = this.#currentDirectory(input.agent)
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
  // Sticker cache and sending
  // -------------------------------------------------------------------------

  /** Current effective sticker directory (follows the live stickerDir setting). */
  stickerRoot() {
    const setting = typeof this.config.stickerDir === 'string' && this.config.stickerDir.trim().length > 0
      ? this.config.stickerDir.trim()
      : '.qq-stickers'
    return resolveMediaRoot(this.workspaceRoot, setting)
  }

  #scheduleStickerRelocation() {
    this.stickerMigration = this.stickerMigration
      .then(() => this.relocateStickerCacheIfNeeded())
      .catch(error => this.log('warn', `sticker directory migration failed: ${String(error?.message ?? error)}`))
  }

  /**
   * When the live stickerDir setting changes, move every existing cache file
   * to the new directory instead of leaving it behind.
   */
  async relocateStickerCacheIfNeeded() {
    const next = this.stickerRoot()
    const previous = this.lastStickerRoot
    if (next === previous) return
    try {
      const stats = await moveDirectoryContents(previous, next)
      for (const error of stats.errors) {
        this.log('warn', `sticker migration skipped ${error.path}: ${error.message}`)
      }
      if (stats.movedFiles + stats.deduplicated + stats.renamed > 0) {
        this.log('info', `sticker cache moved from ${previous} to ${next}: ${stats.movedFiles} files, ${stats.deduplicated} deduplicated, ${stats.renamed} renamed`)
      }
    } catch (error) {
      this.log('warn', `could not move sticker cache from ${previous} to ${next}: ${String(error?.message ?? error)}`)
    } finally {
      this.lastStickerRoot = next
    }
  }

  /** @param {{ query?: string, limit?: number }} [options] */
  async stickerList(options = {}) {
    return listStickers(this.stickerRoot(), options)
  }

  /**
   * Save an image from a QQ attachment or a local image path into the sticker
   * cache with a safe, human-readable name.
   *
   * @param {{ attachmentId?: string, path?: string, name?: string, agent?: any, signal?: AbortSignal }} input
   */
  async stickerSave(input = {}) {
    const { attachmentId, name, agent, signal } = input
    const sourcePath = input.path
    let bytes
    let fallbackName = name
    if (attachmentId !== undefined && attachmentId !== null && String(attachmentId).trim().length > 0) {
      const id = String(attachmentId).trim()
      const download = await this.downloadAttachments([id], signal)
      const item = download.results[0]
      if (item === undefined || item.ok !== true) throw new Error(item?.error ?? `could not download attachment ${id}`)
      bytes = await fs.readFile(item.path)
      if (fallbackName === undefined || String(fallbackName).trim().length === 0) fallbackName = item.name
    } else if (typeof sourcePath === 'string' && sourcePath.trim().length > 0) {
      const cwd = this.#currentDirectory(agent)
      const absolute = path.isAbsolute(sourcePath) ? sourcePath : path.resolve(cwd, sourcePath)
      bytes = await fs.readFile(absolute)
      if (fallbackName === undefined || String(fallbackName).trim().length === 0) {
        fallbackName = path.basename(absolute, path.extname(absolute))
      }
    } else {
      throw new Error('provide attachment_id or path to save a sticker')
    }
    const info = await saveSticker(this.stickerRoot(), {
      bytes,
      name: fallbackName,
      maxBytes: this.config.stickerMaxBytes,
      maxCount: this.config.stickerMaxCount,
    })
    return { ...info, directory: this.stickerRoot() }
  }

  /** @param {string} spec */
  async stickerRemove(spec) {
    return removeSticker(this.stickerRoot(), spec)
  }

  /**
   * Resolve the local model, Python and vector-cache locations. Defaults point
   * at the E drive so installing the QQ runtime never puts a multimodal model
   * or its cache under the DSH home on C.
   */
  #stickerEmbeddingPaths() {
    const resolve = (value, fallback) => {
      const configured = String(value ?? '').trim()
      const selected = configured.length > 0 ? configured : fallback
      return path.isAbsolute(selected) ? path.normalize(selected) : path.resolve(this.workspaceRoot, selected)
    }
    return {
      modelDir: resolve(this.config.stickerEmbeddingModelDir, 'E:/models/qq-sticker-qwen3vl'),
      pythonPath: resolve(this.config.stickerEmbeddingPython, 'E:/models/qq-sticker-vl/venv/Scripts/python.exe'),
      indexFile: resolve(this.config.stickerEmbeddingIndexFile, 'E:/models/qq-sticker-vl/sticker-index.json'),
    }
  }

  /**
   * One resident Python/Qwen worker shared by sticker image search and the
   * text-side pre-send memory recall. Keeping one instance is what avoids a
   * second 4 GB model load.
   */
  #getStickerEmbeddingWorker() {
    const { modelDir, pythonPath, indexFile } = this.#stickerEmbeddingPaths()
    const cacheDir = path.dirname(indexFile)
    const key = JSON.stringify({ modelDir, pythonPath, cacheDir })
    if (this.stickerEmbeddingWorker === undefined || this.stickerEmbeddingWorkerKey !== key) {
      const previous = this.stickerEmbeddingWorker
      if (previous !== undefined) {
        void previous.stop().catch(error => this.log('warn', `sticker embedding worker stop: ${String(error?.message ?? error)}`))
      }
      this.stickerEmbeddingWorker = new StickerEmbeddingWorker({
        pythonPath,
        modelDir,
        cacheDir,
        device: 'auto',
        log: (level, message) => this.log(level, message),
      })
      this.stickerEmbeddingWorkerKey = key
    }
    return this.stickerEmbeddingWorker
  }

  #getStickerSemanticIndex() {
    const directory = this.stickerRoot()
    const { modelDir, pythonPath, indexFile } = this.#stickerEmbeddingPaths()
    const key = JSON.stringify({ directory, modelDir, pythonPath, indexFile })
    if (this.stickerSemantic === undefined || this.stickerSemanticKey !== key) {
      // Do not call the old index's stop(): its embedder is now the shared
      // worker also used by send recall. The worker lifecycle is owned by
      // #getStickerEmbeddingWorker()/runtime.stop(), not by one index.
      const embedder = this.#getStickerEmbeddingWorker()
      this.stickerSemantic = new StickerSemanticIndex({
        directory,
        indexFile,
        embedder,
        modelDir,
        log: (level, message) => this.log(level, message),
      })
      this.stickerSemanticKey = key
    }
    return this.stickerSemantic
  }

  /**
   * Search the cached stickers by meaning or pictured gesture. This only
   * returns candidates; it never sends a message or changes the cache.
   *
   * @param {{ query?: string, limit?: number, minScore?: number, signal?: AbortSignal }} [input]
   */
  async stickerSearch(input = {}) {
    const query = String(input.query ?? '').trim()
    if (query.length === 0) throw new Error('search requires a non-empty query')
    if (this.config.stickerEmbeddingEnabled === false) {
      throw new Error('sticker semantic search is disabled by stickerEmbeddingEnabled=false')
    }
    return await this.#getStickerSemanticIndex().search({
      query,
      limit: input.limit,
      minScore: input.minScore,
      signal: input.signal,
    })
  }

  /** Load the sticker vector index and make the local model worker resident. */
  async warmStickerSemanticIndex() {
    if (this.config.stickerEmbeddingEnabled === false) return undefined
    return await this.#getStickerSemanticIndex().warmUp()
  }

  #getSendRecallVlStore() {
    const { modelDir, pythonPath, indexFile } = this.#stickerEmbeddingPaths()
    const { memoryIndexFile, slangIndexFile } = sendRecallVlIndexPaths(indexFile)
    const configuredSlang = String(this.config.slangFile ?? '').trim()
    const slangPath = configuredSlang.length > 0
      ? (path.isAbsolute(configuredSlang) ? path.normalize(configuredSlang) : path.resolve(this.workspaceRoot, configuredSlang))
      : undefined
    const key = JSON.stringify({
      memoryPath: this.memoryPath,
      memoryIndexFile,
      slangPath: slangPath ?? '',
      slangIndexFile,
      modelDir,
      pythonPath,
    })
    if (this.sendRecallVlStore === undefined || this.sendRecallVlStoreKey !== key) {
      this.sendRecallVlStore = new MultiSourceMemorySearch({
        memoryPath: this.memoryPath,
        memoryIndexFile,
        ...(slangPath === undefined ? {} : { slangPath }),
        slangIndexFile,
        embedder: new QwenTextEmbedder({
          worker: this.#getStickerEmbeddingWorker(),
          modelDir,
        }),
      })
      this.sendRecallVlStoreKey = key
    }
    return this.sendRecallVlStore
  }

  /**
   * Build/load the separate 2048-dimensional MEMORY.md + slang indexes for
   * pre-send recall. This uses the shared resident worker but never touches
   * memory-semantic-index.json or slang-semantic-index.json (the manual BGE
   * indexes). Called only from the background prewarm task.
   */
  async warmSendRecallVlStore() {
    if (this.config.stickerEmbeddingEnabled === false) return undefined
    const store = this.#getSendRecallVlStore()
    const memory = await store.memory.ensureFresh()
    const slang = store.slang === undefined ? undefined : await store.slang.ensureFresh()
    return {
      memoryChunks: memory.index.chunks.length,
      memoryRebuilt: memory.rebuilt,
      ...(slang === undefined ? {} : { slangChunks: slang.index.chunks.length, slangRebuilt: slang.rebuilt }),
      memoryIndexFile: store.memory.indexFile,
      ...(store.slang === undefined ? {} : { slangIndexFile: store.slang.indexFile }),
    }
  }

  #memeGalleryPaths() {
    const configured = String(this.config.memeGalleryDir ?? '').trim()
    const selected = configured.length > 0 ? configured : MEME_GALLERY_DEFAULT_DIR
    return path.isAbsolute(selected) ? path.normalize(selected) : path.resolve(this.workspaceRoot, selected)
  }

  #getMemeGallery() {
    const directory = this.#memeGalleryPaths()
    const { modelDir, pythonPath, indexFile } = this.#stickerEmbeddingPaths()
    const key = JSON.stringify({ directory, modelDir, pythonPath, indexFile })
    if (this.memeGallery === undefined || this.memeGalleryKey !== key) {
      this.memeGallery = new MemeGallery({
        directory,
        embedder: this.#getStickerEmbeddingWorker(),
        modelDir,
        log: (level, message) => this.log(level, message),
      })
      this.memeGalleryKey = key
    }
    return this.memeGallery
  }

  /** Load the separate meme gallery metadata/vectors during background prewarm. */
  async warmMemeGallery() {
    if (this.config.memeGalleryEnabled === false || this.config.stickerEmbeddingEnabled === false) return undefined
    return await this.#getMemeGallery().warmUp()
  }

  /**
   * Queue the independent meme-gallery capture for one accepted QQ message.
   * Only image rows are downloaded for this hook; usual addressed/ambient
   * media download semantics are unchanged for other callers. Text-only
   * messages still update the after-context of recent images in that chat.
   */
  #scheduleMemeGalleryIngest(record, previousHistory) {
    if (this.config.memeGalleryEnabled === false || this.config.stickerEmbeddingEnabled === false) return
    if (!isMemeChatKey(record?.chatKey)) return
    const snapshot = {
      chatKey: record.chatKey,
      chatName: record.chatName,
      messageId: record.messageId,
      senderId: record.senderId,
      senderName: record.senderName,
      timeMs: record.timeMs,
      text: typeof record.text === 'string' ? record.text : '',
      addressed: record.addressed === true,
      attachments: Array.isArray(record.attachments)
        ? record.attachments.map(attachment => ({ ...attachment }))
        : [],
    }
    const contextBefore = Array.isArray(previousHistory)
      ? previousHistory.slice(-8).map(message => ({
        messageId: message?.messageId,
        senderId: message?.senderId,
        senderName: message?.senderName,
        timeMs: message?.timeMs,
        text: message?.text,
      }))
      : []
    const task = this.memeGalleryIngestChain.then(async () => {
      if (this.stopping) return
      const gallery = this.#getMemeGallery()
      const images = []
      const mayCaptureImages = snapshot.addressed || this.config.memeGalleryCaptureAmbient !== false
      if (mayCaptureImages && snapshot.attachments.length > 0) {
        const table = this.domain.table('media')
        for (const attachment of snapshot.attachments) {
          if (attachment?.kind !== 'image' || typeof attachment.id !== 'string') continue
          const row = table.get(attachment.id)
          if (row === undefined || row.kind !== 'image') continue
          let ready = row
          const alreadyDownloaded = row.status === 'downloaded'
            && typeof row.path === 'string' && row.path.length > 0
          if (!alreadyDownloaded) {
            if (this.config.mediaDownload !== true) continue
            try {
              ready = await this.#downloadMediaRow(row, this.abort?.signal)
            } catch (error) {
              if (!this.stopping) {
                this.log('warn', `meme gallery image download failed for ${attachment.id}: ${String(error?.message ?? error)}`)
              }
              continue
            }
          }
          if (this.stopping || ready?.status !== 'downloaded' || typeof ready.path !== 'string') continue
          images.push({ id: attachment.id, path: ready.path, ...(ready.name === undefined ? {} : { name: ready.name }) })
        }
      }
      if (this.stopping) return
      await gallery.ingestMessage({
        chatKey: snapshot.chatKey,
        chatName: snapshot.chatName,
        messageId: snapshot.messageId,
        senderId: snapshot.senderId,
        senderName: snapshot.senderName,
        timeMs: snapshot.timeMs,
        text: snapshot.text,
        images,
        contextBefore,
      })
    }).catch(error => {
      if (!this.stopping) this.log('warn', `meme gallery ingest failed: ${String(error?.message ?? error)}`)
    })
    this.memeGalleryIngestChain = task
  }

  /**
   * Fire-and-forget background prewarm for the sticker embedding worker.
   * This is safe to call more than once: the in-flight promise is reused. It
   * never throws and never delays runtime start. If the feature is disabled
   * or the runtime is stopping, no worker or index is created.
   */
  startStickerSemanticPrewarm() {
    if (this.config.stickerEmbeddingEnabled === false || this.stopping) return undefined
    if (this.stickerSemanticPrewarm !== undefined) return this.stickerSemanticPrewarm
    const task = Promise.resolve().then(async () => {
      if (this.stopping) return undefined
      const startedAt = Date.now()
      const info = await this.warmStickerSemanticIndex()
      if (info === undefined || this.stopping) return undefined
      this.log('info', `sticker embedding prewarm ready in ${Date.now() - startedAt}ms: ${info.model} indexed=${info.indexed} vectors=${info.vectors}${info.device === undefined ? '' : ` device=${info.device}`}${info.dimension === undefined ? '' : ` dimension=${info.dimension}`}`)
      try {
        const recall = await this.warmSendRecallVlStore()
        if (recall !== undefined && !this.stopping) {
          this.log('info', `send recall VL index prewarm ready: memoryChunks=${recall.memoryChunks} slangChunks=${recall.slangChunks ?? 0} memoryRebuilt=${recall.memoryRebuilt === true} slangRebuilt=${recall.slangRebuilt === true}`)
        }
      } catch (error) {
        if (!this.stopping) {
          this.log('warn', `send recall VL index prewarm failed; send recall will retry lazily: ${String(error?.message ?? error)}`)
        }
      }
      try {
        const gallery = await this.warmMemeGallery()
        if (gallery !== undefined && !this.stopping) {
          this.log('info', `meme gallery prewarm ready: entries=${gallery.entries} images=${gallery.images} vectors=${gallery.vectors} repairedVectors=${gallery.repairedVectors}`)
        }
      } catch (error) {
        if (!this.stopping) {
          this.log('warn', `meme gallery prewarm failed; qq_meme and automatic meme recall will retry lazily: ${String(error?.message ?? error)}`)
        }
      }
      return info
    }).catch(error => {
      if (!this.stopping) this.log('warn', `sticker embedding prewarm failed; qq_sticker search will retry lazily: ${String(error?.message ?? error)}`)
      return undefined
    }).finally(() => {
      if (this.stickerSemanticPrewarm === task) this.stickerSemanticPrewarm = undefined
    })
    this.stickerSemanticPrewarm = task
    return task
  }

  /** @param {string} spec */
  async #readStickerForSend(spec) {
    const info = await resolveSticker(this.stickerRoot(), spec)
    const bytes = await fs.readFile(info.path)
    if (bytes.length > this.config.stickerMaxBytes) {
      throw new Error(`sticker is ${bytes.length} bytes, over the ${this.config.stickerMaxBytes}-byte sticker limit`)
    }
    return { ...info, bytes }
  }

  /** Current working directory of the calling supervisor session. */
  #currentDirectory(agent) {
    const service = lookupService(this.ctx, 'workingDirectory') ?? (agent?.ctx ? lookupService(agent.ctx, 'workingDirectory') : undefined)
    try {
      if (service !== undefined && typeof service.get === 'function' && agent?.session !== undefined) {
        const cwd = service.get(agent.session)
        if (typeof cwd === 'string' && cwd.length > 0) return cwd
      }
    } catch { /* fall through to the plugin workspace */ }
    return this.workspaceRoot
  }

  // -------------------------------------------------------------------------
  // Editable workspace (settings page + owner-only HTTP route)
  // -------------------------------------------------------------------------

  /** @param {string} normalized */
  #workspaceFileKind(normalized) {
    if (normalized === this.config.memoryFile) return 'memory'
    if (normalized === this.config.personaFile) return 'persona'
    return 'file'
  }

  /**
   * Contents of the settings-page workspace panel: the current root, the
   * special file names and a bounded recursive text-file listing.
   */
  async workspaceState() {
    const listing = await listWorkspaceFiles(this.workspaceRoot, {
      maxFiles: 1000,
      maxEditableBytes: WORKSPACE_EDIT_MAX_BYTES,
    })
    const priority = new Map([[this.config.memoryFile, 0], [this.config.personaFile, 1]])
    const files = listing.files.slice().sort((left, right) =>
      (priority.get(left.path) ?? 2) - (priority.get(right.path) ?? 2)
      || left.path.localeCompare(right.path))
    return {
      root: this.workspaceRoot,
      memoryFile: this.config.memoryFile,
      personaFile: this.config.personaFile,
      mediaDir: this.mediaRoot,
      stickerDir: this.stickerRoot(),
      maxEditBytes: WORKSPACE_EDIT_MAX_BYTES,
      files,
      truncated: listing.truncated,
    }
  }

  /** @param {unknown} relativePath */
  async workspaceReadFile(relativePath) {
    const normalized = normalizeWorkspaceRelativePath(relativePath)
    const kind = this.#workspaceFileKind(normalized)
    const file = await readWorkspaceFile(this.workspaceRoot, normalized)
    return {
      ...file,
      kind,
      maxBytes: kind === 'memory'
        ? this.config.memoryMaxBytes
        : kind === 'persona' ? this.config.personaMaxBytes : WORKSPACE_EDIT_MAX_BYTES,
    }
  }

  /**
   * Save one text file from the workspace panel. Ordinary files are written
   * directly; the live memory file immediately refreshes the prompt cache; the
   * persona mirror writes its text back to the active persona slot and stays a
   * mirror. All three paths use the same revision check.
   *
   * @param {{ path?: unknown, content?: unknown, expectedRevision?: unknown }} input
   */
  async workspaceWriteFile(input = {}) {
    const normalized = normalizeWorkspaceRelativePath(input.path)
    if (typeof input.content !== 'string') {
      throw workspaceEditError('WORKSPACE_INVALID_CONTENT', 'file content must be a string')
    }
    const content = input.content
    const expectedRevision = typeof input.expectedRevision === 'string' && input.expectedRevision.length > 0
      ? input.expectedRevision
      : null
    const kind = this.#workspaceFileKind(normalized)
    const bytes = Buffer.byteLength(content, 'utf8')

    if (kind === 'memory') {
      if (bytes > this.config.memoryMaxBytes) {
        throw workspaceEditError('WORKSPACE_FILE_TOO_LARGE', `memory would be ${bytes} bytes, over the ${this.config.memoryMaxBytes}-byte limit`)
      }
      await assertWorkspaceRevision(this.workspaceRoot, normalized, expectedRevision)
      await replaceMemory(this.workspaceRoot, this.config.memoryFile, content, this.config.memoryMaxBytes)
      await this.refreshMemory()
      const file = await readWorkspaceFile(this.workspaceRoot, normalized)
      return { ...file, kind, refreshed: true, maxBytes: this.config.memoryMaxBytes }
    }

    if (kind === 'persona') {
      if (content.trim().length === 0) {
        throw workspaceEditError('WORKSPACE_INVALID_CONTENT', 'the persona text cannot be empty')
      }
      if (bytes > this.config.personaMaxBytes) {
        throw workspaceEditError('WORKSPACE_FILE_TOO_LARGE', `persona would be ${bytes} bytes, over the ${this.config.personaMaxBytes}-byte limit`)
      }
      await assertWorkspaceRevision(this.workspaceRoot, normalized, expectedRevision)
      const active = this.effectivePersona()
      const value = content.replace(/\r\n/g, '\n').trimEnd()
      if (Buffer.byteLength(value, 'utf8') > this.config.personaMaxBytes) {
        throw workspaceEditError('WORKSPACE_FILE_TOO_LARGE', `persona would exceed the ${this.config.personaMaxBytes}-byte limit`)
      }
      const field = active.id === 'custom' ? 'personaPrompt' : PERSONA_PROMPT_FIELDS[active.id]
      await this.#updatePluginConfig({ [field]: value })
      await this.syncPersonaMirror(true)
      const file = await readWorkspaceFile(this.workspaceRoot, normalized)
      return {
        ...file,
        kind,
        applied: true,
        preset: this.effectivePersona().id,
        maxBytes: this.config.personaMaxBytes,
      }
    }

    const file = await writeWorkspaceFile(this.workspaceRoot, normalized, content, expectedRevision, {
      maxBytes: WORKSPACE_EDIT_MAX_BYTES,
    })
    return { ...file, kind }
  }

  /** Whether the active supervisor session is actually accounted by the DSH
   * workspace for the current root (its stored header cwd matches). */
  async #sessionBelongsToWorkspace() {
    const sessionId = this.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) return false
    const registry = lookupService(this.ctx, 'workspaceRegistry')
    if (registry !== undefined && typeof registry.resolveByPath === 'function') {
      try {
        const workspace = await registry.resolveByPath(this.workspaceRoot)
        if (workspace !== undefined) {
          return Array.isArray(workspace.sessionIds)
            && workspace.sessionIds.some(id => String(id) === String(sessionId))
        }
      } catch { /* fall through to the immutable session header */ }
    }
    const headerCwd = lookupService(this.ctx, 'agents')?.get?.(sessionId)?.session?.header?.cwd
    if (typeof headerCwd !== 'string') return false
    try {
      return (await fs.realpath(headerCwd)) === (await fs.realpath(this.workspaceRoot))
    } catch {
      return path.resolve(headerCwd) === path.resolve(this.workspaceRoot)
    }
  }

  /**
   * Resolve a workspace directory. The agent tool can create a missing
   * directory (including parents); the settings panel keeps its existing
   * existing-directory-only contract. A leading "~" expands to the user's
   * home directory so the agent does not need a separate shell call for it.
   * @param {unknown} target
   * @param {{ create?: boolean }} [options]
   */
  async #resolveWorkspaceDirectory(target, options = {}) {
    const raw = typeof target === 'string' ? target.trim() : ''
    if (raw.length === 0) {
      throw workspaceEditError('WORKSPACE_INVALID_PATH', 'workspace directory must be a non-empty path')
    }
    if (raw.includes('\0')) {
      throw workspaceEditError('WORKSPACE_INVALID_PATH', 'workspace directory must not contain a NUL byte')
    }
    const expanded = raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')
      ? path.join(os.homedir(), raw.slice(2))
      : raw
    const absolute = path.isAbsolute(expanded) ? expanded : path.resolve(this.workspaceRoot, expanded)
    let info
    let created = false
    try {
      info = await fs.stat(absolute)
    } catch (error) {
      if (error?.code === 'ENOTDIR') {
        throw workspaceEditError('WORKSPACE_DIRECTORY_NOT_FOUND', `workspace path is not a directory: ${absolute}`)
      }
      if (error?.code !== 'ENOENT') throw error
      if (options.create !== true) {
        throw workspaceEditError('WORKSPACE_DIRECTORY_NOT_FOUND', `workspace directory does not exist: ${absolute}`)
      }
      try {
        await fs.mkdir(absolute, { recursive: true })
        created = true
        info = await fs.stat(absolute)
      } catch (mkdirError) {
        throw workspaceEditError(
          'WORKSPACE_CREATE_FAILED',
          `cannot create workspace directory ${absolute}: ${String(mkdirError?.message ?? mkdirError)}`,
          { cause: mkdirError },
        )
      }
    }
    if (!info.isDirectory()) {
      throw workspaceEditError('WORKSPACE_DIRECTORY_NOT_FOUND', `workspace path is not a directory: ${absolute}`)
    }
    let nextRoot
    try {
      nextRoot = await fs.realpath(absolute)
    } catch (error) {
      throw workspaceEditError('WORKSPACE_DIRECTORY_NOT_FOUND', `workspace directory is unavailable: ${absolute}`, { cause: error })
    }
    return { absolute, nextRoot, created }
  }

  /** @param {string} first @param {string} second */
  async #sameWorkspaceDirectory(first, second) {
    try {
      return (await fs.realpath(first)) === (await fs.realpath(second))
    } catch {
      return path.resolve(first) === path.resolve(second)
    }
  }

  /** @param {unknown} value */
  #normalizeWorkspaceTitle(value) {
    if (typeof value !== 'string') throw new Error('workspace title must be a string')
    const title = value.trim()
    if (title.length === 0) throw new Error('workspace title must not be empty')
    if ([...title].length > 80) throw new Error('workspace title must be at most 80 characters')
    if (/[\u0000-\u001f\u007f]/.test(title)) throw new Error('workspace title must not contain control characters')
    return title
  }

  /**
   * Move files and rebind the supervisor to a new session/workspace. The
   * caller has already fenced workspace changes (workspaceSwitch) and checked
   * that the old agent is not running.
   * @param {{ nextRoot: string, previousRoot: string, previousSessionId: string | undefined, oldAgent: any, sameDirectory: boolean }} options
   */
  async #switchWorkspace({ nextRoot, previousRoot, previousSessionId, oldAgent, sameDirectory }) {
    const migration = sameDirectory ? undefined : await this.#migrateWorkspaceRoot(nextRoot)
    // #migrateWorkspaceRoot has already moved the files and applied the new
    // root. Prefer a forked copy of the previous supervisor history whose
    // immutable header cwd is nextRoot; only a fresh session with no
    // completed turn left to copy falls back to a blank session.
    let historyCopied = false
    let newAgent
    if (typeof previousSessionId === 'string' && previousSessionId.length > 0) {
      try {
        newAgent = await this.#forkSupervisorSession(previousSessionId)
        historyCopied = newAgent !== undefined
      } catch (error) {
        this.log('warn', `could not copy supervisor history from ${previousSessionId}: ${String(error?.message ?? error)}`)
      }
    }
    if (newAgent === undefined) newAgent = await this.#createSupervisorSession()
    if (oldAgent !== undefined) this.#detachAgent(oldAgent)
    const archive = historyCopied
      ? await this.#archiveSupersededSupervisorSessions(previousSessionId)
      : { archived: [], errors: [] }
    return {
      cwd: nextRoot,
      previous: previousRoot,
      root: this.workspaceRoot,
      sessionId: this.sessionId,
      previousSessionId,
      sessionRebound: true,
      historyCopied,
      archivedSessions: archive.archived,
      archiveErrors: archive.errors,
      ...(migration === undefined ? {} : { migration }),
    }
  }

  /** Current supervisor workspace and session (read-only). */
  async workspaceStatus() {
    let workspace
    try {
      workspace = await lookupService(this.ctx, 'workspaceRegistry')?.resolveByPath?.(this.workspaceRoot)
    } catch { /* the current root and session are still useful without a registry lookup */ }
    return compact({
      root: this.workspaceRoot,
      workspaceId: workspace?.id,
      title: workspace?.title,
      sessionId: this.sessionId,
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
  async createWorkspace(target, title) {
    if (this.stopping) throw new Error('the QQ supervisor is stopping')
    const registry = lookupService(this.ctx, 'workspaceRegistry')
    if (
      registry === undefined
      || typeof registry.resolveByPath !== 'function'
      || typeof registry.create !== 'function'
    ) {
      throw new Error('the DSH workspace registry is unavailable in this profile')
    }
    const chosenTitle = title === undefined ? undefined : this.#normalizeWorkspaceTitle(title)
    const prepared = await this.#resolveWorkspaceDirectory(target, { create: true })
    const existing = await registry.resolveByPath(prepared.nextRoot)
    if (existing !== undefined) {
      throw workspaceEditError(
        'WORKSPACE_ALREADY_EXISTS',
        `"${prepared.nextRoot}" is already a DSH workspace titled "${existing.title}". Choose a different directory; qq_workspace never renames, reuses or replaces an existing workspace.`,
        { workspaceId: existing.id, workspacePath: workspaceMainDirectory(registry, existing, undefined) },
      )
    }
    let workspace
    try {
      workspace = await registry.create(prepared.nextRoot, chosenTitle ?? workspaceTitleForPath(prepared.nextRoot))
    } catch (error) {
      throw workspaceEditError(
        'WORKSPACE_CREATE_FAILED',
        `cannot register DSH workspace at ${prepared.nextRoot}: ${String(error?.message ?? error)}`,
        { cause: error },
      )
    }
    return {
      state: 'created',
      created: true,
      workspaceCreated: true,
      workspaceId: workspace.id,
      title: workspace.title,
      path: workspaceMainDirectory(registry, workspace, prepared.nextRoot),
      createdDirectory: prepared.created,
      // The supervisor stays exactly where it was; the new workspace is empty.
      supervisorWorkspaceRoot: this.workspaceRoot,
      supervisorSessionId: this.sessionId,
    }
  }

  /**
   * Move the supervisor workspace from the settings page. Files use the same
   * migration as qq_cd, but the DSH workspace binding cannot move with
   * workingDirectory.set: Workspace accounting validates a session's immutable
   * stored header cwd. Create and activate a fresh supervisor session in the
   * new root so subsequent QQ messages land there, and leave the previous
   * session (and its history) in the old workspace.
   * @param {unknown} target
   */
  async relocateWorkspaceFromSettings(target) {
    if (this.workspaceSwitch !== undefined) {
      throw workspaceEditError('WORKSPACE_BUSY', 'a workspace switch is already in progress')
    }
    const previousRoot = this.workspaceRoot
    const previousSessionId = this.sessionId
    const task = (async () => {
      const prepared = await this.#resolveWorkspaceDirectory(target, { create: false })
      const nextRoot = prepared.nextRoot
      const sameDirectory = await this.#sameWorkspaceDirectory(previousRoot, nextRoot)
      if (sameDirectory && await this.#sessionBelongsToWorkspace()) {
        return {
          cwd: previousRoot,
          previous: previousRoot,
          root: previousRoot,
          sessionId: this.sessionId,
          previousSessionId: this.sessionId,
          reused: true,
        }
      }
      const oldAgent = lookupService(this.ctx, 'agents')?.get?.(previousSessionId)
      if (oldAgent?.status === 'running') {
        throw workspaceEditError('WORKSPACE_BUSY', 'the QQ supervisor is handling a turn; wait for it to finish before switching workspace')
      }
      return await this.#switchWorkspace({ nextRoot, previousRoot, previousSessionId, oldAgent, sameDirectory })
    })()
    this.workspaceSwitch = task
    try {
      return await task
    } finally {
      if (this.workspaceSwitch === task) this.workspaceSwitch = undefined
      this.schedulePump()
    }
  }

  // -------------------------------------------------------------------------
  // QQ attachments and remote history
  // -------------------------------------------------------------------------

  /**
   * Persist raw download metadata and replace record.attachments with the
   * public fields that may reach the model. Existing download results are
   * preserved when a history fetch sees the same message again.
   * @param {any} record
   */
  async #rememberAttachments(record) {
    if (!Array.isArray(record.attachments) || record.attachments.length === 0) return
    const table = this.domain.table('media')
    const now = Date.now()
    const rows = []
    for (const attachment of record.attachments) {
      const existing = table.get(attachment.id)
      const row = compact({
        id: attachment.id,
        kind: attachment.kind,
        name: attachment.name,
        file: attachment.file,
        fileId: attachment.fileId,
        url: attachment.url,
        size: attachment.size,
        busid: attachment.busid,
        chatKey: record.chatKey,
        messageId: record.messageId,
        senderId: record.senderId,
        senderName: record.senderName,
        timeMs: record.timeMs,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        ...(existing === undefined
          ? { status: 'pending' }
          : {
              status: existing.status ?? 'pending',
              path: existing.path,
              mime: existing.mime,
              bytes: existing.bytes,
              error: existing.error,
            }),
      })
      await table.put(attachment.id, row)
      rows.push(publicAttachment(row))
    }
    record.attachments = rows
  }

  /**
   * Download all attachments of one record. Called only for addressed
   * messages (and for unaddressed ones when mediaDownloadAmbient is on).
   * Failures stay in the record as public status fields; they never reject
   * the inbound message.
   * @param {any} record
   */
  async #downloadRecordAttachments(record) {
    if (!Array.isArray(record.attachments) || record.attachments.length === 0) return
    const table = this.domain.table('media')
    const next = []
    for (const attachment of record.attachments) {
      const row = table.get(attachment.id)
      if (row === undefined) {
        next.push(attachment)
        continue
      }
      try {
        const updated = await this.#downloadMediaRow(row, this.abort?.signal)
        next.push(publicAttachment(updated))
      } catch (error) {
        const latest = table.get(attachment.id)
        next.push(latest === undefined
          ? compact({ ...attachment, status: 'failed', error: clipUtf8(String(error?.message ?? error), 300) })
          : publicAttachment(latest))
        this.log('warn', `QQ media download failed for ${attachment.id}: ${String(error?.message ?? error)}`)
      }
    }
    record.attachments = next
  }

  #directMediaSources(row) {
    const sources = []
    if (typeof row.url === 'string' && row.url.length > 0) sources.push(row.url)
    if (typeof row.file === 'string' && /^(?:https?:\/\/|base64:\/\/|data:|file:\/\/)/i.test(row.file)) {
      sources.push(row.file)
    }
    return sources
  }

  /**
   * Resolve a fresh URL/path from OneBot when the original segment URL is
   * missing or expired. NapCat supports get_image/get_file plus the two
   * file-URL helpers; failures here are expected and simply remove a
   * fallback candidate.
   * @param {any} row
   */
  async #refreshMediaSources(row) {
    const sources = []
    const add = data => {
      if (data === null || typeof data !== 'object') return
      if (typeof data.url === 'string' && data.url.length > 0) sources.push(data.url)
      if (typeof data.base64 === 'string' && data.base64.length > 0) {
        sources.push(data.base64.startsWith('base64://') ? data.base64 : `base64://${data.base64}`)
      }
      if (typeof data.file === 'string' && data.file.length > 0
        && (/^(?:https?:\/\/|base64:\/\/|data:|file:\/\/)/i.test(data.file) || path.isAbsolute(data.file))) {
        sources.push(data.file)
      }
    }
    const client = this.client
    if (client?.ready !== true) return []
    let kind
    let id
    try { ({ kind, id } = parseChatKey(row.chatKey)) } catch { return [] }
    if (row.kind === 'image') {
      const params = {}
      if (row.fileId) params.file_id = row.fileId
      if (row.file) params.file = row.file
      if (Object.keys(params).length > 0) {
        try { add(await client.call('get_image', params)) } catch { /* try get_file below */ }
        if (sources.length === 0) {
          try { add(await client.call('get_file', params)) } catch { /* no download source */ }
        }
      }
      return [...new Set(sources)]
    }
    if (row.fileId) {
      if (kind === 'group') {
        const params = { group_id: Number(id), file_id: row.fileId }
        if (row.busid !== undefined) {
          const busid = Number(row.busid)
          params.busid = Number.isFinite(busid) ? busid : row.busid
        }
        try { add(await client.call('get_group_file_url', params)) } catch { /* fall through */ }
      } else if (kind === 'private') {
        try { add(await client.call('get_private_file_url', { file_id: row.fileId })) } catch { /* fall through */ }
      }
    }
    if (sources.length === 0) {
      const params = {}
      if (row.fileId) params.file_id = row.fileId
      if (row.file) params.file = row.file
      if (Object.keys(params).length > 0) {
        try { add(await client.call('get_file', params)) } catch { /* no download source */ }
      }
    }
    return [...new Set(sources)]
  }

  /**
   * Download one media row, trying its direct segment URL first and then a
   * fresh OneBot source. Successful rows become content-addressed local files;
   * failures are saved on the row and rethrown to the caller.
   * @param {any} row
   * @param {AbortSignal | undefined} signal
   */
  async #downloadMediaRow(row, signal) {
    if (this.config.mediaDownload !== true) throw new Error('QQ media download is disabled (mediaDownload=false)')
    const table = this.domain.table('media')
    const options = {
      maxBytes: this.config.mediaMaxBytes,
      timeoutMs: this.config.mediaTimeoutMs,
      signal,
    }
    if (typeof row.path === 'string' && row.path.length > 0) {
      try {
        const info = await fs.stat(row.path)
        if (info.isFile() && (row.bytes === undefined || info.size === row.bytes)) {
          const ready = compact({ ...row, status: 'downloaded' })
          await table.put(row.id, ready)
          return ready
        }
      } catch { /* the cached file vanished: download again */ }
    }
    const tried = new Set()
    let lastError
    const trySources = async sources => {
      for (const source of sources) {
        if (typeof source !== 'string' || source.length === 0 || tried.has(source)) continue
        tried.add(source)
        try {
          const bytes = await readMediaSource(source, options)
          return await saveMediaBytes(this.mediaRoot, { kind: row.kind, name: row.name, bytes })
        } catch (error) {
          lastError = error
        }
      }
      return undefined
    }
    let saved = await trySources(this.#directMediaSources(row))
    if (saved === undefined) saved = await trySources(await this.#refreshMediaSources(row))
    if (saved === undefined) {
      const message = lastError === undefined ? 'no downloadable source was found for this attachment' : String(lastError.message ?? lastError)
      const failed = compact({
        ...row,
        path: undefined,
        mime: undefined,
        bytes: undefined,
        status: 'failed',
        error: clipUtf8(message, 500),
        updatedAt: Date.now(),
      })
      await table.put(row.id, failed)
      throw new Error(message)
    }
    const updated = compact({
      ...row,
      path: saved.path,
      mime: saved.mime,
      bytes: saved.bytes,
      status: 'downloaded',
      error: undefined,
      updatedAt: Date.now(),
    })
    await table.put(row.id, updated)
    return updated
  }

  /**
   * Tool-facing download by attachment id. Multiple ids are processed in
   * order and reported independently so one bad id does not hide the rest.
   * @param {string[]} ids
   * @param {AbortSignal | undefined} signal
   */
  async downloadAttachments(ids, signal) {
    const results = []
    const seen = new Set()
    const table = this.domain.table('media')
    for (const rawId of Array.isArray(ids) ? ids : []) {
      const id = String(rawId ?? '').trim()
      if (id.length === 0 || seen.has(id)) continue
      seen.add(id)
      const row = table.get(id)
      if (row === undefined) {
        results.push({ id, ok: false, error: `unknown QQ attachment id: ${id}` })
        continue
      }
      if (this.config.mediaDownload !== true) {
        results.push({ id, ok: false, error: 'QQ media download is disabled (mediaDownload=false)' })
        continue
      }
      try {
        const updated = await this.#downloadMediaRow(row, signal)
        results.push(compact({
          id,
          ok: true,
          kind: updated.kind,
          name: updated.name,
          size: updated.size,
          bytes: updated.bytes,
          path: updated.path,
          mime: updated.mime,
        }))
      } catch (error) {
        results.push({ id, ok: false, error: clipUtf8(String(error?.message ?? error), 500) })
      }
    }
    return { results }
  }

  /**
   * Fetch messages from NapCat's server-side history for a known chat. The
   * local ledger remains the default qq_chat history source; this method is
   * opt-in via source: "remote". Self-authored messages are included.
   * @param {string} chatKey
   * @param {{ limit?: number, messageSeq?: string }} [options]
   */
  async fetchRemoteHistory(chatKey, options = {}) {
    if (this.client === undefined || this.client.ready !== true) {
      throw new Error('OneBot is not connected; remote QQ history is unavailable')
    }
    const { kind, id } = parseChatKey(chatKey)
    const limit = options.limit ?? 20
    const action = kind === 'group' ? 'get_group_msg_history' : 'get_friend_msg_history'
    const params = kind === 'group'
      ? { group_id: Number(id), count: limit }
      : { user_id: Number(id), count: limit }
    if (options.messageSeq !== undefined && String(options.messageSeq).length > 0) {
      params.message_seq = String(options.messageSeq)
    }
    const data = await this.client.call(action, params)
    const messages = Array.isArray(data) ? data : Array.isArray(data?.messages) ? data.messages : []
    const rows = []
    for (const message of messages) {
      if (message === null || typeof message !== 'object') continue
      const sender = message.sender !== null && typeof message.sender === 'object' ? message.sender : {}
      const senderId = sender.user_id ?? message.user_id
      const record = normalizeMessageEvent({
        post_type: 'message',
        message_type: kind,
        ...(kind === 'group' ? { group_id: Number(id) } : {}),
        user_id: senderId,
        message_id: message.message_id ?? message.messageId,
        time: message.time ?? message.timeMs,
        message: message.message ?? message.raw_message ?? '',
        sender,
      }, { selfId: this.client.selfId ?? '', now: Date.now(), includeSelf: true })
      if (record === null) continue
      record.chatKey = chatKey
      record.addressed = false
      await this.#rememberAttachments(record)
      const messageSeq = message.message_seq ?? message.messageSeq
      const reactions = normalizeReactionSnapshot(message.emoji_likes_list)
      rows.push(compact({
        messageId: record.messageId,
        senderId: record.senderId,
        senderName: record.senderName,
        timeMs: record.timeMs,
        text: record.text,
        replyTo: record.replyTo,
        attachments: record.attachments,
        reactions: reactions.length > 0 ? reactions : undefined,
        messageSeq: messageSeq === undefined ? undefined : String(messageSeq),
      }))
    }
    return rows
  }

  /**
   * Accept a pending QQ group invitation through set_group_add_request. This
   * changes group membership, so the current QQ envelope must be entirely from
   * the owner (owner private chat or owner-only @); a non-owner, mixed digest
   * or non-QQ notice is rejected before any OneBot action is called.
   *
  * @param {{ flag?: string | number, groupId?: string | number, groupName?: string }} input
   */
  async acceptGroupInvite(input = {}) {
    if (!isOwnerDirectQqRequest(this.currentInboundText)) {
      const error = new Error(
        `permission denied: accept_group_invite is allowed only when the current QQ message is entirely from the owner (QQ ${OWNER_QQ}), `
        + 'and is a direct owner private chat or owner-addressed message; non-owner messages, group digests and non-QQ notices are rejected',
      )
      error.code = 'GROUP_INVITE_FORBIDDEN'
      throw error
    }
    return await this.#acceptGroupInviteNow(input)
  }

  /** @param {{ flag?: string | number, groupId?: string | number, groupName?: string }} input */
  async #acceptGroupInviteNow(input = {}) {
    if (this.client === undefined) throw new Error('OneBot client is not configured (check transport/wsUrl)')
    const flag = groupInviteFlag(input.flag)
    let groupId
    if (input.groupId !== undefined && input.groupId !== null && String(input.groupId).trim().length > 0) {
      groupId = positiveNumericId(input.groupId)
      if (groupId === undefined) throw new Error('group_id must be a QQ group number')
    }
    const rawGroupName = typeof input.groupName === 'string' ? input.groupName.replace(/\s+/g, ' ').trim() : ''
    const groupName = rawGroupName.length > 0 ? rawGroupName.slice(0, 120) : undefined

    const before = await this.#groupListBestEffort()
    if (groupId !== undefined && before !== undefined) {
      const existing = before.find(group => group.groupId === groupId)
      if (existing !== undefined) {
        return { status: 'confirmed', accepted: false, alreadyMember: true, joined: true, group: existing }
      }
    }

    let data
    let accepted = false
    try {
      data = await this.client.call(
        'set_group_add_request',
        { flag, sub_type: 'invite', approve: true },
        { timeoutMs: Math.max(Number(this.config.actionTimeoutMs) || 15_000, 15_000) },
      )
      accepted = true
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : ''
      const errorText = clipUtf8(String(error?.message ?? error), 800)
      if (code === 'ONEBOT_TIMEOUT' || code === 'ONEBOT_DISCONNECTED') {
        const after = await this.#groupListBestEffort()
        const verified = this.#resolveJoinedGroup(after, before, groupId, groupName)
        if (verified.joined === true) {
          return {
            status: 'confirmed',
            accepted: true,
            alreadyMember: false,
            joined: true,
            ...(verified.group === undefined ? {} : { group: verified.group }),
            note: 'set_group_add_request did not return a definitive response, but get_group_list now shows the joined group',
          }
        }
        return {
          status: 'uncertain',
          ...(verified.group === undefined ? {} : { group: verified.group }),
          ...(verified.joined === undefined ? {} : { joined: verified.joined }),
          ...(verified.note === undefined ? {} : { note: verified.note }),
          error: errorText,
        }
      }
      return {
        status: 'failed',
        accepted: false,
        alreadyMember: false,
        ...(groupId === undefined ? {} : { group: { groupId, ...(groupName === undefined ? {} : { groupName }) } }),
        error: errorText,
      }
    }

    if (groupId === undefined) {
      groupId = positiveNumericId(data?.group_id ?? data?.groupId ?? data?.group?.group_id ?? data?.group?.groupId)
    }
    const after = await this.#groupListBestEffort()
    const verified = this.#resolveJoinedGroup(after, before, groupId, groupName)
    const group = verified.group
      ?? (groupId === undefined ? undefined : { groupId, ...(groupName === undefined ? {} : { groupName }) })
    return {
      status: 'confirmed',
      accepted: true,
      alreadyMember: false,
      ...(verified.joined === undefined ? {} : { joined: verified.joined }),
      ...(group === undefined ? {} : { group }),
      ...(verified.note === undefined ? {} : { note: verified.note }),
    }
  }

  /** Best-effort membership verification; a failed read never invalidates an accept. */
  async #groupListBestEffort() {
    if (this.client === undefined || this.client.ready !== true) return undefined
    try {
      const data = await this.client.call('get_group_list', {}, {
        timeoutMs: Math.max(Number(this.config.actionTimeoutMs) || 15_000, 30_000),
      })
      if (!Array.isArray(data)) {
        this.log('warn', 'get_group_list returned an unexpected response while verifying a group invitation')
        return undefined
      }
      return normalizeGroups(data)
    } catch (error) {
      this.log('warn', `could not verify a group invitation with get_group_list: ${String(error?.message ?? error)}`)
      return undefined
    }
  }

  /**
   * Resolve the group that was joined after a successful accept. A supplied
   * group_id is preferred; a before/after diff catches a mismatched group id
   * and lets flag-only calls still identify the newly joined group.
   * @param {any[] | undefined} after
   * @param {any[] | undefined} before
   * @param {string | undefined} groupId
   * @param {string | undefined} fallbackName
   */
  #resolveJoinedGroup(after, before, groupId, fallbackName) {
    const prior = new Set(Array.isArray(before) ? before.map(group => group.groupId) : [])
    const added = Array.isArray(after) && Array.isArray(before)
      ? after.filter(group => !prior.has(group.groupId))
      : []
    let group
    let joined
    let note
    if (Array.isArray(after)) {
      if (groupId !== undefined) {
        group = after.find(candidate => candidate.groupId === groupId)
        if (group === undefined && added.length > 0) {
          group = added[0]
          note = `accepted invitation, but the newly joined group (${group.groupId}) does not match supplied group_id (${groupId})`
        }
        joined = group !== undefined
        if (!joined) note = 'set_group_add_request succeeded, but get_group_list does not show the group yet'
      } else if (Array.isArray(before)) {
        if (added.length > 0) {
          group = added[0]
          joined = true
          if (added.length > 1) note = `accepted invitation, but ${added.length} groups newly appeared in get_group_list; inspect qq_contacts groups`
        } else {
          joined = false
        }
      } else {
        note = 'set_group_add_request succeeded, but membership could not be verified without a previous get_group_list'
      }
    } else {
      note = 'set_group_add_request succeeded, but get_group_list is unavailable'
    }
    if (group === undefined && groupId !== undefined) {
      group = { groupId, ...(fallbackName === undefined ? {} : { groupName: fallbackName }) }
    }
    return { group, joined, note }
  }

  /**
   * Owner-only QQ group administration. Every action is checked against the
   * current direct QQ envelope at call time; mutating calls additionally
   * verify the logged-in bot is owner/admin in the target group.
   *
   * @param {{ action: string, groupId?: string | number, userId?: string | number, duration?: number,
   *   messageId?: string | number, content?: string, pinned?: boolean, card?: string, title?: string,
   *   rejectAddRequest?: boolean, enable?: boolean, confirm?: boolean }} input
   */
  async groupAdmin(input = {}) {
    if (!isOwnerDirectQqRequest(this.currentInboundText)) {
      const error = new Error(
        `permission denied: qq_group_admin is allowed only for a direct owner private chat or owner-addressed QQ message (owner QQ ${OWNER_QQ}); `
        + 'non-owner requests, group digests (even owner-only digests) and non-QQ notifications are rejected',
      )
      error.code = 'GROUP_ADMIN_FORBIDDEN'
      throw error
    }
    if (this.client === undefined) throw new Error('OneBot client is not configured (check transport/wsUrl)')
    const action = typeof input.action === 'string' ? input.action.trim() : ''
    const groupId = positiveNumericId(input.groupId)
    if (groupId === undefined) throw new Error('group_id must be a QQ group number')

    switch (action) {
      case 'status': return await this.#groupAdminStatus(groupId)
      case 'member_info': return await this.#groupAdminMemberInfo(groupId, input)
      case 'shut_list': return await this.#groupAdminShutList(groupId)
      case 'notices': return await this.#groupAdminNotices(groupId)
      case 'mute': return await this.#groupAdminMute(groupId, input)
      case 'kick': return await this.#groupAdminKick(groupId, input)
      case 'recall': return await this.#groupAdminRecall(groupId, input)
      case 'announce': return await this.#groupAdminAnnounce(groupId, input)
      case 'set_card': return await this.#groupAdminSetCard(groupId, input)
      case 'set_title': return await this.#groupAdminSetTitle(groupId, input)
      case 'whole_ban': return await this.#groupAdminWholeBan(groupId, input)
      default: throw new Error(`unknown qq_group_admin action: ${action}`)
    }
  }

  #groupAdminTimeoutMs() {
    return Math.max(Number(this.config.actionTimeoutMs) || 15_000, 30_000)
  }

  async #groupAdminCall(action, params) {
    return await this.client.call(action, params, { timeoutMs: this.#groupAdminTimeoutMs() })
  }

  async #getGroupAdminMember(groupId, userId, noCache = true) {
    const data = await this.#groupAdminCall('get_group_member_info', {
      group_id: Number(groupId),
      user_id: Number(userId),
      no_cache: noCache,
    })
    return normalizeAdminMember(data)
  }

  async #requireGroupAdmin(groupId, context) {
    const selfId = positiveNumericId(this.client?.selfId)
    if (selfId === undefined) throw new Error('the logged-in QQ account is unknown; cannot verify group administrator permission')
    const member = await this.#getGroupAdminMember(groupId, selfId, true)
    if (!groupRoleCanManage(member.role)) {
      const recall = context?.action === 'recall'
      const error = new Error(recall
        ? `permission denied: the bot is not an administrator in group ${groupId} (role=${member.role || 'unknown'}, level=${member.level ?? 'unknown'}); `
          + `recalling another member's message (or a message not verified as its own) requires owner/admin. `
          + 'Recalling the bot\'s own message does not require admin; this message was not proven to be its own and delete_msg was not sent'
        : `the bot is not an administrator in group ${groupId} (role=${member.role || 'unknown'}, level=${member.level ?? 'unknown'}); no admin action was sent`)
      error.code = 'GROUP_ADMIN_REQUIRED'
      if (recall) {
        error.details = {
          reason: 'other_message_requires_admin',
          groupId,
          messageId: context.messageId,
          role: member.role || 'unknown',
          level: member.level ?? 'unknown',
        }
      }
      throw error
    }
    return member
  }

  async #groupAdminOperation(action, params) {
    try {
      const data = await this.#groupAdminCall(action, params)
      return { ok: true, data }
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : ''
      return {
        ok: false,
        uncertain: code === 'ONEBOT_TIMEOUT' || code === 'ONEBOT_DISCONNECTED',
        ...groupAdminError(error, action),
      }
    }
  }

  /** @param {Record<string, any>} entry */
  async #auditGroupAdmin(entry) {
    const now = Date.now()
    const dir = path.dirname(this.config.historyFile)
    const file = path.join(dir, 'group-admin-audit.jsonl')
    const record = {
      time: now,
      timeIso: formatLocalIso(now),
      actorSessionId: this.sessionId,
      ...entry,
    }
    try {
      await fs.mkdir(dir, { recursive: true })
      await fs.appendFile(file, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 })
    } catch (error) {
      this.log('warn', `could not append group-admin audit record: ${String(error?.message ?? error)}`)
    }
  }

  /** @param {string} groupId @param {any} input */
  #groupAdminUserId(input) {
    const userId = positiveNumericId(input.userId)
    if (userId === undefined) throw new Error('user_id must be a QQ number')
    return userId
  }

  async #groupAdminStatus(groupId) {
    const selfId = positiveNumericId(this.client?.selfId)
    if (selfId === undefined) throw new Error('the logged-in QQ account is unknown')
    const bot = await this.#getGroupAdminMember(groupId, selfId, true)
    let group
    let groupError
    try {
      group = normalizeGroupAdminInfo(await this.#groupAdminCall('get_group_info', { group_id: Number(groupId) }))
    } catch (error) {
      groupError = String(error?.message ?? error)
    }
    let atAllRemain
    let atAllRemainError
    try {
      atAllRemain = normalizeAtAllRemain(await this.#groupAdminCall('get_group_at_all_remain', { group_id: Number(groupId) }))
    } catch (error) {
      atAllRemainError = String(error?.message ?? error)
    }
    return {
      ok: true,
      action: 'status',
      groupId,
      ...(group === undefined ? {} : { group }),
      bot,
      canManage: groupRoleCanManage(bot.role),
      ...(atAllRemain === undefined ? {} : { atAllRemain }),
      ...(groupError === undefined ? {} : { groupError }),
      ...(atAllRemainError === undefined ? {} : { atAllRemainError }),
    }
  }

  async #groupAdminMemberInfo(groupId, input) {
    const userId = this.#groupAdminUserId(input)
    const member = await this.#getGroupAdminMember(groupId, userId, true)
    return { ok: true, action: 'member_info', groupId, userId, member }
  }

  async #groupAdminShutList(groupId) {
    const data = await this.#groupAdminCall('get_group_shut_list', { group_id: Number(groupId) })
    return { ok: true, action: 'shut_list', groupId, members: normalizeGroupShutList(data) }
  }

  async #groupAdminNotices(groupId) {
    const data = await this.#groupAdminCall('_get_group_notice', { group_id: Number(groupId) })
    return { ok: true, action: 'notices', groupId, notices: normalizeGroupNotices(data) }
  }

  /** @param {any} call @param {Record<string, any>} meta */
  async #groupAdminApiFailure(call, meta) {
    const { ok: _ok, uncertain, ...errorInfo } = call
    const result = {
      ok: false,
      status: uncertain ? 'uncertain' : 'failed',
      ...meta,
      ...errorInfo,
    }
    await this.#auditGroupAdmin({ ...meta, status: result.status, error: result.error })
    return result
  }

  async #groupAdminMute(groupId, input) {
    const userId = this.#groupAdminUserId(input)
    const duration = Number(input.duration)
    if (!Number.isInteger(duration) || duration < 0 || duration > 2_592_000) {
      throw new Error('duration must be an integer number of seconds from 0 (unmute) to 2592000 (30 days)')
    }
    await this.#requireGroupAdmin(groupId)
    const call = await this.#groupAdminOperation('set_group_ban', {
      group_id: Number(groupId),
      user_id: Number(userId),
      duration,
    })
    if (!call.ok) return await this.#groupAdminApiFailure(call, { action: 'mute', groupId, userId, duration })

    let verified
    let verificationError
    try {
      const members = normalizeGroupShutList(await this.#groupAdminCall('get_group_shut_list', { group_id: Number(groupId) }))
      const present = members.some(member => member.userId === userId)
      verified = duration === 0 ? !present : present
    } catch (error) {
      verificationError = String(error?.message ?? error)
    }
    const result = {
      ok: true,
      status: verified === false ? 'unverified' : 'confirmed',
      action: 'mute',
      groupId,
      userId,
      duration,
      ...(verified === undefined ? {} : { verified }),
      ...(verified === false ? { note: 'set_group_ban returned success but get_group_shut_list does not reflect the requested change yet' } : {}),
      ...(verificationError === undefined ? {} : { verificationError }),
    }
    await this.#auditGroupAdmin({
      action: 'mute', groupId, userId, duration, status: result.status, ...(verified === undefined ? {} : { verified }),
    })
    return result
  }

  async #groupAdminKick(groupId, input) {
    const userId = this.#groupAdminUserId(input)
    const rejectAddRequest = input.rejectAddRequest === true
    if (input.confirm !== true) {
      const result = {
        ok: false,
        status: 'confirmation_required',
        action: 'kick',
        groupId,
        userId,
        rejectAddRequest,
        message: 'Kicking a member is destructive. Ask the owner for explicit confirmation before retrying with confirm:true; nothing was sent.',
      }
      await this.#auditGroupAdmin({ action: 'kick', groupId, userId, rejectAddRequest, status: 'confirmation_required' })
      return result
    }
    await this.#requireGroupAdmin(groupId)
    const params = {
      group_id: Number(groupId),
      user_id: Number(userId),
      ...(rejectAddRequest ? { reject_add_request: true } : {}),
    }
    const call = await this.#groupAdminOperation('set_group_kick', params)
    if (!call.ok) return await this.#groupAdminApiFailure(call, { action: 'kick', groupId, userId, rejectAddRequest })
    const result = { ok: true, status: 'confirmed', action: 'kick', groupId, userId, rejectAddRequest }
    await this.#auditGroupAdmin({ action: 'kick', groupId, userId, rejectAddRequest, status: 'confirmed' })
    return result
  }

  async #groupAdminWholeBan(groupId, input) {
    if (typeof input.enable !== 'boolean') throw new Error('enable must be true or false')
    const enable = input.enable
    if (enable && input.confirm !== true) {
      const result = {
        ok: false,
        status: 'confirmation_required',
        action: 'whole_ban',
        groupId,
        enable,
        message: 'Enabling whole-group mute affects everyone. Ask the owner for explicit confirmation before retrying with confirm:true; nothing was sent.',
      }
      await this.#auditGroupAdmin({ action: 'whole_ban', groupId, enable, status: 'confirmation_required' })
      return result
    }
    await this.#requireGroupAdmin(groupId)
    const call = await this.#groupAdminOperation('set_group_whole_ban', { group_id: Number(groupId), enable })
    if (!call.ok) return await this.#groupAdminApiFailure(call, { action: 'whole_ban', groupId, enable })

    let verified
    let verificationError
    try {
      const group = normalizeGroupAdminInfo(await this.#groupAdminCall('get_group_info', { group_id: Number(groupId) }))
      if (typeof group.wholeBan === 'boolean') verified = group.wholeBan === enable
    } catch (error) {
      verificationError = String(error?.message ?? error)
    }
    const result = {
      ok: true,
      status: verified === false ? 'unverified' : 'confirmed',
      action: 'whole_ban',
      groupId,
      enable,
      ...(verified === undefined ? {} : { verified }),
      ...(verified === false ? { note: 'set_group_whole_ban returned success but get_group_info does not reflect the requested whole-ban state yet' } : {}),
      ...(verificationError === undefined ? {} : { verificationError }),
    }
    await this.#auditGroupAdmin({
      action: 'whole_ban', groupId, enable, status: result.status, ...(verified === undefined ? {} : { verified }),
    })
    return result
  }

  /**
   * Owner-only QQ recall shared by qq_chat action="recall" and the legacy
   * qq_group_admin recall action. The chat key selects a group or private
   * chat; the archive/get_msg lookup proves the message belongs there and
   * whether the bot sent it. Own messages need no admin; another member's
   * group message still requires the bot to be owner/admin. Private chats
   * only allow recalling the bot's own messages.
   *
   * @param {{ chat?: string, messageId?: string | number }} input
   */
  async recallMessage(input = {}) {
    if (!isOwnerDirectQqRequest(this.currentInboundText)) {
      const error = new Error(
        `permission denied: recall is allowed only when the current QQ message is entirely from the owner (QQ ${OWNER_QQ}), `
        + 'and is a direct owner private chat or owner-addressed message; non-owner messages, group digests and non-QQ notices are rejected',
      )
      error.code = 'RECALL_FORBIDDEN'
      throw error
    }
    if (this.client === undefined) throw new Error('OneBot client is not configured (check transport/wsUrl)')
    const rawChat = typeof input.chat === 'string' ? input.chat.trim() : ''
    let parsed
    try { parsed = parseChatKey(rawChat) } catch { parsed = undefined }
    const peerId = parsed === undefined ? undefined : positiveNumericId(parsed.id)
    if (parsed === undefined || peerId === undefined) {
      throw new Error('chat must be private:<QQ number> or group:<group number> for recall')
    }
    const address = { kind: parsed.kind, id: peerId }
    const chat = `${address.kind}:${address.id}`
    const messageId = recallMessageId(input.messageId)
    const groupFields = address.kind === 'group' ? { groupId: address.id } : {}
    const message = await this.#recallMessageInfo(address, chat, messageId)
    if (message.lookup !== undefined) {
      return await this.#groupAdminApiFailure(message.lookup, {
        action: 'recall',
        chat,
        ...groupFields,
        messageId,
        note: address.kind === 'group'
          ? 'could not verify the message belongs to this group; delete_msg was not called'
          : 'could not verify the message belongs to this private chat; delete_msg was not called',
      })
    }
    if (!message.belongs) {
      throw new Error(`message_id ${messageId} was not verified to belong to ${address.kind === 'group' ? `group ${address.id}` : chat}; delete_msg was not called`)
    }
    if (!message.isSelf) {
      if (address.kind === 'group') {
        await this.#requireGroupAdmin(address.id, { action: 'recall', messageId })
      } else {
        const error = new Error('permission denied: in a private chat only the bot\'s own messages can be recalled; this message was not verified as its own. delete_msg was not sent')
        error.code = 'RECALL_FORBIDDEN'
        error.details = { reason: 'private_message_not_self', chat, messageId }
        throw error
      }
    }

    const call = await this.#groupAdminOperation('delete_msg', { message_id: messageId })
    if (!call.ok) {
      const meta = { action: 'recall', chat, ...groupFields, messageId }
      const ageMs = message.timeMs === undefined ? undefined : Math.max(0, Date.now() - message.timeMs)
      if (message.timeMs !== undefined) meta.messageTimeMs = message.timeMs
      if (ageMs !== undefined) meta.ageSec = Math.round(ageMs / 1000)
      if (call.uncertain === true) {
        meta.reason = 'recall_uncertain'
        meta.message = 'NapCat did not confirm whether the recall succeeded (timeout or disconnected); the message may or may not have been removed'
      } else if (message.isSelf && ageMs !== undefined && ageMs > 120_000) {
        meta.reason = 'recall_window_expired'
        meta.message = `the bot's own message is ${meta.ageSec} seconds old, outside the normal 2-minute self-recall window; QQ refused delete_msg. This is not an administrator-permission error`
      } else if (message.isSelf) {
        meta.reason = 'recall_failed'
        meta.message = 'delete_msg failed for the bot own message inside the normal 2-minute window; this is not an administrator-permission error; the upstream wording is preserved below'
      } else {
        meta.reason = 'recall_failed'
        meta.message = 'delete_msg failed after verifying owner/admin permission; the upstream wording is preserved below'
      }
      return await this.#groupAdminApiFailure(call, meta)
    }
    const result = {
      ok: true,
      status: 'confirmed',
      action: 'recall',
      chat,
      ...groupFields,
      messageId,
      self: message.isSelf,
    }
    await this.#auditGroupAdmin({
      action: 'recall', chat, ...groupFields, messageId, status: 'confirmed', self: message.isSelf,
    })
    const stickerCombo = await this.#advanceStickerComboMiss(chat, 'recall')
    if (stickerCombo !== undefined) result.stickerCombo = stickerCombo
    return result
  }

  async #recallMessageInfo(address, chat, messageId) {
    const selfId = positiveNumericId(this.client?.selfId)
    const archived = this.historyStore?.findMessage(chat, messageId)
    if (archived !== undefined) {
      const senderId = String(archived.senderId ?? '').trim()
      const timeMs = Number(archived.timeMs)
      return {
        belongs: true,
        source: 'archive',
        senderId,
        isSelf: archived.isSelf === true || (selfId !== undefined && senderId === selfId),
        ...(Number.isFinite(timeMs) && timeMs > 0 ? { timeMs } : {}),
      }
    }

    const lookup = await this.#groupAdminOperation('get_msg', { message_id: messageId })
    if (!lookup.ok) return { lookup }
    const message = lookup.data
    let senderId = ''
    let isSelf = false
    if (address.kind === 'group') {
      const messageGroupId = message?.group_id ?? message?.groupId
      if (messageGroupId === undefined || String(messageGroupId) !== address.id) {
        return { belongs: false, source: 'get_msg' }
      }
      const rawSender = message?.sender?.user_id ?? message?.sender?.userId
        ?? message?.sender_id ?? message?.senderId
        ?? message?.user_id ?? message?.userId
      senderId = rawSender === undefined || rawSender === null ? '' : String(rawSender).trim()
      isSelf = message?.is_self === true
        || message?.isSelf === true
        || message?.post_type === 'message_sent'
        || message?.message_sent_type === 'self'
        || (selfId !== undefined && senderId === selfId)
    } else {
      const messageType = message?.message_type ?? message?.messageType
      if (messageType !== undefined && messageType !== 'private') return { belongs: false, source: 'get_msg' }
      if (message?.group_id !== undefined || message?.groupId !== undefined) return { belongs: false, source: 'get_msg' }
      const privateInfo = this.#recallPrivateMessageInfo(message, selfId)
      if (privateInfo.peerId === undefined || privateInfo.peerId !== address.id) {
        return { belongs: false, source: 'get_msg' }
      }
      senderId = privateInfo.senderId === undefined ? '' : String(privateInfo.senderId)
      isSelf = privateInfo.isSelf
    }
    const seconds = Number(message?.time)
    const timeMs = Number.isFinite(seconds) && seconds > 0 ? Math.trunc(seconds * 1000) : undefined
    return {
      belongs: true,
      source: 'get_msg',
      senderId,
      isSelf,
      ...(timeMs === undefined ? {} : { timeMs }),
    }
  }

  /** Resolve the peer and self-authorship of a private get_msg result. */
  #recallPrivateMessageInfo(message, selfId) {
    const sender = message?.sender !== null && typeof message?.sender === 'object' ? message.sender : {}
    const senderId = positiveNumericId(sender.user_id ?? sender.userId ?? message?.sender_id ?? message?.senderId)
    const explicitPeer = positiveNumericId(
      message?.peer_id ?? message?.peerId ?? message?.target_id ?? message?.targetId
        ?? message?.target_uin ?? message?.targetUin ?? message?.friend_id ?? message?.friendId,
    )
    const topUserId = positiveNumericId(message?.user_id ?? message?.userId)
    const flagsSelf = message?.is_self === true
      || message?.isSelf === true
      || message?.post_type === 'message_sent'
      || message?.message_sent_type === 'self'
    const isSelf = flagsSelf || (selfId !== undefined && senderId === selfId)
    let peerId = explicitPeer === selfId ? undefined : explicitPeer
    if (peerId === undefined) {
      if (isSelf) {
        if (topUserId !== undefined && topUserId !== selfId) peerId = topUserId
      } else if (senderId !== undefined) {
        peerId = senderId
      } else if (topUserId !== undefined && topUserId !== selfId) {
        peerId = topUserId
      }
    }
    return { peerId, senderId, isSelf }
  }

  async #groupAdminRecall(groupId, input) {
    return await this.recallMessage({ chat: `group:${groupId}`, messageId: input.messageId })
  }

  async #groupAdminAnnounce(groupId, input) {
    const content = typeof input.content === 'string' ? input.content.trim() : ''
    if (content.length === 0) throw new Error('content is required for announce')
    if (Array.from(content).length > 5_000) throw new Error('announcement content is longer than 5000 characters')
    const pinned = input.pinned === true
    await this.#requireGroupAdmin(groupId)
    const call = await this.#groupAdminOperation('_send_group_notice', {
      group_id: Number(groupId),
      content,
      pinned: pinned ? 1 : 0,
      type: 1,
      confirm_required: 1,
      is_show_edit_card: 0,
      tip_window_type: 0,
    })
    if (!call.ok) {
      const { ok: _ok, uncertain, ...errorInfo } = call
      const result = { ok: false, status: uncertain ? 'uncertain' : 'failed', action: 'announce', groupId, pinned, ...errorInfo }
      await this.#auditGroupAdmin({
        action: 'announce', groupId, pinned, contentChars: Array.from(content).length, status: result.status, error: result.error,
      })
      return result
    }
    const result = { ok: true, status: 'confirmed', action: 'announce', groupId, pinned, contentChars: Array.from(content).length }
    await this.#auditGroupAdmin({
      action: 'announce',
      groupId,
      pinned,
      contentChars: Array.from(content).length,
      contentPreview: content.replace(/\s+/g, ' ').slice(0, 120),
      status: 'confirmed',
    })
    return result
  }

  async #groupAdminSetCard(groupId, input) {
    const userId = this.#groupAdminUserId(input)
    if (typeof input.card !== 'string') throw new Error('card must be a string (use an empty string to clear it)')
    const card = input.card
    await this.#requireGroupAdmin(groupId)
    const call = await this.#groupAdminOperation('set_group_card', {
      group_id: Number(groupId),
      user_id: Number(userId),
      card,
    })
    if (!call.ok) return await this.#groupAdminApiFailure(call, { action: 'set_card', groupId, userId, card })

    let verified
    let verificationError
    let observedCard
    try {
      const member = await this.#getGroupAdminMember(groupId, userId, true)
      observedCard = member.card ?? ''
      verified = observedCard === card
    } catch (error) {
      verificationError = String(error?.message ?? error)
    }
    const result = {
      ok: true,
      status: verified === false ? 'unverified' : 'confirmed',
      action: 'set_card',
      groupId,
      userId,
      card,
      ...(verified === undefined ? {} : { verified }),
      ...(observedCard === undefined ? {} : { observedCard }),
      ...(verified === false ? { note: 'set_group_card returned success but get_group_member_info with no_cache=true still shows a different card' } : {}),
      ...(verificationError === undefined ? {} : { verificationError }),
    }
    await this.#auditGroupAdmin({
      action: 'set_card', groupId, userId, card, status: result.status, ...(verified === undefined ? {} : { verified }),
    })
    return result
  }

  async #groupAdminSetTitle(groupId, input) {
    const userId = this.#groupAdminUserId(input)
    if (typeof input.title !== 'string') throw new Error('title must be a string (use an empty string to clear it)')
    const title = input.title.trim()
    await this.#requireGroupAdmin(groupId)
    let titleBefore
    try {
      titleBefore = (await this.#getGroupAdminMember(groupId, userId, true)).title
    } catch { /* the set call below will report a missing member or other real error */ }
    const call = await this.#groupAdminOperation('set_group_special_title', {
      group_id: Number(groupId),
      user_id: Number(userId),
      special_title: title,
    })
    if (!call.ok) {
      const failure = await this.#groupAdminApiFailure(call, { action: 'set_title', groupId, userId, title })
      return { ...failure, ...(titleBefore === undefined ? {} : { titleBefore }) }
    }

    let titleAfter
    let verified = false
    let attempts = 0
    for (let attempt = 0; attempt < 3; attempt++) {
      attempts = attempt + 1
      try {
        titleAfter = (await this.#getGroupAdminMember(groupId, userId, true)).title
        if (titleAfter === title) {
          verified = true
          break
        }
      } catch { /* verification is best effort; the RPC itself already succeeded */ }
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 300))
    }
    const result = {
      ok: true,
      status: verified ? 'confirmed' : 'unverified',
      action: 'set_title',
      groupId,
      userId,
      title,
      applied: verified,
      verified,
      attempts,
      ...(titleBefore === undefined ? {} : { titleBefore }),
      ...(titleAfter === undefined ? {} : { titleAfter }),
      ...(verified ? {} : {
        note: 'NapCat returned success for set_group_special_title, but get_group_member_info with no_cache=true did not show the requested title after retries. NapCat returns after sending the OIDB request without checking whether QQ applied it; this indicates the change was not applied rather than only a plugin cache hit. Possible causes include insufficient permission or the server ignoring a self/admin target, but it is not proof of a QQNT-version limitation.',
      }),
    }
    await this.#auditGroupAdmin({
      action: 'set_title', groupId, userId, title, status: result.status, applied: verified, attempts,
    })
    return result
  }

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
   * Move the plugin-owned state files when a working directory changes.
   * Only MEMORY.md, PERSONA.md and the media/sticker cache directories move;
   * unrelated project files are never touched.
   * @param {string} nextRoot
   */
  async #migrateWorkspaceRoot(nextRoot) {
    const oldRoot = this.workspaceRoot
    if (oldRoot === nextRoot) return undefined
    try {
      const [oldReal, nextReal] = await Promise.all([fs.realpath(oldRoot), fs.realpath(nextRoot)])
      if (oldReal === nextReal) {
        this.#applyWorkspaceRoot(nextRoot)
        return undefined
      }
    } catch { /* proceed with the normal migration below */ }
    await this.stickerMigration.catch(() => {})
    const summary = {
      migrated: true,
      from: oldRoot,
      to: nextRoot,
      stateFiles: [],
      directories: [],
      errors: [],
    }
    const memoryTarget = memoryPath(nextRoot, this.config.memoryFile)
    const personaTarget = personaPath(nextRoot, this.config.personaFile)
    const mediaTarget = resolveMediaRoot(nextRoot, this.config.mediaDir)
    const stickerTarget = resolveMediaRoot(nextRoot, this.config.stickerDir)
    const oldStickerRoot = this.lastStickerRoot
    for (const [kind, from, to] of [
      ['memory', this.memoryPath, memoryTarget],
      ['persona', this.personaPath, personaTarget],
    ]) {
      try {
        summary.stateFiles.push({ kind, ...(await moveFileSafely(from, to)) })
      } catch (error) {
        summary.errors.push({ path: from, message: String(error?.message ?? error) })
      }
    }
    for (const [kind, from, to] of [
      ['media', this.mediaRoot, mediaTarget],
      ['stickers', oldStickerRoot, stickerTarget],
    ]) {
      if (from === to) continue
      try {
        const stats = await moveDirectoryContents(from, to)
        summary.directories.push({ kind, ...stats })
        summary.errors.push(...stats.errors)
      } catch (error) {
        summary.errors.push({ path: from, message: String(error?.message ?? error) })
      }
    }
    this.#applyWorkspaceRoot(nextRoot)
    try { await fs.mkdir(this.mediaRoot, { recursive: true }) } catch (error) {
      summary.errors.push({ path: this.mediaRoot, message: String(error?.message ?? error) })
    }
    try { await fs.mkdir(this.stickerRoot(), { recursive: true }) } catch (error) {
      summary.errors.push({ path: this.stickerRoot(), message: String(error?.message ?? error) })
    }
    await ensureMemoryFile(this.workspaceRoot, this.config.memoryFile)
    await this.syncPersonaMirror(true)
    await this.refreshMemory()
    try {
      await this.domain.table('meta').update(META_KEY, current => ({
        ...current,
        workspaceCwd: nextRoot,
        workspaceConfigCwd: this.config.cwd,
      }))
    } catch (error) {
      summary.errors.push({ path: this.workspaceRoot, message: `could not persist workspace root: ${String(error?.message ?? error)}` })
    }
    for (const error of summary.errors) {
      this.log('warn', `workspace migration problem at ${error.path}: ${error.message}`)
    }
    return summary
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
  async changeWorkingDirectory(agent, target, signal) {
    const service = lookupService(this.ctx, 'workingDirectory') ?? (agent?.ctx ? lookupService(agent.ctx, 'workingDirectory') : undefined)
    if (service === undefined || typeof service.get !== 'function' || typeof service.set !== 'function') {
      throw new Error('the DSH working-directory service is unavailable in this profile')
    }
    const session = agent?.session
    if (session === undefined) throw new Error('no supervisor session is available')
    if (target === undefined || target === null || String(target).length === 0) {
      return { cwd: service.get(session) }
    }
    if (this.workspaceSwitch !== undefined) {
      throw workspaceEditError('WORKSPACE_BUSY', 'a workspace switch is in progress; do not change the working directory until it finishes')
    }
    const previous = service.get(session)
    const cwd = await service.set(agent, String(target), signal)
    const migration = await this.#migrateWorkspaceRoot(cwd)
    return { cwd, previous, ...(migration === undefined ? {} : { migration }) }
  }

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
  finalizeQqChatToolContent(exec, result) {
    try {
      if (!isAbortedQqChatOutbound(exec, result)) return undefined
      if (String(exec?.agent?.id ?? '') !== String(this.sessionId ?? '')) return undefined
      const callId = typeof exec?.callId === 'string' ? exec.callId : ''
      const receipt = callId.length > 0
        ? this.domain?.table?.('receipts')?.get?.(`${this.sessionId}:${callId}`)
        : undefined
      return [{ type: 'text', text: JSON.stringify(buildInterruptedOutboundContent(exec, receipt)) }]
    } catch {
      return undefined
    }
  }

  #styleGateSettings() {
    return {
      maxChars: this.config.styleMaxChars,
      maxConsecutiveText: this.config.styleMaxConsecutiveText,
    }
  }

  #rollbackStyleText(chatKey) {
    const current = this.styleTextStreak.get(chatKey) ?? 0
    if (current <= 1) this.styleTextStreak.delete(chatKey)
    else this.styleTextStreak.set(chatKey, current - 1)
  }

  /** Serialize per-runtime combo read/modify/write; independent chats stay independent. */
  #withStickerCombo(run) {
    const next = this.stickerComboQueue.then(run, run)
    this.stickerComboQueue = next.then(() => undefined, () => undefined)
    return next
  }

  /**
   * Count a confirmed sticker send. A pure same-image send continues a
   * positive streak (1,2,3...); a different image restarts at 1. Any sticker
   * after a broken/negative combo returns to positive 1. A caption with a
   * sticker also starts at 1, matching the old caption rule.
   */
  async #recordStickerCombo({ chatKey, hash, name, continueStreak = true }) {
    try {
      return await this.#withStickerCombo(async () => {
        const table = this.domain?.table?.('sticker_combos')
        if (table === undefined) return undefined
        const current = table.get(chatKey)
        const previousCount = Number.isSafeInteger(current?.count) ? current.count : 0
        const count = continueStreak === true && current?.stickerHash === hash && previousCount > 0
          ? previousCount + 1
          : 1
        await table.put(chatKey, {
          chatKey,
          stickerHash: hash,
          stickerName: name,
          count,
          updatedAt: Date.now(),
          lastAction: 'sticker',
        })
        return count
      })
    } catch (error) {
      this.log('warn', `could not persist sticker combo for ${chatKey}: ${String(error?.message ?? error)}`)
      return undefined
    }
  }

  /**
   * A confirmed non-sticker send/file/poke/recall advances the negative
   * combo. The first miss after a positive streak breaks it to 0; further
   * consecutive misses in that chat go -1, -2, ... . Sending any sticker
   * later restarts the positive combo at 1. Only successful actions reach
   * here, so failed/uncertain sends never change the combo.
   *
   * @returns {Promise<number|undefined>} the new signed count, for the receipt
   */
  async #advanceStickerComboMiss(chatKey, reason = 'other') {
    try {
      return await this.#withStickerCombo(async () => {
        const table = this.domain?.table?.('sticker_combos')
        if (table === undefined) return undefined
        const current = table.get(chatKey)
        const previous = Number.isSafeInteger(current?.count) ? current.count : 0
        // A chat with no combo record yet simply starts at 0 on its first
        // miss; only repeated misses after a recorded 0 go -1, -2, ... .
        const count = current === undefined || current === null ? 0 : previous > 0 ? 0 : previous - 1
        await table.put(chatKey, {
          chatKey,
          stickerHash: '',
          stickerName: '',
          count,
          updatedAt: Date.now(),
          lastAction: reason,
        })
        return count
      })
    } catch (error) {
      this.log('warn', `could not advance sticker combo for ${chatKey}: ${String(error?.message ?? error)}`)
      return undefined
    }
  }

  /**
   * @param {{ chat: string, text?: string, sticker?: string, replyTo?: string, at?: (string|number)[], callId?: string, signal?: AbortSignal, allowLong?: boolean }} input
   */
  async sendQQ(input) {
    if (this.client === undefined) throw new Error('OneBot client is not configured (check transport/wsUrl)')
    const chat = parseChatKey(input.chat)
    const chatKey = `${chat.kind}:${chat.id}`
    const text = typeof input.text === 'string' ? input.text : ''
    const stickerName = input.sticker === undefined || input.sticker === null ? '' : String(input.sticker).trim()
    const sticker = stickerName.length > 0 ? await this.#readStickerForSend(stickerName) : undefined
    if (text.trim().length === 0 && sticker === undefined) {
      throw new Error('send requires non-whitespace text or a sticker name')
    }
    const replyTo = input.replyTo === undefined || input.replyTo === null || String(input.replyTo).length === 0 ? undefined : String(input.replyTo)
    const atRaw = input.at === undefined ? [] : input.at
    if (!Array.isArray(atRaw)) throw new Error('at must be an array of QQ user ids')
    if (atRaw.length > 0 && chat.kind !== 'group') throw new Error('at can only be used in a group chat')
    if (atRaw.length > 20) throw new Error('at accepts at most 20 users')
    const at = [...new Set(atRaw.map(value => String(value)))]
    for (const id of at) if (!/^\d+$/.test(id)) throw new Error(`invalid QQ id in at: ${id}`)

    const history = this.domain.table('history').get(chatKey)?.items ?? []
    let replyExcerpt
    if (replyTo !== undefined) {
      const quoted = history.find(item => item.messageId === replyTo)
        ?? this.historyStore?.findMessage(chatKey, replyTo)
      if (quoted === undefined) {
        throw new Error(`reply_to ${replyTo} was not found in the recorded history of ${chatKey}; quote a recorded message or omit reply_to`)
      }
      replyExcerpt = clipUtf8(quoted.text, 600)
    }
    const parts = text.trim().length > 0 ? this.splitOutgoing(text) : ['']
    if (parts.length === 0) throw new Error('text is empty')
    const callId = typeof input.callId === 'string' && input.callId.length > 0 ? input.callId : `nocall-${randomUUID()}`
    const key = `${this.sessionId}:${callId}`
    const stickerIdentity = sticker === undefined
      ? null
      : { file: sticker.file, hash: createHash('sha256').update(sticker.bytes).digest('hex') }
    const argsHash = createHash('sha256')
      .update(JSON.stringify({ chat: chatKey, text, sticker: stickerIdentity, replyTo: replyTo ?? null, at }))
      .digest('hex')
    const receipts = this.domain.table('receipts')
    const existing = receipts.get(key)
    if (existing !== undefined) {
      if (existing.argsHash !== argsHash) throw new Error('this tool call id was already used with different arguments')
      if (existing.result !== undefined) {
        this.#archiveOutgoingParts({
          chatKey,
          parts,
          sticker,
          replyTo,
          replyExcerpt,
          receiptKey: key,
          sentParts: existing.parts ?? [],
          sentAt: existing.updatedAt ?? Date.now(),
        })
        this.#noteSendResult(existing.result)
        this.#noteOutboundSuccess(existing.result)
        return { ...existing.result, cached: true }
      }
      return {
        status: 'uncertain',
        chat: chatKey,
        parts: existing.parts ?? [],
        error: 'a previous attempt with this call id did not complete; check the chat before sending again',
      }
    }

    const hasText = text.trim().length > 0
    // The style gate is optional and off by default. While it is off, text
    // length and consecutive-text counts neither block nor accumulate.
    if (hasText && this.config.styleGateEnabled === true) {
      assertQqStyleSendAllowed({
        text,
        allowLong: input.allowLong === true,
        priorTextCount: this.styleTextStreak.get(chatKey) ?? 0,
        ...this.#styleGateSettings(),
      })
    } else if (hasText) {
      this.styleTextStreak.delete(chatKey)
    }

    let styleReserved = false
    if (hasText && this.config.styleGateEnabled === true) {
      // Reserve synchronously so concurrent sends cannot both pass the same
      // last allowed slot. A definitely failed attempt releases it below.
      const priorTextCount = this.styleTextStreak.get(chatKey) ?? 0
      assertQqStyleSendAllowed({
        text,
        allowLong: input.allowLong === true,
        priorTextCount,
        ...this.#styleGateSettings(),
      })
      this.styleTextStreak.set(chatKey, priorTextCount + 1)
      styleReserved = true
    }

    const startedAt = Date.now()
    const receipt = {
      key,
      argsHash,
      status: 'pending',
      parts: [],
      createdAt: startedAt,
      updatedAt: startedAt,
    }
    try {
      await receipts.put(key, receipt)
    } catch (error) {
      if (styleReserved) this.#rollbackStyleText(chatKey)
      throw error
    }

    const sentParts = []
    let status = 'confirmed'
    let failure
    for (let index = 0; index < parts.length; index++) {
      if (input.signal?.aborted) {
        failure = `cancelled before part ${index + 1}`
        break
      }
      const segments = []
      if (index === 0 && replyTo !== undefined) segments.push({ type: 'reply', data: { id: replyTo } })
      if (index === 0 && at.length > 0) {
        for (const id of at) segments.push({ type: 'at', data: { qq: id } })
        if (!/^\s/.test(parts[index])) segments.push({ type: 'text', data: { text: ' ' } })
      }
      if (index === 0 && sticker !== undefined) {
        segments.push({ type: 'image', data: { file: `base64://${sticker.bytes.toString('base64')}`, sub_type: 1 } })
      }
      if (parts[index].length > 0) segments.push({ type: 'text', data: { text: parts[index] } })
      const action = chat.kind === 'group' ? 'send_group_msg' : 'send_private_msg'
      const params = chat.kind === 'group'
        ? { group_id: Number(chat.id), message: segments }
        : { user_id: Number(chat.id), message: segments }
      try {
        const data = await this.client.call(action, params)
        const sentAt = Date.now()
        sentParts.push({
          index,
          ok: true,
          ...(data?.message_id === undefined || data?.message_id === null ? {} : { messageId: String(data.message_id) }),
        })
        this.#archiveOutgoingParts({
          chatKey,
          parts,
          sticker,
          replyTo,
          replyExcerpt,
          receiptKey: key,
          sentParts: [sentParts[sentParts.length - 1]],
          sentAt,
        })
      } catch (error) {
        const code = error?.code ?? ''
        const uncertain = code === 'ONEBOT_TIMEOUT' || code === 'ONEBOT_DISCONNECTED'
        sentParts.push({ index, ok: false, ...(uncertain ? { uncertain: true } : {}), error: clipUtf8(String(error?.message ?? error), 500) })
        failure = String(error?.message ?? error)
        break
      }
    }
    const okCount = sentParts.filter(part => part.ok).length
    if (failure === undefined) status = 'confirmed'
    else if (okCount === 0) status = sentParts.some(part => part.uncertain) ? 'uncertain' : 'failed'
    else status = 'partial'
    if (failure === undefined && okCount !== parts.length) status = 'partial'

    const result = {
      status,
      chat: chatKey,
      ...(sticker === undefined ? {} : { sticker: { name: sticker.name, file: sticker.file } }),
      parts: sentParts.map(part => part.uncertain === true
        ? { index: part.index, ok: false, uncertain: true, error: part.error }
        : part),
      ...(okCount > 0 ? { messageIds: sentParts.filter(part => part.ok && part.messageId !== undefined).map(part => part.messageId) } : {}),
      ...(failure === undefined ? {} : { error: clipUtf8(failure, 800) }),
    }
    if (okCount > 0) {
      if (sticker !== undefined) {
        const count = await this.#recordStickerCombo({
          chatKey,
          hash: stickerIdentity.hash,
          name: sticker.name,
          continueStreak: text.trim().length === 0,
        })
        if (count !== undefined) result.stickerCombo = count
      } else {
        const count = await this.#advanceStickerComboMiss(chatKey, 'text')
        if (count !== undefined) result.stickerCombo = count
      }
    }
    const updated = {
      ...receipt,
      status,
      parts: sentParts,
      ...(failure === undefined ? {} : { error: clipUtf8(failure, 800) }),
      updatedAt: Date.now(),
      result,
    }
    await receipts.put(key, updated)
    this.#noteSendResult(result)
    this.#noteOutboundSuccess(result)
    if (styleReserved && status === 'failed') this.#rollbackStyleText(chatKey)
    return result
  }

  /**
   * Upload a local regular file into a QQ private chat or group file storage.
   * Private chats use upload_private_file and groups use upload_group_file.
   * A confirmed upload is archived as an isSelf message with a file attachment;
   * the upload is also remembered briefly so protocol-side echo events can be
   * recognized and ignored.
   *
   * @param {{ chat: string, file: string, name?: string, agent?: any, callId?: string }} input
   */
  async sendFile(input = {}) {
    if (this.client === undefined) throw new Error('OneBot client is not configured (check transport/wsUrl)')
    const chat = parseChatKey(input.chat)
    const chatKey = `${chat.kind}:${chat.id}`
    authorizeFileSendTarget(this.currentInboundText, chatKey)

    const rawPath = typeof input.file === 'string' ? input.file.trim() : ''
    if (rawPath.length === 0) throw new Error('file must be a path to a local file')
    const absolute = path.resolve(this.#currentDirectory(input.agent), rawPath)
    let stats
    try {
      stats = await fs.stat(absolute)
    } catch (error) {
      throw new Error(`file is not accessible: ${String(error?.message ?? error)}`)
    }
    if (!stats.isFile()) throw new Error(`file is not a regular file: ${absolute}`)
    if (!Number.isFinite(stats.size) || stats.size < 0) throw new Error('could not determine file size')
    const maxBytes = Number(this.config.fileSendMaxBytes)
    if (Number.isFinite(maxBytes) && stats.size > maxBytes) {
      throw new Error(`file is ${stats.size} bytes, over the ${maxBytes}-byte fileSendMaxBytes limit`)
    }

    let displayName = path.basename(absolute)
    if (input.name !== undefined && input.name !== null) {
      const requested = String(input.name).trim()
      if (requested.length > 0) {
        if (requested === '.' || requested === '..' || /[\\/]/.test(requested)) {
          throw new Error('name must be a file name, not a path')
        }
        if (/[\u0000-\u001f\u007f]/.test(requested)) throw new Error('name contains control characters')
        if (Array.from(requested).length > 255) throw new Error('name is longer than 255 characters')
        displayName = requested
      }
    }
    if (displayName.length === 0) throw new Error('file name is empty')

    const callId = typeof input.callId === 'string' && input.callId.length > 0
      ? input.callId
      : `nocall-${randomUUID()}`
    const key = `${this.sessionId}:${callId}`
    const argsHash = createHash('sha256')
      .update(JSON.stringify({ action: 'send_file', chat: chatKey, file: absolute, name: displayName }))
      .digest('hex')
    const receipts = this.domain.table('receipts')
    const existing = receipts.get(key)
    if (existing !== undefined) {
      if (existing.argsHash !== argsHash) throw new Error('this tool call id was already used with different arguments')
      if (existing.result !== undefined) {
        this.#rememberOutboundFileFromResult(existing.result, existing.updatedAt ?? Date.now())
        this.#noteOutboundSuccess(existing.result)
        return { ...existing.result, cached: true }
      }
      this.#rememberOutboundFile({
        chatKey,
        name: displayName,
        size: stats.size,
        expiresAt: Date.now() + OUTBOUND_FILE_ECHO_TTL_MS,
      })
      return {
        action: 'send_file',
        status: 'uncertain',
        chat: chatKey,
        file: { name: displayName, size: stats.size },
        error: 'a previous attempt with this call id did not complete; check the chat before sending again',
      }
    }

    const startedAt = Date.now()
    const receipt = { key, argsHash, status: 'pending', parts: [], createdAt: startedAt, updatedAt: startedAt }
    await receipts.put(key, receipt)
    const action = chat.kind === 'group' ? 'upload_group_file' : 'upload_private_file'
    const params = chat.kind === 'group'
      ? { group_id: Number(chat.id), file: absolute, name: displayName }
      : { user_id: Number(chat.id), file: absolute, name: displayName }

    let data
    try {
      data = await this.client.call(action, params, { timeoutMs: this.config.fileSendTimeoutMs })
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : ''
      const status = code === 'ONEBOT_TIMEOUT' || code === 'ONEBOT_DISCONNECTED' ? 'uncertain' : 'failed'
      const errorText = clipUtf8(String(error?.message ?? error), 800)
      const result = {
        action: 'send_file',
        status,
        chat: chatKey,
        file: { name: displayName, size: stats.size },
        error: errorText,
      }
      await receipts.put(key, { ...receipt, status, error: errorText, updatedAt: Date.now(), result })
      if (status === 'uncertain') {
        this.#rememberOutboundFile({
          chatKey,
          name: displayName,
          size: stats.size,
          expiresAt: Date.now() + OUTBOUND_FILE_ECHO_TTL_MS,
        })
      }
      return result
    }

    const nested = data !== null && typeof data === 'object' && data.data !== null && typeof data.data === 'object'
      ? data.data
      : {}
    const idValue = value => typeof value === 'string' && value.trim().length > 0
      ? value.trim()
      : typeof value === 'number' && Number.isFinite(value) ? String(value) : undefined
    const fileId = idValue(data?.file_id ?? data?.fileId ?? nested.file_id ?? nested.fileId)
    const messageId = idValue(data?.message_id ?? data?.messageId ?? nested.message_id ?? nested.messageId)
    const sentAt = Date.now()
    const stickerCombo = await this.#advanceStickerComboMiss(chatKey, 'file')
    const result = {
      action: 'send_file',
      status: 'confirmed',
      chat: chatKey,
      file: { name: displayName, size: stats.size },
      ...(fileId === undefined ? {} : { fileId }),
      ...(messageId === undefined ? {} : { messageId }),
      ...(stickerCombo === undefined ? {} : { stickerCombo }),
      sentAt,
    }
    await receipts.put(key, { ...receipt, status: 'confirmed', updatedAt: sentAt, result })
    this.#noteOutboundSuccess(result)
    this.#rememberOutboundFile({
      chatKey,
      name: displayName,
      size: stats.size,
      ...(fileId === undefined ? {} : { fileId }),
      expiresAt: sentAt + OUTBOUND_FILE_ECHO_TTL_MS,
    })
    this.#archiveOutgoingFile({
      chatKey,
      name: displayName,
      size: stats.size,
      path: absolute,
      receiptKey: key,
      fileId,
      messageId,
      sentAt,
    })
    return result
  }

  /**
   * @param {{ chatKey: string, name?: string, size?: number, fileId?: string, expiresAt?: number }} input
   */
  #rememberOutboundFile(input) {
    const now = Date.now()
    this.recentOutboundFiles = this.recentOutboundFiles.filter(entry => entry.expiresAt > now)
    const expiresAt = Number.isFinite(input.expiresAt) ? input.expiresAt : now + OUTBOUND_FILE_ECHO_TTL_MS
    if (expiresAt <= now) return
    this.recentOutboundFiles.push({
      chatKey: String(input.chatKey ?? ''),
      ...(typeof input.name === 'string' && input.name.length > 0 ? { name: input.name } : {}),
      ...(Number.isFinite(input.size) ? { size: input.size } : {}),
      ...(typeof input.fileId === 'string' && input.fileId.length > 0 ? { fileId: input.fileId } : {}),
      expiresAt,
    })
    if (this.recentOutboundFiles.length > MAX_RECENT_OUTBOUND_FILES) {
      this.recentOutboundFiles.splice(0, this.recentOutboundFiles.length - MAX_RECENT_OUTBOUND_FILES)
    }
  }

  /** @param {any} result @param {number} at */
  #rememberOutboundFileFromResult(result, at) {
    if (result?.action !== 'send_file') return
    if (result.status !== 'confirmed' && result.status !== 'uncertain') return
    const time = Number.isFinite(at) ? at : Date.now()
    this.#rememberOutboundFile({
      chatKey: typeof result.chat === 'string' ? result.chat : '',
      ...(typeof result.file?.name === 'string' ? { name: result.file.name } : {}),
      ...(Number.isFinite(result.file?.size) ? { size: result.file.size } : {}),
      ...(typeof result.fileId === 'string' ? { fileId: result.fileId } : {}),
      expiresAt: time + OUTBOUND_FILE_ECHO_TTL_MS,
    })
  }

  /**
   * True when an inbound message is just a protocol-side echo of a file this
   * plugin recently uploaded. Prefer an exact file id; when an implementation
   * omits or changes the id, fall back to the same name/size in the same chat
   * during the short echo window.
   * @param {any} record
   */
  #isOutboundFileEcho(record) {
    const attachments = Array.isArray(record?.attachments) ? record.attachments : []
    if (attachments.length === 0 || !attachments.every(attachment => attachment?.kind === 'file')) return false
    const now = Date.now()
    this.recentOutboundFiles = this.recentOutboundFiles.filter(entry => entry.expiresAt > now)
    if (this.recentOutboundFiles.length === 0) return false
    return attachments.some(attachment =>
      this.recentOutboundFiles.some(entry => {
        if (entry.chatKey !== record.chatKey) return false
        if (entry.fileId !== undefined && attachment.fileId !== undefined) {
          return entry.fileId === String(attachment.fileId)
        }
        if (entry.name === undefined || entry.name !== attachment.name) return false
        if (entry.size !== undefined && attachment.size !== undefined) return entry.size === attachment.size
        return true
      }),
    )
  }

  /**
   * Archive a confirmed file upload as a supervisor-authored message. Failure
   * to archive must never turn an already successful upload into an error.
   * @param {{ chatKey: string, name: string, size: number, path: string, receiptKey: string, fileId?: string, messageId?: string, sentAt: number }} input
   */
  #archiveOutgoingFile(input) {
    const store = this.historyStore
    const selfId = this.client?.selfId
    if (store === undefined || typeof selfId !== 'string' || selfId.length === 0) return
    const selfName = typeof this.client?.selfName === 'string' && this.client.selfName.length > 0
      ? this.client.selfName
      : selfId
    const chat = this.domain?.table('chats')?.get?.(input.chatKey)
    const messageId = input.messageId ?? `local-out-file-${createHash('sha1')
      .update(`${input.receiptKey}\u0000${input.fileId ?? input.name}`)
      .digest('hex')
      .slice(0, 20)}`
    const attachmentId = `out-file-${createHash('sha1')
      .update(`${input.receiptKey}\u0000${input.path}`)
      .digest('hex')
      .slice(0, 16)}`
    try {
      store.insert({
        chatKey: input.chatKey,
        chatName: typeof chat?.name === 'string' ? chat.name : undefined,
        senderId: selfId,
        senderName: selfName,
        messageId,
        timeMs: input.sentAt,
        text: `[文件: ${input.name}]`,
        addressed: false,
        isSelf: true,
        attachments: [{
          id: attachmentId,
          kind: 'file',
          name: input.name,
          size: input.size,
          path: input.path,
          status: 'downloaded',
        }],
      })
    } catch (error) {
      this.log('warn', `could not archive sent QQ file ${input.chatKey}/${input.name}: ${String(error?.message ?? error)}`)
    }
  }

  /**
   * Send a NapCat OneBot extension poke. `send_poke` takes user_id and, for a
   * group poke, group_id. Pokes have no message id/receipt, so a transport
   * timeout is reported as uncertain rather than retried automatically.
   *
   * @param {{ chat: string, userId?: string | number }} input
   */
  async sendPoke(input = {}) {
    if (this.client === undefined) throw new Error('OneBot client is not configured (check transport/wsUrl)')
    const chat = parseChatKey(input.chat)
    const chatKey = `${chat.kind}:${chat.id}`
    let provided = ''
    if (input.userId !== undefined && input.userId !== null) {
      provided = String(input.userId).trim()
      if (provided.length > 0 && !/^[1-9]\d*$/.test(provided)) {
        throw new Error('user_id must be a QQ number')
      }
    }
    let userId
    if (chat.kind === 'group') {
      if (provided.length === 0) throw new Error('group poke requires user_id (the QQ to poke)')
      userId = provided
    } else {
      if (provided.length > 0 && provided !== chat.id) {
        throw new Error('a private poke targets the chat peer; omit user_id or use that QQ')
      }
      userId = chat.id
    }
    const params = {
      user_id: Number(userId),
      ...(chat.kind === 'group' ? { group_id: Number(chat.id) } : {}),
    }
    try {
      await this.client.call('send_poke', params)
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : ''
      if (code === 'ONEBOT_TIMEOUT' || code === 'ONEBOT_DISCONNECTED') {
        return {
          status: 'uncertain',
          chat: chatKey,
          user_id: userId,
          error: clipUtf8(String(error?.message ?? error), 800),
        }
      }
      throw new Error(`send_poke failed: ${String(error?.message ?? error)}`)
    }
    const stickerCombo = await this.#advanceStickerComboMiss(chatKey, 'poke')
    const result = {
      status: 'confirmed',
      chat: chatKey,
      user_id: userId,
      ...(stickerCombo === undefined ? {} : { stickerCombo }),
    }
    this.#noteOutboundSuccess(result)
    return result
  }

  /**
   * Add or remove an emoji reaction on one message (NapCat set_msg_emoji_like).
   * Permission follows the qq_chat chat-scope model: the owner envelope may act
   * in any chat; a non-owner only in their own private chat or the group of the
   * current message. The target message must be proven to belong to that chat
   * (archive first, get_msg fallback) so a reaction cannot land in another chat.
   * Reactions are idempotent, so no durable send receipt is kept.
   *
   * @param {{ chat: string, messageId: string|number, emoji: string, set?: boolean }} input
   */
  async reactToMessage(input = {}) {
    if (this.client === undefined) throw new Error('OneBot client is not configured (check transport/wsUrl)')
    const chat = parseChatKey(input.chat)
    const chatKey = `${chat.kind}:${chat.id}`
    const scope = resolveHistoryScope(this.currentInboundText)
    authorizeHistoryChat(scope, chatKey)
    const messageId = recallMessageId(input.messageId)
    if (!/^\d+$/.test(messageId)) throw new Error('react message_id must be a numeric QQ message id')
    const { emojiId, emojiType, emoji } = resolveReactionEmoji(input.emoji)
    if (input.set !== undefined && typeof input.set !== 'boolean') throw new Error('set must be a boolean (true adds, false removes)')
    const set = input.set !== false

    const info = await this.#recallMessageInfo({ kind: chat.kind, id: chat.id }, chatKey, messageId)
    if (info.lookup !== undefined) {
      return {
        status: 'uncertain',
        chat: chatKey,
        message_id: messageId,
        emoji,
        emoji_id: emojiId,
        emoji_type: emojiType,
        set,
        error: 'could not verify the message belongs to this chat; set_msg_emoji_like was not called',
      }
    }
    if (!info.belongs) {
      throw new Error(`message_id ${messageId} was not verified to belong to ${chatKey}; set_msg_emoji_like was not called`)
    }

    try {
      await this.client.call('set_msg_emoji_like', { message_id: messageId, emoji_id: emojiId, set }, { timeoutMs: 10_000 })
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : ''
      if (code === 'ONEBOT_TIMEOUT' || code === 'ONEBOT_DISCONNECTED') {
        return {
          status: 'uncertain',
          chat: chatKey,
          message_id: messageId,
          emoji,
          emoji_id: emojiId,
          emoji_type: emojiType,
          set,
          error: clipUtf8(String(error?.message ?? error), 800),
        }
      }
      throw new Error(`set_msg_emoji_like failed: ${String(error?.message ?? error)}`)
    }
    return {
      status: 'confirmed',
      chat: chatKey,
      message_id: messageId,
      emoji,
      emoji_id: emojiId,
      emoji_type: emojiType,
      set,
    }
  }

  /**
   * Durably record parts whose OneBot send RPC already returned a success
   * message_id. A receipt replay may call this again; the archive primary key
   * makes that idempotent. Archiving failures are logged and never turn an
   * already-sent QQ message into a failed send.
   *
   * @param {{
   *   chatKey: string,
   *   parts: string[],
   *   sticker?: { name: string, file: string, path?: string, ext?: string, bytes: Buffer },
   *   replyTo?: string,
   *   replyExcerpt?: string,
   *   receiptKey: string,
   *   sentParts: any[],
   *   sentAt: number,
   * }} input
   */
  #archiveOutgoingParts(input) {
    const store = this.historyStore
    const selfId = this.client?.selfId
    if (store === undefined || typeof selfId !== 'string' || selfId.length === 0) return
    const selfName = typeof this.client?.selfName === 'string' && this.client.selfName.length > 0
      ? this.client.selfName
      : selfId
    const chat = this.domain?.table('chats')?.get?.(input.chatKey)
    for (const part of input.sentParts) {
      if (part?.ok !== true) continue
      const index = Number.isInteger(part.index) ? part.index : 0
      const sticker = index === 0 ? input.sticker : undefined
      let text = typeof input.parts[index] === 'string' ? input.parts[index] : ''
      if (sticker !== undefined) {
        const placeholder = `[表情包: ${sticker.name}]`
        text = text.length > 0 ? `${text} ${placeholder}` : placeholder
      }
      const archivedId = part.messageId === undefined || part.messageId === null || String(part.messageId).length === 0
        ? `local-out-${createHash('sha1').update(`${input.receiptKey}\u0000${index}`).digest('hex').slice(0, 20)}`
        : String(part.messageId)
      const attachments = sticker === undefined
        ? []
        : [{
            id: `out-sticker-${createHash('sha1').update(sticker.bytes).digest('hex').slice(0, 16)}`,
            kind: 'image',
            name: sticker.file ?? `${sticker.name}${sticker.ext ?? ''}`,
            size: sticker.bytes.length,
            ...(typeof sticker.path === 'string' ? { path: sticker.path } : {}),
            status: 'downloaded',
          }]
      try {
        store.insert({
          chatKey: input.chatKey,
          chatName: typeof chat?.name === 'string' ? chat.name : undefined,
          senderId: selfId,
          senderName: selfName,
          messageId: archivedId,
          timeMs: input.sentAt,
          text,
          addressed: false,
          isSelf: true,
          ...(index === 0 && input.replyTo !== undefined ? { replyTo: input.replyTo } : {}),
          ...(index === 0 && input.replyExcerpt !== undefined ? { replyExcerpt: input.replyExcerpt } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
        })
      } catch (error) {
        this.log('warn', `could not archive sent QQ message ${input.chatKey}/${archivedId}: ${String(error?.message ?? error)}`)
      }
    }
  }

  splitOutgoing(text) {
    return splitText(text, this.config.maxMessageChars)
  }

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
  // Memory helpers used by tools
  // -------------------------------------------------------------------------

  async refreshMemory() {
    try {
      const text = await readMemory(this.workspaceRoot, this.config.memoryFile)
      this.memoryText = clipUtf8(text, MEMORY_REFRESH_BYTES)
    } catch (error) {
      this.memoryText = ''
      this.log('warn', `memory read failed: ${String(error?.message ?? error)}`)
    }
  }

  async memoryRead() {
    await this.refreshMemory()
    const content = clipUtf8(this.memoryText.trim(), this.config.memoryMaxBytes)
    return { file: this.memoryPath, bytes: Buffer.byteLength(this.memoryText, 'utf8'), content }
  }

  async memoryAppend(text) {
    if (typeof text !== 'string' || text.trim().length === 0) throw new Error('text must contain non-whitespace characters')
    const result = await appendMemory(this.workspaceRoot, this.config.memoryFile, text, this.config.memoryMaxBytes)
    await this.refreshMemory()
    return { ...result, file: this.memoryPath }
  }

  /**
   * Append one complete Markdown table row (or rows) to the separate group-slang
   * table and immediately refresh its derived index. read/append above stay
   * MEMORY.md-only (the old qq_memory replace action was removed). The file
   * must exist and its configured slangFile must not be empty; we never
   * silently create a table without its header.
   *
   * @param {string} text
   */
  async memorySlangAppend(text) {
    if (typeof text !== 'string' || text.trim().length === 0) {
      throw new Error('text must contain non-whitespace characters')
    }
    const configured = String(this.config.slangFile ?? '').trim()
    if (configured.length === 0) {
      const error = new Error('slangFile is not configured; cannot write the group-slang table')
      error.code = 'SLANG_NOT_CONFIGURED'
      throw error
    }
    const slangPath = path.isAbsolute(configured) ? path.normalize(configured) : path.resolve(this.workspaceRoot, configured)
    try {
      await fs.access(slangPath)
    } catch {
      const error = new Error(`group-slang table not found: ${slangPath}; create it with a Markdown header (词条/含义) first`)
      error.code = 'SLANG_FILE_NOT_FOUND'
      throw error
    }
    const store = this.#getMemorySearchStore()
    if (store?.slang === undefined) {
      const error = new Error('group-slang index source is not configured; cannot write the slang table')
      error.code = 'SLANG_NOT_CONFIGURED'
      throw error
    }
    const written = await appendMarkdownFile(slangPath, text, SLANG_APPEND_MAX_BYTES)
    let indexResult
    try {
      const ensured = await store.slang.ensureFresh()
      const status = await store.slang.status()
      indexResult = {
        indexed: status.indexed === true,
        chunks: Number.isFinite(status.chunks) ? status.chunks : 0,
        fresh: status.fresh === true,
        rebuilt: ensured.rebuilt === true,
        newChunks: Number.isFinite(ensured.newChunks) ? ensured.newChunks : 0,
        reusedChunks: Number.isFinite(ensured.reusedChunks) ? ensured.reusedChunks : 0,
      }
    } catch (error) {
      indexResult = {
        indexed: false,
        chunks: null,
        fresh: false,
        rebuilt: false,
        newChunks: 0,
        reusedChunks: 0,
        indexError: clipUtf8(String(error?.message ?? error), 500),
      }
    }
    return {
      ok: true,
      action: 'slang_append',
      source: 'slang',
      file: slangPath,
      ...written,
      ...indexResult,
    }
  }

  #memoryEmbeddingModelDir() {
    const configured = String(this.config.memoryEmbeddingModelDir ?? '').trim()
    return configured.length > 0
      ? (path.isAbsolute(configured) ? path.normalize(configured) : path.resolve(this.workspaceRoot, configured))
      : 'E:/models/qq-memory-embedding'
  }

  #getMemorySearchStore() {
    const modelDir = this.#memoryEmbeddingModelDir()
    const indexDir = path.dirname(this.config.historyFile)
    const memoryIndexFile = path.join(indexDir, 'memory-semantic-index.json')
    const configuredSlang = String(this.config.slangFile ?? '').trim()
    const slangPath = configuredSlang.length > 0
      ? (path.isAbsolute(configuredSlang) ? path.normalize(configuredSlang) : path.resolve(this.workspaceRoot, configuredSlang))
      : undefined
    const slangIndexFile = path.join(indexDir, 'slang-semantic-index.json')
    const key = JSON.stringify({ memoryPath: this.memoryPath, indexDir, modelDir, slangPath: slangPath ?? '' })
    if (this.memorySearchStore === undefined || this.memorySearchStoreKey !== key) {
      this.memorySearchStore = new MultiSourceMemorySearch({
        memoryPath: this.memoryPath,
        memoryIndexFile,
        ...(slangPath === undefined ? {} : { slangPath }),
        slangIndexFile,
        embedder: getLocalMemoryEmbedder(modelDir),
      })
      this.memorySearchStoreKey = key
    }
    return this.memorySearchStore
  }

  #historySemanticIndexFile() {
    return path.join(path.dirname(this.config.historyFile), 'history-semantic-index.sqlite')
  }

  #getHistorySemanticIndex() {
    if (this.config.historySemanticEnabled === false || this.historyStore === undefined) return undefined
    const modelDir = this.#memoryEmbeddingModelDir()
    const indexFile = this.#historySemanticIndexFile()
    const key = JSON.stringify({ historyFile: this.historyStore.file, indexFile, modelDir })
    if (this.historySemanticIndex === undefined || this.historySemanticIndexKey !== key) {
      this.historySemanticIndex = new HistorySemanticIndex({
        historyStore: this.historyStore,
        indexFile,
        embedder: getLocalMemoryEmbedder(modelDir),
        log: (level, message) => this.log(level, message),
      })
      this.historySemanticIndexKey = key
    }
    return this.historySemanticIndex
  }

  /**
   * Start the background history index and subscribe to archive inserts. A
   * failed index (for example a missing local model) is logged and left
   * unavailable; it never blocks plugin start, QQ delivery or memory recall.
   */
  async #setupHistorySemanticIndex() {
    try { this.offHistoryArchiveChange?.() } catch { /* ignore */ }
    this.offHistoryArchiveChange = undefined
    const index = this.#getHistorySemanticIndex()
    if (index === undefined) return
    try {
      await index.start()
      this.offHistoryArchiveChange = this.historyStore.onChange(() => index.notifyChanged())
    } catch (error) {
      this.historySemanticIndex = undefined
      this.historySemanticIndexKey = undefined
      this.log('warn', `history semantic index unavailable: ${String(error?.message ?? error)}`)
    }
  }

  /**
   * Read-only local semantic recall over MEMORY.md. The index is derived from
   * the current file and automatically refreshed; the memory file itself is
   * never edited here. No network or model provider is used; CPU ONNX only.
   * @param {{ query?: string, topK?: number, minSimilarity?: number, mode?: string }} input
   */
  async memorySearch(input = {}) {
    const result = await this.#getMemorySearchStore().search(input)
    return { ok: true, action: 'search', ...result }
  }

  async memorySearchStatus() {
    const result = await this.#getMemorySearchStore().status()
    const autoRecall = this.#autoMemoryRecallSettings()
    return {
      ok: true,
      action: 'status',
      ...result,
      autoRecall: {
        enabled: autoRecall.enabled,
        settings: {
          topK: autoRecall.topK,
          minSimilarity: autoRecall.minSimilarity,
          minScore: autoRecall.minScore,
          maxChars: autoRecall.maxChars,
          timeoutMs: autoRecall.timeoutMs,
          slangEnabled: autoRecall.slangEnabled,
          slangTopK: autoRecall.slangTopK,
          slangMinSimilarity: autoRecall.slangMinSimilarity,
          slangMinScore: autoRecall.slangMinScore,
        },
        last: this.lastAutoMemoryRecall ?? null,
      },
    }
  }

  async memoryReindex(input = {}) {
    const result = await this.#getMemorySearchStore().reindex(input)
    return { ok: true, action: 'reindex', ...result }
  }

  #autoMemoryRecallSettings() {
    const number = (value, fallback, min, max) => typeof value === 'number' && Number.isFinite(value)
      ? Math.min(max, Math.max(min, value))
      : fallback
    return {
      enabled: this.config.autoMemoryRecallEnabled !== false,
      topK: Math.trunc(number(this.config.autoMemoryRecallTopK, 3, 1, 5)),
      minSimilarity: number(this.config.autoMemoryRecallMinSimilarity, 0.55, 0.45, 0.95),
      minScore: number(this.config.autoMemoryRecallMinScore, 0.5, 0.3, 0.95),
      maxChars: Math.trunc(number(this.config.autoMemoryRecallMaxChars, 1600, 400, 4000)),
      timeoutMs: Math.trunc(number(this.config.autoMemoryRecallTimeoutMs, 3000, 500, 15000)),
      slangEnabled: this.config.autoMemoryRecallSlangEnabled !== false,
      slangTopK: Math.trunc(number(this.config.autoMemoryRecallSlangTopK, 1, 1, 2)),
      slangMinSimilarity: number(this.config.autoMemoryRecallSlangMinSimilarity, 0.45, 0.35, 0.95),
      slangMinScore: number(this.config.autoMemoryRecallSlangMinScore, 0.5, 0.3, 0.95),
    }
  }

  #autoHistoryRecallSettings() {
    const number = (value, fallback, min, max) => typeof value === 'number' && Number.isFinite(value)
      ? Math.min(max, Math.max(min, value))
      : fallback
    const memory = this.#autoMemoryRecallSettings()
    return {
      enabled: this.config.historySemanticEnabled !== false && this.config.autoHistoryRecallEnabled !== false,
      topK: Math.trunc(number(this.config.autoHistoryRecallTopK, 2, 1, 5)),
      minSimilarity: number(this.config.autoHistoryRecallMinSimilarity, 0.58, 0.45, 0.95),
      minScore: number(this.config.autoHistoryRecallMinScore, 0.55, 0.3, 0.95),
      maxChars: Math.trunc(number(this.config.autoHistoryRecallMaxChars, 1600, 400, 4000)),
      timeoutMs: memory.timeoutMs,
    }
  }

  #autoMemeRecallSettings() {
    const number = (value, fallback, min, max) => typeof value === 'number' && Number.isFinite(value)
      ? Math.min(max, Math.max(min, value))
      : fallback
    return {
      enabled: this.config.memeGalleryEnabled !== false
        && this.config.stickerEmbeddingEnabled !== false
        && this.config.autoMemeRecallEnabled !== false,
      topK: Math.trunc(number(this.config.autoMemeRecallTopK, 2, 1, 5)),
      maxChars: Math.trunc(number(this.config.autoMemeRecallMaxChars, 1_600, 400, 4_000)),
      timeoutMs: Math.trunc(number(this.config.autoMemeRecallTimeoutMs, 15_000, 200, 60_000)),
      imageMinScore: number(this.config.autoMemeRecallImageMinScore, 0.78, 0, 1),
      textMinScore: number(this.config.autoMemeRecallTextMinScore, 0.50, 0, 1),
    }
  }

  async #runAutoMemoryRecall(queries, settings) {
    const store = this.#getMemorySearchStore()
    const all = []
    let rebuilt = false
    let chunks
    const sourceStats = {}
    const warnings = []
    const hasSources = typeof store.searchSources === 'function'
    // Keep a few extra candidates per query so the heading-level automatic
    // dedupe can still surface a different (e.g. newer/pending) section.
    const candidateTopK = Math.min(10, settings.topK * 2 + 2)
    for (const query of queries) {
      if (hasSources) {
        const result = await store.searchSources({
          query,
          topK: candidateTopK,
          mode: 'hybrid',
          source: settings.slangEnabled ? 'all' : 'memory',
          minSimilarities: {
            memory: settings.minSimilarity,
            slang: settings.slangMinSimilarity,
          },
        })
        for (const [kind, found] of Object.entries(result.bySource ?? {})) {
          all.push(...found.results)
          if (found.index?.rebuilt === true) rebuilt = true
          const stat = sourceStats[kind] ?? { chunks: 0, rebuilt: false }
          if (Number.isSafeInteger(found.index?.chunks)) stat.chunks = found.index.chunks
          if (found.index?.rebuilt === true) stat.rebuilt = true
          sourceStats[kind] = stat
        }
        if (Array.isArray(result.warnings)) warnings.push(...result.warnings)
      } else {
        const result = await store.search({
          query,
          topK: candidateTopK,
          minSimilarity: settings.minSimilarity,
          mode: 'hybrid',
        })
        all.push(...result.results)
        rebuilt = rebuilt || result.index?.rebuilt === true
        chunks = result.index?.chunks
      }
    }
    if (hasSources) chunks = sourceStats.memory?.chunks
    const hits = selectAutoRecallHits(all, {
      minSimilarity: settings.minSimilarity,
      minScore: settings.minScore,
      topK: settings.topK,
      ...(hasSources ? {
        slang: {
          enabled: settings.slangEnabled,
          maxSlots: settings.slangTopK,
          minSimilarity: settings.slangMinSimilarity,
          minScore: settings.slangMinScore,
        },
      } : {}),
    })
    const rawTop = [...all]
      .sort((left, right) => Number(right.score) - Number(left.score)
        || Number(right.similarity) - Number(left.similarity)
        || String(left.id ?? '').localeCompare(String(right.id ?? ''), 'en', { numeric: true }))
      .slice(0, 3)
    return {
      hits,
      rawTop,
      rebuilt,
      chunks,
      queryCount: queries.length,
      ...(Object.keys(sourceStats).length > 0 ? { sources: sourceStats } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    }
  }

  /**
   * Automatic, per-wake recall for one normal QQ item. Called only from the
   * inbox pump before sessionController.prompt. It returns nothing on a miss,
   * disabled state, timeout or any local-model/index failure, so dispatch never
   * blocks on this optional enhancement. The underlying search may finish after
   * a timeout and keep the local model/index warm for the next wake.
   *
   * @param {{ id?: string, kind?: string, interrupt?: boolean, text?: string }} item
   * @returns {Promise<string | undefined>}
   */
  async #autoMemoryRecallForItem(item) {
    if (item?.kind !== 'digest' && !(item?.kind === 'immediate' && item?.interrupt === true)) return undefined
    const settings = this.#autoMemoryRecallSettings()
    const startedAt = Date.now()
    const base = { at: startedAt, trigger: item.kind }
    if (!settings.enabled) {
      this.lastAutoMemoryRecall = { ...base, outcome: 'disabled', queries: 0, durationMs: 0 }
      return undefined
    }
    const queries = autoRecallQueriesForItem(item)
    if (queries.length === 0) {
      this.lastAutoMemoryRecall = {
        ...base,
        outcome: 'skipped',
        reason: 'no-substantive-query',
        queries: 0,
        durationMs: Date.now() - startedAt,
      }
      return undefined
    }
    let timer
    try {
      const attempt = this.#runAutoMemoryRecall(queries, settings)
      const timeoutPromise = new Promise(resolve => {
        timer = setTimeout(() => resolve({ timeout: true }), settings.timeoutMs)
        timer.unref?.()
      })
      const outcome = await Promise.race([
        attempt.then(value => ({ value }), error => ({ error })),
        timeoutPromise,
      ])
      if (timer !== undefined) clearTimeout(timer)
      if (outcome.timeout === true) {
        this.lastAutoMemoryRecall = {
          ...base,
          outcome: 'timeout',
          queries: queries.length,
          durationMs: Date.now() - startedAt,
          timeoutMs: settings.timeoutMs,
        }
        this.log('warn', `auto memory recall timed out after ${settings.timeoutMs}ms; prompt sent without recall (queries=${queries.length})`)
        return undefined
      }
      if (outcome.error !== undefined) throw outcome.error
      const result = outcome.value
      const topForStatus = (result.hits.length > 0 ? result.hits : result.rawTop).slice(0, 3).map(hit => ({
        title: hit.title,
        source: hit.source,
        lineStart: hit.lineStart,
        lineEnd: hit.lineEnd,
        similarity: hit.similarity,
        score: hit.score,
        ...(hit.term === undefined ? {} : { term: hit.term }),
        ...(hit.section === undefined ? {} : { section: hit.section }),
        ...(hit.exactTermMatch === true ? { exactTermMatch: true } : {}),
        ...(hit.dateHint === undefined ? {} : { dateHint: hit.dateHint }),
        ...(hit.statusHint === undefined ? {} : { statusHint: hit.statusHint }),
      }))
      const extra = {
        ...(result.sources === undefined ? {} : { sources: result.sources }),
        ...(result.warnings === undefined ? {} : { warnings: result.warnings }),
      }
      if (result.hits.length === 0) {
        this.lastAutoMemoryRecall = {
          ...base,
          outcome: 'no-hit',
          queries: queries.length,
          returned: 0,
          durationMs: Date.now() - startedAt,
          ...(result.rebuilt ? { rebuilt: true } : {}),
          ...(result.chunks === undefined ? {} : { chunks: result.chunks }),
          ...extra,
          ...(topForStatus.length > 0 ? { top: topForStatus } : {}),
        }
        return undefined
      }
      const block = formatAutoMemoryRecallBlock(result.hits, {
        maxChars: settings.maxChars,
        memoryFile: this.config.memoryFile ?? 'MEMORY.md',
      })
      if (block === undefined) {
        this.lastAutoMemoryRecall = {
          ...base,
          outcome: 'budget',
          queries: queries.length,
          returned: result.hits.length,
          durationMs: Date.now() - startedAt,
          ...(result.rebuilt ? { rebuilt: true } : {}),
          ...(result.chunks === undefined ? {} : { chunks: result.chunks }),
          ...extra,
          top: topForStatus,
        }
        this.log('warn', `auto memory recall found ${result.hits.length} hit(s) but none fit the ${settings.maxChars}-character budget; prompt sent without recall`)
        return undefined
      }
      this.lastAutoMemoryRecall = {
        ...base,
        outcome: 'injected',
        queries: queries.length,
        returned: result.hits.length,
        injectedHits: block.includedCount,
        injectedChars: block.chars,
        durationMs: Date.now() - startedAt,
        ...(result.rebuilt ? { rebuilt: true } : {}),
        ...(result.chunks === undefined ? {} : { chunks: result.chunks }),
        ...extra,
        top: topForStatus,
      }
      this.log('info', `auto memory recall injected: trigger=${item.kind} queries=${queries.length} hits=${block.includedCount}/${result.hits.length} chars=${block.chars} durationMs=${Date.now() - startedAt}`)
      return block.text
    } catch (error) {
      if (timer !== undefined) clearTimeout(timer)
      this.lastAutoMemoryRecall = {
        ...base,
        outcome: 'error',
        queries: queries.length,
        durationMs: Date.now() - startedAt,
        error: clipUtf8(String(error?.message ?? error), 300),
      }
      this.log('warn', `auto memory recall skipped due to local error: ${String(error?.message ?? error)}`)
      return undefined
    }
  }

  async #runAutoHistoryRecall(queries, settings, index) {
    const all = []
    let indexSummary
    for (const query of queries) {
      const result = await index.search({
        query,
        topK: Math.min(20, settings.topK * 4 + 4),
        mode: 'hybrid',
        minSimilarity: settings.minSimilarity,
        minScore: settings.minScore,
      })
      all.push(...(result.results ?? []))
      indexSummary = result.index ?? indexSummary
    }
    const rawTop = [...all]
      .sort((left, right) => Number(right.score) - Number(left.score)
        || Number(right.similarity) - Number(left.similarity)
        || String(left.id ?? '').localeCompare(String(right.id ?? ''), 'en', { numeric: true }))
      .slice(0, 3)
    return {
      hits: selectAutoHistoryHits(all, {
        minSimilarity: settings.minSimilarity,
        minScore: settings.minScore,
        topK: settings.topK,
      }),
      rawTop,
      index: indexSummary,
      queryCount: queries.length,
    }
  }

  #autoHistoryTop(hits) {
    return hits.slice(0, 3).map(hit => ({
      chat: hit.chat ?? hit.chatKey,
      ...(hit.chatName === undefined ? {} : { chatName: hit.chatName }),
      messageId: hit.messageId,
      time: hit.time ?? hit.timeMs,
      ...(hit.timeIso === undefined ? {} : { timeIso: hit.timeIso }),
      senderId: hit.senderId,
      senderName: hit.senderName,
      ...(hit.isSelf === true ? { isSelf: true } : {}),
      similarity: hit.similarity,
      score: hit.score,
    }))
  }

  /**
   * Separate automatic recall over the local history semantic index. It has
   * its own bounds/status and fails open without affecting memory recall.
   * @param {{ id?: string, kind?: string, interrupt?: boolean, text?: string }} item
   */
  async #autoHistoryRecallForItem(item) {
    if (item?.kind !== 'digest' && !(item?.kind === 'immediate' && item?.interrupt === true)) return undefined
    const settings = this.#autoHistoryRecallSettings()
    const startedAt = Date.now()
    const base = { at: startedAt, trigger: item.kind }
    if (!settings.enabled) {
      this.lastAutoHistoryRecall = { ...base, outcome: 'disabled', queries: 0, durationMs: 0 }
      return undefined
    }
    const index = this.historySemanticIndex
    if (index === undefined) {
      this.lastAutoHistoryRecall = {
        ...base,
        outcome: 'unavailable',
        reason: 'index-unavailable',
        queries: 0,
        durationMs: Date.now() - startedAt,
      }
      return undefined
    }
    const queries = autoRecallQueriesForItem(item)
    if (queries.length === 0) {
      this.lastAutoHistoryRecall = {
        ...base,
        outcome: 'skipped',
        reason: 'no-substantive-query',
        queries: 0,
        durationMs: Date.now() - startedAt,
      }
      return undefined
    }
    let timer
    try {
      const attempt = this.#runAutoHistoryRecall(queries, settings, index)
      const timeoutPromise = new Promise(resolve => {
        timer = setTimeout(() => resolve({ timeout: true }), settings.timeoutMs)
        timer.unref?.()
      })
      const outcome = await Promise.race([
        attempt.then(value => ({ value }), error => ({ error })),
        timeoutPromise,
      ])
      if (timer !== undefined) clearTimeout(timer)
      if (outcome.timeout === true) {
        this.lastAutoHistoryRecall = {
          ...base,
          outcome: 'timeout',
          queries: queries.length,
          durationMs: Date.now() - startedAt,
          timeoutMs: settings.timeoutMs,
        }
        this.log('warn', `auto history recall timed out after ${settings.timeoutMs}ms; prompt sent without history recall (queries=${queries.length})`)
        return undefined
      }
      if (outcome.error !== undefined) throw outcome.error
      const result = outcome.value
      const top = this.#autoHistoryTop(result.hits.length > 0 ? result.hits : result.rawTop)
      const indexExtra = result.index === undefined ? {} : { index: result.index }
      if (result.hits.length === 0) {
        this.lastAutoHistoryRecall = {
          ...base,
          outcome: 'no-hit',
          queries: queries.length,
          returned: 0,
          durationMs: Date.now() - startedAt,
          ...indexExtra,
          ...(top.length > 0 ? { top } : {}),
        }
        return undefined
      }
      const block = formatAutoHistoryRecallBlock(result.hits, { maxChars: settings.maxChars })
      if (block === undefined) {
        this.lastAutoHistoryRecall = {
          ...base,
          outcome: 'budget',
          queries: queries.length,
          returned: result.hits.length,
          durationMs: Date.now() - startedAt,
          ...indexExtra,
          top,
        }
        this.log('warn', `auto history recall found ${result.hits.length} hit(s) but none fit the ${settings.maxChars}-character budget; prompt sent without history recall`)
        return undefined
      }
      this.lastAutoHistoryRecall = {
        ...base,
        outcome: 'injected',
        queries: queries.length,
        returned: result.hits.length,
        injectedHits: block.includedCount,
        injectedChars: block.chars,
        durationMs: Date.now() - startedAt,
        ...indexExtra,
        top,
      }
      this.log('info', `auto history recall injected: trigger=${item.kind} queries=${queries.length} hits=${block.includedCount}/${result.hits.length} chars=${block.chars} durationMs=${Date.now() - startedAt}`)
      return block.text
    } catch (error) {
      if (timer !== undefined) clearTimeout(timer)
      this.lastAutoHistoryRecall = {
        ...base,
        outcome: 'error',
        queries: queries.length,
        durationMs: Date.now() - startedAt,
        error: clipUtf8(String(error?.message ?? error), 300),
      }
      this.log('warn', `auto history recall skipped due to local error: ${String(error?.message ?? error)}`)
      return undefined
    }
  }

  /**
   * Automatic, current-chat-only meme recall before an addressed QQ wakeup.
   * It searches with the current image(s) and/or the cleaned outgoing text;
   * no image or context from another chat is ever considered. Failures and
   * timeouts are silent (only a warning log) and leave the prompt unchanged.
   *
   * @param {{ kind?: string, interrupt?: boolean, chatKey?: string, messageId?: string,
   *   text?: string, memeText?: string, attachments?: any[] }} item
   */
  async #autoMemeRecallForItem(item) {
    if (item?.kind !== 'immediate' || item?.interrupt !== true) return undefined
    const settings = this.#autoMemeRecallSettings()
    const startedAt = Date.now()
    const base = { at: startedAt, trigger: item.kind }
    if (!settings.enabled) {
      this.lastAutoMemeRecall = { ...base, outcome: 'disabled', queries: 0, durationMs: 0 }
      return undefined
    }
    let chatKey
    if (isMemeChatKey(item.chatKey)) {
      chatKey = item.chatKey
    } else {
      const keys = extractMemeChatKeys(item.text)
      if (keys.length === 1) chatKey = keys[0]
    }
    if (chatKey === undefined) {
      this.lastAutoMemeRecall = {
        ...base,
        outcome: 'skipped',
        reason: 'no-single-chat',
        queries: 0,
        durationMs: Date.now() - startedAt,
      }
      return undefined
    }

    const imagePaths = []
    const parsedMessages = parseAutoRecallMessages(item.text)
    const lastMessage = parsedMessages.length > 0 ? parsedMessages[parsedMessages.length - 1] : undefined
    for (const attachment of Array.isArray(item.attachments) ? item.attachments : []) {
      if (attachment?.kind !== 'image') continue
      let imagePath = typeof attachment.path === 'string' && attachment.path.length > 0 ? attachment.path : undefined
      if (imagePath === undefined && typeof attachment.id === 'string') {
        const row = this.domain?.table?.('media')?.get(attachment.id)
        if (row?.kind === 'image' && row.chatKey === chatKey && row.status === 'downloaded'
          && typeof row.path === 'string' && row.path.length > 0) {
          imagePath = row.path
        }
      }
      if (imagePath !== undefined) imagePaths.push(imagePath)
    }
    const rawText = item.memeText ?? lastMessage?.text ?? ''
    const cleanedText = String(rawText)
      .replace(/\[(?:图片|语音|视频|动画表情|表情|文件[^\]\n]*|合并转发[^\]\n]*|红包[^\]\n]*|位置[^\]\n]*|名片[^\]\n]*|回复[^\]\n]*)\]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    const replyExcerpt = lastMessage?.replyExcerpt ?? ''
    const textQuery = Array.from(`${cleanedText}${cleanedText.length > 0 && replyExcerpt.length > 0 ? '\n' : ''}${replyExcerpt}`).slice(0, 600).join('').trim()
    const queryCount = imagePaths.length + (textQuery.length > 0 ? 1 : 0)
    if (queryCount === 0) {
      this.lastAutoMemeRecall = {
        ...base,
        outcome: 'skipped',
        reason: 'no-image-or-substantive-text',
        chatKey,
        queries: 0,
        durationMs: Date.now() - startedAt,
      }
      return undefined
    }

    let timer
    try {
      const gallery = this.#getMemeGallery()
      const attempt = (async () => {
        const hits = []
        for (const imagePath of imagePaths) {
          const result = await gallery.search({
            chatKey,
            imagePath,
            topK: settings.topK,
            minSimilarity: 0,
            minScore: settings.imageMinScore,
            ...(item.messageId === undefined ? {} : { excludeMessageId: item.messageId }),
          })
          hits.push(...result.hits)
        }
        if (textQuery.length > 0) {
          const result = await gallery.search({
            chatKey,
            query: textQuery,
            topK: settings.topK,
            minSimilarity: 0,
            minScore: settings.textMinScore,
            ...(item.messageId === undefined ? {} : { excludeMessageId: item.messageId }),
          })
          hits.push(...result.hits)
        }
        return selectMemeRecallHits(hits, { chatKey, topK: settings.topK })
      })()
      const timeoutPromise = new Promise(resolve => {
        timer = setTimeout(() => resolve({ timeout: true }), settings.timeoutMs)
        timer.unref?.()
      })
      const outcome = await Promise.race([
        attempt.then(value => ({ value }), error => ({ error })),
        timeoutPromise,
      ])
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      if (outcome.timeout === true) {
        this.lastAutoMemeRecall = {
          ...base,
          outcome: 'timeout',
          chatKey,
          queries: queryCount,
          durationMs: Date.now() - startedAt,
          timeoutMs: settings.timeoutMs,
        }
        this.log('warn', `auto meme recall timed out after ${settings.timeoutMs}ms; prompt sent without meme recall`)
        return undefined
      }
      if (outcome.error !== undefined) throw outcome.error
      const hits = outcome.value
      const top = hits.slice(0, 3).map(hit => ({
        chatKey: hit.chatKey,
        messageId: hit.messageId,
        path: hit.path,
        similarity: hit.similarity,
        seenCount: hit.seenCount,
      }))
      if (hits.length === 0) {
        this.lastAutoMemeRecall = {
          ...base,
          outcome: 'no-hit',
          chatKey,
          queries: queryCount,
          returned: 0,
          durationMs: Date.now() - startedAt,
        }
        return undefined
      }
      const block = formatAutoMemeRecallBlock(hits, { chatKey, maxChars: settings.maxChars })
      if (block === undefined) {
        this.lastAutoMemeRecall = {
          ...base,
          outcome: 'budget',
          chatKey,
          queries: queryCount,
          returned: hits.length,
          durationMs: Date.now() - startedAt,
          top,
        }
        this.log('warn', `auto meme recall found ${hits.length} hit(s) but none fit the ${settings.maxChars}-character budget; prompt sent without meme recall`)
        return undefined
      }
      this.lastAutoMemeRecall = {
        ...base,
        outcome: 'injected',
        chatKey,
        queries: queryCount,
        returned: hits.length,
        injectedHits: block.includedCount,
        injectedChars: block.chars,
        durationMs: Date.now() - startedAt,
        top,
      }
      this.log('info', `auto meme recall injected: trigger=immediate queries=${queryCount} hits=${block.includedCount}/${hits.length} chars=${block.chars} durationMs=${Date.now() - startedAt}`)
      return block.text
    } catch (error) {
      if (timer !== undefined) clearTimeout(timer)
      this.lastAutoMemeRecall = {
        ...base,
        outcome: 'error',
        chatKey,
        queries: queryCount,
        durationMs: Date.now() - startedAt,
        error: clipUtf8(String(error?.message ?? error), 300),
      }
      this.log('warn', `auto meme recall skipped due to local error: ${String(error?.message ?? error)}`)
      return undefined
    }
  }

  /** Combined history-index + automatic-recall status for operators/tests. */
  async historySemanticStatus() {
    const settings = this.#autoHistoryRecallSettings()
    let index
    if (this.config.historySemanticEnabled === false) {
      index = { enabled: false, indexing: false, chunks: 0, messages: 0 }
    } else if (this.historySemanticIndex === undefined) {
      index = { enabled: true, indexing: false, chunks: 0, messages: 0, error: 'history semantic index is not initialized' }
    } else {
      try {
        index = { enabled: true, ...(await this.historySemanticIndex.status()) }
      } catch (error) {
        index = { enabled: true, indexing: false, chunks: 0, messages: 0, error: clipUtf8(String(error?.message ?? error), 300) }
      }
    }
    return {
      enabled: this.config.historySemanticEnabled !== false,
      settings: {
        autoHistoryRecallEnabled: settings.enabled,
        topK: settings.topK,
        minSimilarity: settings.minSimilarity,
        minScore: settings.minScore,
        maxChars: settings.maxChars,
        timeoutMs: settings.timeoutMs,
      },
      last: this.lastAutoHistoryRecall ?? null,
      index,
    }
  }

  #currentMemeChatKey() {
    const keys = extractMemeChatKeys(this.currentInboundText)
    if (keys.length !== 1) {
      const error = new Error(
        'qq_meme requires the current QQ envelope to contain exactly one chat; group digests, mixed notices and non-QQ prompts cannot search across meme galleries',
      )
      error.code = 'MEME_SCOPE_FORBIDDEN'
      throw error
    }
    return keys[0]
  }

  /**
   * Manual, current-chat-only image search over the independently stored QQ
   * meme gallery. Never sends a QQ message or changes the gallery.
   *
   * @param {{ query?: string, imagePath?: string, attachmentId?: string, limit?: number, minSimilarity?: number }} input
   */
  async memeSearch(input = {}) {
    if (this.config.memeGalleryEnabled === false || this.config.stickerEmbeddingEnabled === false) {
      throw new Error('meme gallery is disabled by memeGalleryEnabled=false or stickerEmbeddingEnabled=false')
    }
    const chatKey = this.#currentMemeChatKey()
    const query = typeof input.query === 'string' ? input.query.trim() : ''
    const rawImagePath = typeof input.imagePath === 'string' ? input.imagePath.trim() : ''
    const rawAttachmentId = typeof input.attachmentId === 'string' || typeof input.attachmentId === 'number'
      ? String(input.attachmentId).trim()
      : ''
    if (query.length === 0 && rawImagePath.length === 0 && rawAttachmentId.length === 0) {
      throw new Error('qq_meme search requires query, image_path or attachment_id')
    }
    if (rawImagePath.length > 0 && rawAttachmentId.length > 0) {
      throw new Error('qq_meme search accepts either image_path or attachment_id, not both')
    }
    let imagePath
    if (rawAttachmentId.length > 0) {
      const row = this.domain?.table?.('media')?.get(rawAttachmentId)
      if (row === undefined || row.kind !== 'image') throw new Error(`unknown QQ image attachment id: ${rawAttachmentId}`)
      if (row.chatKey !== chatKey) {
        const error = new Error('permission denied: qq_meme attachment_id belongs to another chat; only the current chat gallery is searchable')
        error.code = 'MEME_SCOPE_FORBIDDEN'
        throw error
      }
      let ready = row
      if (ready.status !== 'downloaded' || typeof ready.path !== 'string' || ready.path.length === 0) {
        if (this.config.mediaDownload !== true) {
          throw new Error('QQ image attachment is not downloaded and mediaDownload=false')
        }
        ready = await this.#downloadMediaRow(row, this.abort?.signal)
      }
      imagePath = ready.path
    } else if (rawImagePath.length > 0) {
      imagePath = path.isAbsolute(rawImagePath) ? path.normalize(rawImagePath) : path.resolve(this.workspaceRoot, rawImagePath)
    }
    const topK = typeof input.limit === 'number' && Number.isFinite(input.limit)
      ? Math.max(1, Math.min(10, Math.trunc(input.limit)))
      : 5
    const minSimilarity = typeof input.minSimilarity === 'number' && Number.isFinite(input.minSimilarity)
      ? Math.max(0, Math.min(1, input.minSimilarity))
      : 0
    const result = await this.#getMemeGallery().search({
      chatKey,
      ...(query.length > 0 ? { query } : {}),
      ...(imagePath === undefined ? {} : { imagePath }),
      topK,
      minSimilarity,
    })
    return { ok: true, action: 'search', ...result }
  }

  /** Current-chat gallery counts plus aggregate sizes; no other-chat content. */
  async memeGalleryStatus() {
    if (this.config.memeGalleryEnabled === false || this.config.stickerEmbeddingEnabled === false) {
      throw new Error('meme gallery is disabled by memeGalleryEnabled=false or stickerEmbeddingEnabled=false')
    }
    const chatKey = this.#currentMemeChatKey()
    const gallery = this.#getMemeGallery()
    return { ok: true, action: 'status', chatKey, ...(await gallery.status(chatKey)) }
  }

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
