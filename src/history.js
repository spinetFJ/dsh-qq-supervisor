/**
 * Durable QQ conversation archive and read-only history search.
 *
 * The small domain ledger stays bounded and keeps its existing reply/send
 * checks. This archive is the complete record: one row per accepted inbound
 * message or successfully sent supervisor message, stored in SQLite outside
 * the workspace so changing cwd/workspace does not lose it. Outbound rows
 * carry isSelf=true and the signed-in account as senderId.
 */

import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { avatarSenderIds } from './avatars.js'
import { OWNER_QQ } from './owner.js'
import { normalizeStoredReactions } from './reactions.js'

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 100
const MAX_OFFSET = 1_000_000
const QQ_PATTERN = /^[1-9]\d{4,11}$/
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/
const QQ_MESSAGE_TAG = /<qq-message\b[^>]*>/g
const CHAT_ATTR = /\bchat="([^"]+)"/

/** @param {string} code @param {string} message */
function historyError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/** @param {unknown} value */
function normalizedText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Parse a history time filter into epoch milliseconds.
 *
 * - A number (or all-digit string) is epoch milliseconds.
 * - A bare YYYY-MM-DD date is local midnight, matching the dates people read
 *   in the supervisor's local time context.
 * - Other ISO/date strings use the platform Date parser; include an explicit
 *   offset when the intended zone differs from the host.
 *
 * @param {unknown} value
 * @param {string} label
 * @returns {number | undefined}
 */
export function parseHistoryTime(value, label = 'time') {
  if (value === undefined || value === null) return undefined
  let numeric
  if (typeof value === 'number') {
    numeric = value
  } else if (typeof value === 'string') {
    const text = value.trim()
    if (text.length === 0) throw new Error(`${label} must not be empty`)
    if (/^\d+$/.test(text)) numeric = Number(text)
    else {
      const dateOnly = DATE_ONLY.exec(text)
      if (dateOnly !== null) {
        const year = Number(dateOnly[1])
        const month = Number(dateOnly[2])
        const day = Number(dateOnly[3])
        const date = new Date(year, month - 1, day)
        if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
          throw new Error(`${label} is not a valid calendar date`)
        }
        return date.getTime()
      }
      numeric = Date.parse(text)
    }
  } else {
    throw new Error(`${label} must be epoch milliseconds or a date/time string`)
  }
  if (!Number.isSafeInteger(numeric) || numeric < 0) {
    throw new Error(`${label} must be a valid epoch-millisecond time or date/time string`)
  }
  return numeric
}

/**
 * Normalize an optional sender QQ filter.
 * @param {unknown} value
 * @param {string} label
 * @returns {string | undefined}
 */
