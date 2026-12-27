/**
 * QQ send service: the outbound send pipeline (sendQQ/sendFile/sendPoke,
 * outgoing text splitting, the qq_chat interrupted-content finalizer, durable
 * send receipts/idempotent replay, the optional style gate, sticker combo
 * counting and outbound-file echo bookkeeping), extracted verbatim from
 * QQSupervisorRuntime. All shared state stays on the runtime and is read
 * dynamically through this.rt (client/domain/historyStore/sessionId/config/
 * currentInboundText/styleTextStreak/recentOutboundFiles are replaced during
 * the lifecycle; never snapshot them). The per-runtime sticker-combo promise
 * chain is exclusive to this subsystem and lives here. Cross-subsystem calls
 * go through public runtime methods only (readStickerForSend, currentDirectory,
 * noteSendResult, noteOutboundSuccess); within this group the service calls its
 * own methods.
 */

import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { parseChatKey } from '../lib/keys.js'
import { clipUtf8, splitText } from '../lib/text.js'
import { authorizeFileSendTarget } from '../file-send.js'
import { assertQqStyleSendAllowed } from '../qq-style-gate.js'
import { buildInterruptedOutboundContent, isAbortedQqChatOutbound } from '../interrupted-send.js'

const OUTBOUND_FILE_ECHO_TTL_MS = 10 * 60 * 1000
const MAX_RECENT_OUTBOUND_FILES = 100

