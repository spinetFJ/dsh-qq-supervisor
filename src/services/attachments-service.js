/**
 * Attachments service: QQ media attachment metadata, downloads and NapCat
 * server-side history fetches, extracted verbatim from QQSupervisorRuntime.
 * All shared state stays on the runtime and is read dynamically through
 * this.rt (domain/config/client/mediaRoot/abort/stopping are replaced during
 * the lifecycle; never snapshot them). Attachment rows live only in
 * domain.table('media'); this service owns no private cache. Cross-subsystem
 * calls go through public runtime methods only.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { normalizeMessageEvent } from '../onebot/records.js'
import { normalizeReactionSnapshot } from '../reactions.js'
import { parseChatKey } from '../lib/keys.js'
import { clipUtf8 } from '../lib/text.js'
import { publicAttachment } from '../lib/attachment.js'
import { readMediaSource, saveMediaBytes } from '../media.js'

function compact(value) {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined))
}

export class AttachmentsService {
  /** @param {any} runtime */
  constructor(runtime) {
    this.rt = runtime
  }

  /**
   * Persist raw download metadata and replace record.attachments with the
   * public fields that may reach the model. Existing download results are
   * preserved when a history fetch sees the same message again.
   * @param {any} record
   */
  async rememberAttachments(record) {
    if (!Array.isArray(record.attachments) || record.attachments.length === 0) return
    const table = this.rt.domain.table('media')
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
  async downloadRecordAttachments(record) {
    if (!Array.isArray(record.attachments) || record.attachments.length === 0) return
    const table = this.rt.domain.table('media')
    const next = []
    for (const attachment of record.attachments) {
      const row = table.get(attachment.id)
      if (row === undefined) {
        next.push(attachment)
        continue
      }
      try {
        const updated = await this.downloadMediaRow(row, this.rt.abort?.signal)
        next.push(publicAttachment(updated))
      } catch (error) {
        const latest = table.get(attachment.id)
        next.push(latest === undefined
          ? compact({ ...attachment, status: 'failed', error: clipUtf8(String(error?.message ?? error), 300) })
          : publicAttachment(latest))
        this.rt.log('warn', `QQ media download failed for ${attachment.id}: ${String(error?.message ?? error)}`)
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
    const client = this.rt.client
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
  async downloadMediaRow(row, signal) {
    if (this.rt.config.mediaDownload !== true) throw new Error('QQ media download is disabled (mediaDownload=false)')
    const table = this.rt.domain.table('media')
    const options = {
      maxBytes: this.rt.config.mediaMaxBytes,
      timeoutMs: this.rt.config.mediaTimeoutMs,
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
          return await saveMediaBytes(this.rt.mediaRoot, { kind: row.kind, name: row.name, bytes })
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
    const table = this.rt.domain.table('media')
    for (const rawId of Array.isArray(ids) ? ids : []) {
      const id = String(rawId ?? '').trim()
      if (id.length === 0 || seen.has(id)) continue
      seen.add(id)
      const row = table.get(id)
      if (row === undefined) {
        results.push({ id, ok: false, error: `unknown QQ attachment id: ${id}` })
        continue
      }
      if (this.rt.config.mediaDownload !== true) {
        results.push({ id, ok: false, error: 'QQ media download is disabled (mediaDownload=false)' })
        continue
      }
      try {
        const updated = await this.downloadMediaRow(row, signal)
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
    if (this.rt.client === undefined || this.rt.client.ready !== true) {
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
    const data = await this.rt.client.call(action, params)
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
      }, { selfId: this.rt.client.selfId ?? '', now: Date.now(), includeSelf: true })
      if (record === null) continue
      record.chatKey = chatKey
      record.addressed = false
      await this.rememberAttachments(record)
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
}