export function normalizeHistorySender(value, label = 'sender') {
  if (value === undefined || value === null) return undefined
  let text
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${label} must be a QQ number`)
    text = String(value)
  } else if (typeof value === 'string') {
    text = value.trim().replace(/^(?:qq:|@)/i, '')
  } else {
    throw new Error(`${label} must be a QQ number`)
  }
  if (!QQ_PATTERN.test(text)) throw new Error(`${label} must be a 5–12 digit QQ number`)
  return text
}

/**
 * Normalize and validate all search arguments. Pagination is offset/limit,
 * newest first, with a half-open [after, before) time window.
 * @param {Record<string, any>} [input]
 */
export function normalizeHistorySearch(input = {}) {
  const raw = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {}
  let chat
  if (raw.chat !== undefined && raw.chat !== null) {
    const text = typeof raw.chat === 'string' ? raw.chat.trim() : ''
    if (!/^(?:private|group):\d+$/.test(text)) throw new Error('chat must look like private:<QQ> or group:<id>')
    chat = text
  }
  const sender = normalizeHistorySender(raw.sender, 'sender')
  const query = normalizedText(raw.query) || undefined
  const after = parseHistoryTime(raw.after, 'after')
  const before = parseHistoryTime(raw.before, 'before')
  if (after !== undefined && before !== undefined && after >= before) {
    throw new Error('after must be earlier than before')
  }
  const limit = raw.limit === undefined || raw.limit === null ? DEFAULT_LIMIT : Number(raw.limit)
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new Error(`limit must be an integer between 1 and ${MAX_LIMIT}`)
  }
  const offset = raw.offset === undefined || raw.offset === null ? 0 : Number(raw.offset)
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_OFFSET) {
    throw new Error(`offset must be an integer between 0 and ${MAX_OFFSET}`)
  }
  return {
    ...(chat === undefined ? {} : { chat }),
    ...(sender === undefined ? {} : { sender }),
    ...(query === undefined ? {} : { query }),
    ...(after === undefined ? {} : { after }),
    ...(before === undefined ? {} : { before }),
    limit,
    offset,
  }
}

/**
 * Determine what the current delivered QQ wakeup may search.
 *
 * The owner may search all archived chats only when every sender in the
 * current QQ envelope is the owner, matching qq_avatar's sender rule. A
 * non-owner is limited to their own private chat and the chat that carried
 * their current message (normally the group they are talking in); a mixed
 * digest or non-QQ prompt cannot widen that access. Search always requires an
 * explicit chat for non-owners.
 *
 * @param {unknown} requestText the exact envelope delivered to the supervisor
 * @returns {{ owner: boolean, senderId: string, allowedChats: string[] | null }}
 */
export function resolveHistoryScope(requestText) {
  const senders = avatarSenderIds(requestText)
  if (senders.length > 0 && senders.every(sender => sender === OWNER_QQ)) {
    return { owner: true, senderId: OWNER_QQ, allowedChats: null }
  }
  if (senders.length !== 1) {
    throw historyError(
      'HISTORY_FORBIDDEN',
      `permission denied: only the owner (QQ ${OWNER_QQ}) can search all QQ history; a non-owner can search only their own private chat or the group chat of their current message`,
    )
  }
  const senderId = senders[0]
  const chats = new Set([`private:${senderId}`])
  if (typeof requestText === 'string') {
    for (const match of requestText.matchAll(QQ_MESSAGE_TAG)) {
      const chat = CHAT_ATTR.exec(match[0])?.[1]
      if (chat !== undefined && /^(?:private|group):\d+$/.test(chat)) chats.add(chat)
    }
  }
  return { owner: false, senderId, allowedChats: [...chats] }
}

/**
 * Reject a search that asks a non-owner for broad or another chat's history.
 * @param {{ owner: boolean, allowedChats: string[] | null }} scope
 * @param {string | undefined} chat
 */
export function authorizeHistoryChat(scope, chat) {
  if (scope.owner) return
  if (chat === undefined) {
    throw historyError(
      'HISTORY_FORBIDDEN',
      'permission denied: a non-owner must specify their own private chat or the group chat of their current message; only the owner can search across chats',
    )
  }
  if (!Array.isArray(scope.allowedChats) || !scope.allowedChats.includes(chat)) {
    throw historyError(
      'HISTORY_FORBIDDEN',
      'permission denied: a non-owner can search only their own private chat or the group chat of their current message',
    )
  }
}

/**
 * Keep only the public attachment fields already used in QQ history output.
 * Raw signed URLs and OneBot download ids stay in the `media` table.
 * @param {unknown} attachments
 */
function archivedAttachments(attachments) {
  if (!Array.isArray(attachments)) return []
  return attachments.map(attachment => {
    if (attachment === null || typeof attachment !== 'object') return undefined
    const fields = {}
    for (const key of ['id', 'kind', 'name', 'size', 'path', 'status', 'error']) {
      if (attachment[key] !== undefined) fields[key] = attachment[key]
    }
    return typeof fields.id === 'string' && fields.id.length > 0 ? fields : undefined
  }).filter(Boolean)
}

/** @param {Record<string, any>} record */
function archiveValues(record) {
  const attachments = archivedAttachments(record.attachments)
  return {
    chatKey: String(record.chatKey ?? ''),
    messageId: String(record.messageId ?? ''),
    chatName: typeof record.chatName === 'string' && record.chatName.length > 0 ? record.chatName : null,
    senderId: String(record.senderId ?? ''),
    senderName: String(record.senderName ?? ''),
    timeMs: Number.isFinite(record.timeMs) ? Math.trunc(record.timeMs) : Date.now(),
    text: String(record.text ?? ''),
    addressed: record.addressed === true ? 1 : 0,
    isSelf: record.isSelf === true ? 1 : 0,
    replyTo: typeof record.replyTo === 'string' && record.replyTo.length > 0 ? record.replyTo : null,
    replyExcerpt: typeof record.replyExcerpt === 'string' && record.replyExcerpt.length > 0 ? record.replyExcerpt : null,
    attachments,
  }
}

/** @param {Record<string, any>} row */
function outputRecord(row) {
  let attachments = []
  if (typeof row.attachments_json === 'string' && row.attachments_json.length > 0) {
    try {
      const parsed = JSON.parse(row.attachments_json)
      if (Array.isArray(parsed)) attachments = parsed
    } catch { /* a malformed attachment payload must not hide the message text */ }
  }
  let reactions = []
  if (typeof row.reactions_json === 'string' && row.reactions_json.length > 0) {
    try {
      const parsed = JSON.parse(row.reactions_json)
      if (Array.isArray(parsed)) reactions = normalizeStoredReactions(parsed)
    } catch { /* a malformed reaction payload must not hide the message text */ }
  }
  return {
    messageId: row.message_id,
    chatKey: row.chat_key,
    ...(row.chat_name === null || row.chat_name === undefined ? {} : { chatName: row.chat_name }),
    senderId: row.sender_id,
    senderName: row.sender_name,
    timeMs: row.time_ms,
    text: row.text,
    addressed: row.addressed !== 0,
    isSelf: row.is_self === 1,
    ...(row.reply_to === null || row.reply_to === undefined ? {} : { replyTo: row.reply_to }),
    ...(row.reply_excerpt === null || row.reply_excerpt === undefined ? {} : { replyExcerpt: row.reply_excerpt }),
    ...(attachments.length === 0 ? {} : { attachments }),
    ...(reactions.length === 0 ? {} : { reactions }),
  }
}

/**
 * SQLite-backed append-only archive of accepted inbound and successful
 * outbound QQ messages.
 *
 * WAL keeps appends cheap while searches run, and the
 * (chat_key, message_id) primary key makes repeated deliveries/backfills
 * idempotent. The database lives outside the mutable supervisor workspace.
 */
export class QQHistoryStore {
  /** @param {string} file absolute SQLite file path */
  constructor(file) {
    if (typeof file !== 'string' || file.trim().length === 0) throw new Error('history database path is empty')
    this.file = path.resolve(file)
    /** @type {DatabaseSync | undefined} */
    this.db = undefined
    /** @type {Set<(inserted: number) => void>} */
    this.changeListeners = new Set()
  }

  open() {
    if (this.db !== undefined) return this
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
    const db = new DatabaseSync(this.file)
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS messages (
          chat_key TEXT NOT NULL,
          message_id TEXT NOT NULL,
          chat_name TEXT,
          sender_id TEXT NOT NULL,
          sender_name TEXT NOT NULL,
          time_ms INTEGER NOT NULL,
          text TEXT NOT NULL,
          addressed INTEGER NOT NULL DEFAULT 0,
          is_self INTEGER NOT NULL DEFAULT 0,
          reply_to TEXT,
          reply_excerpt TEXT,
          attachments_json TEXT,
          reactions_json TEXT,
          reactions_delivered_json TEXT,
          recorded_at INTEGER NOT NULL,
          PRIMARY KEY (chat_key, message_id)
        );
        CREATE INDEX IF NOT EXISTS messages_time_idx
          ON messages (time_ms DESC, message_id DESC);
        CREATE INDEX IF NOT EXISTS messages_chat_time_idx
          ON messages (chat_key, time_ms DESC, message_id DESC);
        CREATE INDEX IF NOT EXISTS messages_sender_time_idx
          ON messages (sender_id, time_ms DESC, message_id DESC);
      `)
      const columns = db.prepare('PRAGMA table_info(messages)').all().map(column => column.name)
      if (!columns.includes('is_self')) {
        db.exec('ALTER TABLE messages ADD COLUMN is_self INTEGER NOT NULL DEFAULT 0')
      }
      if (!columns.includes('reactions_json')) {
        db.exec('ALTER TABLE messages ADD COLUMN reactions_json TEXT')
      }
      if (!columns.includes('reactions_delivered_json')) {
        db.exec('ALTER TABLE messages ADD COLUMN reactions_delivered_json TEXT')
      }
    } catch (error) {
      db.close()
      throw error
    }
    this.db = db
    return this
  }

  close() {
    if (this.db === undefined) return
    try { this.db.close() } finally { this.db = undefined }
  }

  /**
   * Observe committed archive inserts so a derived semantic index can encode
   * them in the background. The source archive never waits for a listener;
   * listener exceptions are swallowed.
   * @param {(inserted: number) => void} listener
   * @returns {() => void}
   */
  onChange(listener) {
    if (typeof listener !== 'function') throw new Error('history change listener must be a function')
    this.changeListeners.add(listener)
    return () => { this.changeListeners.delete(listener) }
  }

  /** @param {number} inserted */
  #emitChange(inserted) {
    if (!(inserted > 0)) return
    for (const listener of [...this.changeListeners]) {
      try { listener(inserted) } catch { /* derived indexes must never break archiving */ }
    }
  }

  #database() {
    return this.db ?? this.open().db
  }

  /**
   * Insert one inbound message or successful outbound message. Returns true
   * only for a new row; (chat_key, message_id) deduplicates retries/backfills.
   * @param {Record<string, any>} record
   */
  insert(record) {
    const values = archiveValues(record)
    if (!/^(?:private|group):\d+$/.test(values.chatKey)) throw new Error('history record has an invalid chat key')
    if (values.messageId.length === 0) throw new Error('history record has no message id')
    if (!QQ_PATTERN.test(values.senderId)) throw new Error('history record has an invalid sender id')
    const result = this.#database().prepare(`
      INSERT OR IGNORE INTO messages
        (chat_key, message_id, chat_name, sender_id, sender_name, time_ms, text,
         addressed, is_self, reply_to, reply_excerpt, attachments_json, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      values.chatKey,
      values.messageId,
      values.chatName,
      values.senderId,
      values.senderName,
      values.timeMs,
      values.text,
      values.addressed,
      values.isSelf,
      values.replyTo,
      values.replyExcerpt,
      values.attachments.length === 0 ? null : JSON.stringify(values.attachments),
      Date.now(),
    )
    const inserted = Number(result.changes) > 0
    if (inserted) this.#emitChange(1)
    return inserted
  }

  /**
   * Seed/archive many records atomically. Already-present messages are ignored.
   * @param {Iterable<Record<string, any>>} records
   */
  insertMany(records) {
    const db = this.#database()
    const insert = db.prepare(`
      INSERT OR IGNORE INTO messages
        (chat_key, message_id, chat_name, sender_id, sender_name, time_ms, text,
         addressed, is_self, reply_to, reply_excerpt, attachments_json, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    let inserted = 0
    db.exec('BEGIN')
    try {
      for (const record of records) {
        const values = archiveValues(record)
        if (!/^(?:private|group):\d+$/.test(values.chatKey)) continue
        if (values.messageId.length === 0 || !QQ_PATTERN.test(values.senderId)) continue
        const result = insert.run(
          values.chatKey,
          values.messageId,
          values.chatName,
          values.senderId,
          values.senderName,
          values.timeMs,
          values.text,
          values.addressed,
          values.isSelf,
          values.replyTo,
          values.replyExcerpt,
          values.attachments.length === 0 ? null : JSON.stringify(values.attachments),
          Date.now(),
        )
        inserted += Number(result.changes) > 0 ? 1 : 0
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    if (inserted > 0) this.#emitChange(inserted)
    return inserted
  }

  /**
   * Return archive rows in stable rowid order for background semantic
   * indexing. Each record is the normal public row plus its numeric rowId;
   * empty texts are included so the caller can advance past them.
   * @param {number} [afterRowId]
   * @param {number} [limit]
   */
  semanticRowsAfter(afterRowId = 0, limit = 64) {
    const safeAfter = Number.isSafeInteger(afterRowId) && afterRowId >= 0 ? afterRowId : 0
    const safeLimit = Number.isSafeInteger(limit) && limit >= 1 ? Math.min(limit, 512) : 64
    const rows = this.#database().prepare(`
      SELECT rowid AS row_id, * FROM messages
      WHERE rowid > ? ORDER BY rowid ASC LIMIT ?
    `).all(safeAfter, safeLimit)
    return rows.map(row => ({
      rowId: Number(row.row_id),
      ...outputRecord(row),
    }))
  }

  /** Counts used by derived-index status. */
  archiveStats() {
    const row = this.#database().prepare(`
      SELECT COUNT(*) AS messages, COALESCE(MAX(rowid), 0) AS max_rowid FROM messages
    `).get()
    return {
      messages: Number(row?.messages ?? 0),
      maxRowId: Number(row?.max_rowid ?? 0),
    }
  }

  /**
   * Find one already archived message in a chat, for reply excerpts that
   * outlive the bounded ledger.
   * @param {string} chatKey
   * @param {string} messageId
   */
  findMessage(chatKey, messageId) {
    const row = this.#database().prepare(`
      SELECT * FROM messages WHERE chat_key = ? AND message_id = ? LIMIT 1
    `).get(chatKey, messageId)
    return row === undefined ? undefined : outputRecord(row)
  }

  /**
   * Replace a message's current reaction snapshot. The archive row must
   * already exist; the delivered snapshot is intentionally left alone so the
   * next envelope can show only messages whose reactions changed since then.
   * @param {string} chatKey
   * @param {string} messageId
   * @param {unknown[]} reactions
   */
  setMessageReactions(chatKey, messageId, reactions) {
    const db = this.#database()
    const current = db.prepare(`
      SELECT reactions_json FROM messages WHERE chat_key = ? AND message_id = ? LIMIT 1
    `).get(chatKey, messageId)
    if (current === undefined) return false
    const normalized = normalizeStoredReactions(reactions)
    if (normalized.length === 0 && (current.reactions_json === null || current.reactions_json === undefined)) return false
    const next = normalized.length === 0 ? '[]' : JSON.stringify(normalized)
    if (current.reactions_json === next) return false
    db.prepare(`
      UPDATE messages SET reactions_json = ? WHERE chat_key = ? AND message_id = ?
    `).run(next, chatKey, messageId)
    return true
  }

  /**
   * Messages in one chat whose current non-empty reaction snapshot has not
   * been handed to the model yet, newest first.
   * @param {string} chatKey
   * @param {number} [limit]
   */
  pendingReactionMessages(chatKey, limit = 10) {
    const max = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 30) : 10
    const rows = this.#database().prepare(`
      SELECT * FROM messages
      WHERE chat_key = ?
        AND reactions_json IS NOT NULL
        AND reactions_json != '[]'
        AND (reactions_delivered_json IS NULL OR reactions_delivered_json != reactions_json)
      ORDER BY time_ms DESC, message_id DESC
      LIMIT ?
    `).all(chatKey, max)
    return rows.map(outputRecord)
  }

  /**
   * Mark the currently stored snapshots as delivered. If another reaction
   * update raced in after the envelope snapshot was read, callers pass the
   * snapshot JSON they actually showed.
   * @param {string} chatKey
   * @param {string} messageId
   * @param {unknown[]} [shownReactions]
   */
  markReactionsDelivered(chatKey, messageId, shownReactions) {
    if (shownReactions === undefined) {
      return Number(this.#database().prepare(`
        UPDATE messages SET reactions_delivered_json = reactions_json
        WHERE chat_key = ? AND message_id = ?
      `).run(chatKey, messageId).changes) > 0
    }
    const shown = normalizeStoredReactions(shownReactions)
    return Number(this.#database().prepare(`
      UPDATE messages SET reactions_delivered_json = ?
      WHERE chat_key = ? AND message_id = ?
    `).run(shown.length === 0 ? '[]' : JSON.stringify(shown), chatKey, messageId).changes) > 0
  }

  /**
   * Search the archive newest-first with optional filters and offset paging.
   * `allowedChats` is an internal authorization scope, not a user filter.
   * @param {Record<string, any>} input
   */
  search(input = {}) {
    const options = normalizeHistorySearch(input)
    const allowedChats = Array.isArray(input.allowedChats) ? input.allowedChats : undefined
    const where = []
    const params = []
    const add = (clause, ...values) => {
      where.push(clause)
      params.push(...values)
    }
    if (options.chat !== undefined) add('chat_key = ?', options.chat)
    if (options.sender !== undefined) add('sender_id = ?', options.sender)
    if (options.after !== undefined) add('time_ms >= ?', options.after)
    if (options.before !== undefined) add('time_ms < ?', options.before)
    if (options.query !== undefined) add('instr(lower(text), lower(?)) > 0', options.query)
    if (allowedChats !== undefined) {
      if (allowedChats.length === 0) {
        return { messages: [], total: 0, limit: options.limit, offset: options.offset, hasMore: false }
      }
      add(`chat_key IN (${allowedChats.map(() => '?').join(', ')})`, ...allowedChats)
    }
    const clause = where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`
    const db = this.#database()
    const totalRow = db.prepare(`SELECT COUNT(*) AS count FROM messages${clause}`).get(...params)
    const total = Number(totalRow?.count ?? 0)
    const rows = db.prepare(`
      SELECT * FROM messages${clause}
      ORDER BY time_ms DESC, message_id DESC
      LIMIT ? OFFSET ?
    `).all(...params, options.limit, options.offset)
    const messages = rows.map(outputRecord)
    return {
      messages,
      total,
      limit: options.limit,
      offset: options.offset,
      hasMore: options.offset + messages.length < total,
    }
  }
}