export class QqSendService {
  /** @param {any} runtime */
  constructor(runtime) {
    this.rt = runtime
    this.stickerComboQueue = Promise.resolve()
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
      if (String(exec?.agent?.id ?? '') !== String(this.rt.sessionId ?? '')) return undefined
      const callId = typeof exec?.callId === 'string' ? exec.callId : ''
      const receipt = callId.length > 0
        ? this.rt.domain?.table?.('receipts')?.get?.(`${this.rt.sessionId}:${callId}`)
        : undefined
      return [{ type: 'text', text: JSON.stringify(buildInterruptedOutboundContent(exec, receipt)) }]
    } catch {
      return undefined
    }
  }

  #styleGateSettings() {
    return {
      maxChars: this.rt.config.styleMaxChars,
      maxConsecutiveText: this.rt.config.styleMaxConsecutiveText,
    }
  }

  #rollbackStyleText(chatKey) {
    const current = this.rt.styleTextStreak.get(chatKey) ?? 0
    if (current <= 1) this.rt.styleTextStreak.delete(chatKey)
    else this.rt.styleTextStreak.set(chatKey, current - 1)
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
        const table = this.rt.domain?.table?.('sticker_combos')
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
      this.rt.log('warn', `could not persist sticker combo for ${chatKey}: ${String(error?.message ?? error)}`)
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
  async advanceStickerComboMiss(chatKey, reason = 'other') {
    try {
      return await this.#withStickerCombo(async () => {
        const table = this.rt.domain?.table?.('sticker_combos')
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
      this.rt.log('warn', `could not advance sticker combo for ${chatKey}: ${String(error?.message ?? error)}`)
      return undefined
    }
  }

  /**
   * @param {{ chat: string, text?: string, sticker?: string, replyTo?: string, at?: (string|number)[], callId?: string, signal?: AbortSignal, allowLong?: boolean }} input
   */
  async sendQQ(input) {
    if (this.rt.client === undefined) throw new Error('OneBot client is not configured (check transport/wsUrl)')
    const chat = parseChatKey(input.chat)
    const chatKey = `${chat.kind}:${chat.id}`
    const text = typeof input.text === 'string' ? input.text : ''
    const stickerName = input.sticker === undefined || input.sticker === null ? '' : String(input.sticker).trim()
    const sticker = stickerName.length > 0 ? await this.rt.readStickerForSend(stickerName) : undefined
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

    const history = this.rt.domain.table('history').get(chatKey)?.items ?? []
    let replyExcerpt
    if (replyTo !== undefined) {
      const quoted = history.find(item => item.messageId === replyTo)
        ?? this.rt.historyStore?.findMessage(chatKey, replyTo)
      if (quoted === undefined) {
        throw new Error(`reply_to ${replyTo} was not found in the recorded history of ${chatKey}; quote a recorded message or omit reply_to`)
      }
      replyExcerpt = clipUtf8(quoted.text, 600)
    }
    const parts = text.trim().length > 0 ? this.splitOutgoing(text) : ['']
    if (parts.length === 0) throw new Error('text is empty')
    const callId = typeof input.callId === 'string' && input.callId.length > 0 ? input.callId : `nocall-${randomUUID()}`
    const key = `${this.rt.sessionId}:${callId}`
    const stickerIdentity = sticker === undefined
      ? null
      : { file: sticker.file, hash: createHash('sha256').update(sticker.bytes).digest('hex') }
    const argsHash = createHash('sha256')
      .update(JSON.stringify({ chat: chatKey, text, sticker: stickerIdentity, replyTo: replyTo ?? null, at }))
      .digest('hex')
    const receipts = this.rt.domain.table('receipts')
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
        this.rt.noteSendResult(existing.result)
        this.rt.noteOutboundSuccess(existing.result)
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
    if (hasText && this.rt.config.styleGateEnabled === true) {
      assertQqStyleSendAllowed({
        text,
        allowLong: input.allowLong === true,
        priorTextCount: this.rt.styleTextStreak.get(chatKey) ?? 0,
        ...this.#styleGateSettings(),
      })
    } else if (hasText) {
      this.rt.styleTextStreak.delete(chatKey)
    }

    let styleReserved = false
    if (hasText && this.rt.config.styleGateEnabled === true) {
      // Reserve synchronously so concurrent sends cannot both pass the same
      // last allowed slot. A definitely failed attempt releases it below.
      const priorTextCount = this.rt.styleTextStreak.get(chatKey) ?? 0
      assertQqStyleSendAllowed({
        text,
        allowLong: input.allowLong === true,
        priorTextCount,
        ...this.#styleGateSettings(),
      })
      this.rt.styleTextStreak.set(chatKey, priorTextCount + 1)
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
        const data = await this.rt.client.call(action, params)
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
        const count = await this.advanceStickerComboMiss(chatKey, 'text')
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
    this.rt.noteSendResult(result)
    this.rt.noteOutboundSuccess(result)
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
    if (this.rt.client === undefined) throw new Error('OneBot client is not configured (check transport/wsUrl)')
    const chat = parseChatKey(input.chat)
    const chatKey = `${chat.kind}:${chat.id}`
    authorizeFileSendTarget(this.rt.currentInboundText, chatKey)

    const rawPath = typeof input.file === 'string' ? input.file.trim() : ''
    if (rawPath.length === 0) throw new Error('file must be a path to a local file')
    const absolute = path.resolve(this.rt.currentDirectory(input.agent), rawPath)
    let stats
    try {
      stats = await fs.stat(absolute)
    } catch (error) {
      throw new Error(`file is not accessible: ${String(error?.message ?? error)}`)
    }
    if (!stats.isFile()) throw new Error(`file is not a regular file: ${absolute}`)
    if (!Number.isFinite(stats.size) || stats.size < 0) throw new Error('could not determine file size')
    const maxBytes = Number(this.rt.config.fileSendMaxBytes)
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
    const key = `${this.rt.sessionId}:${callId}`
    const argsHash = createHash('sha256')
      .update(JSON.stringify({ action: 'send_file', chat: chatKey, file: absolute, name: displayName }))
      .digest('hex')
    const receipts = this.rt.domain.table('receipts')
    const existing = receipts.get(key)
    if (existing !== undefined) {
      if (existing.argsHash !== argsHash) throw new Error('this tool call id was already used with different arguments')
      if (existing.result !== undefined) {
        this.#rememberOutboundFileFromResult(existing.result, existing.updatedAt ?? Date.now())
        this.rt.noteOutboundSuccess(existing.result)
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
      data = await this.rt.client.call(action, params, { timeoutMs: this.rt.config.fileSendTimeoutMs })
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
    const stickerCombo = await this.advanceStickerComboMiss(chatKey, 'file')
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
    this.rt.noteOutboundSuccess(result)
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
    this.rt.recentOutboundFiles = this.rt.recentOutboundFiles.filter(entry => entry.expiresAt > now)
    const expiresAt = Number.isFinite(input.expiresAt) ? input.expiresAt : now + OUTBOUND_FILE_ECHO_TTL_MS
    if (expiresAt <= now) return
    this.rt.recentOutboundFiles.push({
      chatKey: String(input.chatKey ?? ''),
      ...(typeof input.name === 'string' && input.name.length > 0 ? { name: input.name } : {}),
      ...(Number.isFinite(input.size) ? { size: input.size } : {}),
      ...(typeof input.fileId === 'string' && input.fileId.length > 0 ? { fileId: input.fileId } : {}),
      expiresAt,
    })
    if (this.rt.recentOutboundFiles.length > MAX_RECENT_OUTBOUND_FILES) {
      this.rt.recentOutboundFiles.splice(0, this.rt.recentOutboundFiles.length - MAX_RECENT_OUTBOUND_FILES)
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
  isOutboundFileEcho(record) {
    const attachments = Array.isArray(record?.attachments) ? record.attachments : []
    if (attachments.length === 0 || !attachments.every(attachment => attachment?.kind === 'file')) return false
    const now = Date.now()
    this.rt.recentOutboundFiles = this.rt.recentOutboundFiles.filter(entry => entry.expiresAt > now)
    if (this.rt.recentOutboundFiles.length === 0) return false
    return attachments.some(attachment =>
      this.rt.recentOutboundFiles.some(entry => {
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
    const store = this.rt.historyStore
    const selfId = this.rt.client?.selfId
    if (store === undefined || typeof selfId !== 'string' || selfId.length === 0) return
    const selfName = typeof this.rt.client?.selfName === 'string' && this.rt.client.selfName.length > 0
      ? this.rt.client.selfName
      : selfId
    const chat = this.rt.domain?.table('chats')?.get?.(input.chatKey)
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
      this.rt.log('warn', `could not archive sent QQ file ${input.chatKey}/${input.name}: ${String(error?.message ?? error)}`)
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
    if (this.rt.client === undefined) throw new Error('OneBot client is not configured (check transport/wsUrl)')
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
      await this.rt.client.call('send_poke', params)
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
    const stickerCombo = await this.advanceStickerComboMiss(chatKey, 'poke')
    const result = {
      status: 'confirmed',
      chat: chatKey,
      user_id: userId,
      ...(stickerCombo === undefined ? {} : { stickerCombo }),
    }
    this.rt.noteOutboundSuccess(result)
    return result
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
    const store = this.rt.historyStore
    const selfId = this.rt.client?.selfId
    if (store === undefined || typeof selfId !== 'string' || selfId.length === 0) return
    const selfName = typeof this.rt.client?.selfName === 'string' && this.rt.client.selfName.length > 0
      ? this.rt.client.selfName
      : selfId
    const chat = this.rt.domain?.table('chats')?.get?.(input.chatKey)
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
        this.rt.log('warn', `could not archive sent QQ message ${input.chatKey}/${archivedId}: ${String(error?.message ?? error)}`)
      }
    }
  }

  splitOutgoing(text) {
    return splitText(text, this.rt.config.maxMessageChars)
  }
}