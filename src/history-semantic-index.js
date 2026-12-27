/**
 * Local semantic index for the durable QQ chat archive.
 *
 * The SQLite message archive (history.sqlite) remains the source of truth.
 * This module derives a separate SQLite index of message chunks and local BGE
 * embeddings. Existing rows are backfilled in bounded background batches;
 * later archive inserts are encoded incrementally by rowid, never by
 * re-embedding the whole archive. The MEMORY.md and group-slang indexes are
 * completely separate.
 */

import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { formatLocalIso } from './lib/text.js'
import { keywordTerms } from './memory-search.js'

export const HISTORY_SEMANTIC_INDEX_VERSION = 1
export const HISTORY_CHUNKER_VERSION = 1
export const HISTORY_CHUNK_MAX_CHARS = 360
export const HISTORY_CHUNK_OVERLAP_CHARS = 60
export const HISTORY_SEARCH_DEFAULT_TOP_K = 5
export const HISTORY_SEARCH_MAX_TOP_K = 100
export const HISTORY_SEARCH_DEFAULT_MIN_SIMILARITY = 0.45
export const HISTORY_HYBRID_SEMANTIC_WEIGHT = 0.85
export const HISTORY_HYBRID_LEXICAL_WEIGHT = 0.15
export const HISTORY_INDEX_BATCH_SIZE = 64
const MAX_QUERY_CHARS = 2_000

export class HistorySemanticError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'HistorySemanticError'
    this.code = code
  }
}

function charsOf(value) {
  return Array.from(String(value ?? '')).length
}

function round4(value) {
  return Number(value.toFixed(4))
}

function cosine(left, right) {
  if (!left || !right || left.length === 0 || left.length !== right.length) return 0
  let dot = 0
  let leftNorm = 0
  let rightNorm = 0
  for (let index = 0; index < left.length; index++) {
    const a = left[index]
    const b = right[index]
    dot += a * b
    leftNorm += a * a
    rightNorm += b * b
  }
  if (leftNorm === 0 || rightNorm === 0) return 0
  return dot / Math.sqrt(leftNorm * rightNorm)
}

function keywordScore(terms, text) {
  if (terms.length === 0) return 0
  const haystack = String(text ?? '').toLowerCase()
  let matched = 0
  for (const term of terms) if (haystack.includes(term)) matched++
  return matched / terms.length
}

/**
 * Split one archived message into at most a few overlapping embedding chunks.
 * Ordinary short chat messages produce exactly one chunk; only very long
 * messages are split so their tail remains semantically searchable.
 * @param {string} text
 * @param {{ maxChars?: number, overlapChars?: number }} [options]
 * @returns {string[]}
 */
export function chunkHistoryText(text, options = {}) {
  const source = String(text ?? '').trim()
  if (source.length === 0) return []
  const maxChars = Number.isSafeInteger(options.maxChars) && options.maxChars >= 120
    ? options.maxChars
    : HISTORY_CHUNK_MAX_CHARS
  const overlap = Number.isSafeInteger(options.overlapChars) && options.overlapChars >= 0 && options.overlapChars < maxChars
    ? options.overlapChars
    : HISTORY_CHUNK_OVERLAP_CHARS
  const chars = Array.from(source)
  if (chars.length <= maxChars) return [source]
  const chunks = []
  const step = maxChars - overlap
  for (let start = 0; start < chars.length; start += step) {
    const piece = chars.slice(start, start + maxChars).join('').trim()
    if (piece.length > 0) chunks.push(piece)
    if (start + maxChars >= chars.length) break
  }
  return chunks
}

function vectorBuffer(vector) {
  const floats = new Float32Array(vector)
  return Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength)
}

function vectorFromBuffer(blob, expectedLength) {
  const bytes = Buffer.from(blob)
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const floats = new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4))
  if (floats.length === 0 || (expectedLength !== undefined && floats.length !== expectedLength)) return undefined
  return floats
}

function searchDefaults(input = {}) {
  const raw = input !== null && typeof input === 'object' ? input : {}
  const query = typeof raw.query === 'string' ? raw.query.trim() : ''
  if (query.length === 0) throw new HistorySemanticError('HISTORY_SEMANTIC_INVALID_QUERY', 'query must be a non-empty string')
  if (charsOf(query) > MAX_QUERY_CHARS) {
    throw new HistorySemanticError('HISTORY_SEMANTIC_INVALID_QUERY', `query must be at most ${MAX_QUERY_CHARS} Unicode characters`)
  }
  const topK = Number.isSafeInteger(raw.topK) && raw.topK >= 1
    ? Math.min(raw.topK, HISTORY_SEARCH_MAX_TOP_K)
    : HISTORY_SEARCH_DEFAULT_TOP_K
  const minSimilarity = typeof raw.minSimilarity === 'number' && Number.isFinite(raw.minSimilarity) && raw.minSimilarity >= 0 && raw.minSimilarity <= 1
    ? raw.minSimilarity
    : HISTORY_SEARCH_DEFAULT_MIN_SIMILARITY
  const minScore = typeof raw.minScore === 'number' && Number.isFinite(raw.minScore) && raw.minScore >= 0 && raw.minScore <= 1
    ? raw.minScore
    : 0
  const mode = raw.mode === 'semantic' ? 'semantic' : 'hybrid'
  return {
    query,
    topK,
    minSimilarity,
    minScore,
    mode,
    chat: typeof raw.chat === 'string' && raw.chat.length > 0 ? raw.chat : undefined,
    sender: raw.sender === undefined || raw.sender === null ? undefined : String(raw.sender),
    after: typeof raw.after === 'number' && Number.isFinite(raw.after) ? raw.after : undefined,
    before: typeof raw.before === 'number' && Number.isFinite(raw.before) ? raw.before : undefined,
    allowedChats: Array.isArray(raw.allowedChats) ? new Set(raw.allowedChats.map(String)) : undefined,
  }
}

export class HistorySemanticIndex {
  /**
   * @param {{
   *   historyStore: any,
   *   indexFile: string,
   *   embedder: { meta?: any, embed: (texts: string[], options?: {query?: boolean}) => Promise<number[][]> },
   *   batchSize?: number,
   *   log?: (level: string, message: string) => void,
   * }} options
   */
  constructor({ historyStore, indexFile, embedder, batchSize, log }) {
    if (historyStore === undefined || typeof historyStore.semanticRowsAfter !== 'function') {
      throw new Error('history semantic index requires a history store')
    }
    this.historyStore = historyStore
    this.historyFile = path.resolve(historyStore.file)
    this.indexFile = path.resolve(indexFile)
    this.embedder = embedder
    this.batchSize = Number.isSafeInteger(batchSize) && batchSize >= 1 ? Math.min(batchSize, 256) : HISTORY_INDEX_BATCH_SIZE
    this.log = typeof log === 'function' ? log : () => {}
    /** @type {DatabaseSync | undefined} */
    this.db = undefined
    this.lastRowId = 0
    this.builtAt = undefined
    this.updatedAt = undefined
    this.chunks = undefined
    this.dirty = false
    this.error = undefined
    this.stopped = true
    this.task = undefined
  }

  modelKey() {
    const meta = this.embedder?.meta ?? {}
    return [
      meta.id,
      meta.dir,
      meta.dtype,
      meta.device,
      HISTORY_CHUNKER_VERSION,
      HISTORY_CHUNK_MAX_CHARS,
      HISTORY_CHUNK_OVERLAP_CHARS,
    ].join('|')
  }

  #putMeta(key, value) {
    this.db.prepare(`
      INSERT INTO meta (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, String(value))
  }

  #open() {
    if (this.db !== undefined) return this.db
    fs.mkdirSync(path.dirname(this.indexFile), { recursive: true, mode: 0o700 })
    const db = new DatabaseSync(this.indexFile)
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS chunks (
          id TEXT PRIMARY KEY,
          rowid INTEGER NOT NULL,
          chat_key TEXT NOT NULL,
          message_id TEXT NOT NULL,
          chat_name TEXT,
          sender_id TEXT NOT NULL,
          sender_name TEXT NOT NULL,
          time_ms INTEGER NOT NULL,
          addressed INTEGER NOT NULL DEFAULT 0,
          is_self INTEGER NOT NULL DEFAULT 0,
          chunk_index INTEGER NOT NULL,
          chunk_count INTEGER NOT NULL,
          text TEXT NOT NULL,
          message_text TEXT NOT NULL,
          embedding BLOB NOT NULL,
          embedding_dim INTEGER NOT NULL,
          model_key TEXT NOT NULL,
          indexed_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS chunks_rowid_idx ON chunks (rowid, chunk_index);
        CREATE INDEX IF NOT EXISTS chunks_chat_time_idx ON chunks (chat_key, time_ms DESC);
        CREATE INDEX IF NOT EXISTS chunks_model_rowid_idx ON chunks (model_key, rowid);
      `)
      this.db = db
      const rows = db.prepare('SELECT key, value FROM meta').all()
      const stored = Object.fromEntries(rows.map(row => [row.key, row.value]))
      const sameIdentity = stored.version === String(HISTORY_SEMANTIC_INDEX_VERSION)
        && stored.historyFile === this.historyFile
        && stored.modelKey === this.modelKey()
        && stored.chunkerVersion === String(HISTORY_CHUNKER_VERSION)
        && stored.chunkMaxChars === String(HISTORY_CHUNK_MAX_CHARS)
        && stored.chunkOverlapChars === String(HISTORY_CHUNK_OVERLAP_CHARS)
      if (!sameIdentity) {
        const now = Date.now()
        db.exec('BEGIN IMMEDIATE')
        try {
          db.exec('DELETE FROM chunks; DELETE FROM meta')
          this.#putMeta('version', HISTORY_SEMANTIC_INDEX_VERSION)
          this.#putMeta('historyFile', this.historyFile)
          this.#putMeta('modelKey', this.modelKey())
          this.#putMeta('chunkerVersion', HISTORY_CHUNKER_VERSION)
          this.#putMeta('chunkMaxChars', HISTORY_CHUNK_MAX_CHARS)
          this.#putMeta('chunkOverlapChars', HISTORY_CHUNK_OVERLAP_CHARS)
          this.#putMeta('lastRowId', 0)
          this.#putMeta('builtAt', now)
          this.#putMeta('updatedAt', now)
          db.exec('COMMIT')
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        }
        this.lastRowId = 0
        this.builtAt = now
        this.updatedAt = now
      } else {
        this.lastRowId = Number(stored.lastRowId ?? 0)
        this.builtAt = Number(stored.builtAt ?? 0) || undefined
        this.updatedAt = Number(stored.updatedAt ?? 0) || undefined
      }
      this.chunks = undefined
    } catch (error) {
      try { db.close() } catch { /* ignore */ }
      throw error
    }
    return this.db
  }

  /**
   * Open the index and begin/resume background backfill. Does not wait for the
   * archive to be fully indexed; `whenIdle()` is available for tests and
   * diagnostics.
   */
  async start() {
    this.#open()
    this.stopped = false
    this.error = undefined
    this.#schedule()
    return this
  }

  /** Stop after the current in-flight batch, then close the index database. */
  async stop() {
    this.stopped = true
    const task = this.task
    if (task !== undefined) {
      try { await task } catch { /* #run records its own failure */ }
    }
    try { this.db?.close() } catch { /* ignore */ }
    this.db = undefined
    this.chunks = undefined
  }

  /** Wake the incremental encoder after archive inserts or after a failure. */
  notifyChanged() {
    if (this.stopped) return
    this.dirty = true
    this.#schedule()
  }

  /** Wait until the current background pass has processed all queued rows. */
  async whenIdle() {
    while (this.task !== undefined) {
      await this.task
    }
  }

  #schedule() {
    if (this.stopped || this.task !== undefined) return
    this.dirty = false
    const task = (async () => {
      try {
        await this.#run()
      } catch (error) {
        this.error = String(error?.message ?? error)
        this.log('warn', `history semantic index batch failed: ${this.error}`)
      }
    })()
    this.task = task
    void task.finally(() => {
      if (this.task !== task) return
      this.task = undefined
      if (!this.stopped && this.dirty) this.#schedule()
    })
  }

  async #run() {
    const db = this.#open()
    while (!this.stopped) {
      const rows = this.historyStore.semanticRowsAfter(this.lastRowId, this.batchSize)
      if (rows.length === 0) break
      const lastRowId = rows.at(-1).rowId
      const pending = []
      for (const row of rows) {
        const pieces = chunkHistoryText(row.text)
        for (let index = 0; index < pieces.length; index++) {
          pending.push({
            id: `history-${row.rowId}-${index}`,
            rowId: row.rowId,
            chatKey: row.chatKey,
            messageId: row.messageId,
            chatName: row.chatName,
            senderId: row.senderId,
            senderName: row.senderName,
            timeMs: row.timeMs,
            addressed: row.addressed === true ? 1 : 0,
            isSelf: row.isSelf === true ? 1 : 0,
            chunkIndex: index,
            chunkCount: pieces.length,
            text: pieces[index],
            messageText: row.text,
          })
        }
      }
      let vectors = []
      if (pending.length > 0) {
        vectors = await this.embedder.embed(pending.map(chunk => chunk.text), { query: false })
        if (!Array.isArray(vectors) || vectors.length !== pending.length) {
          throw new HistorySemanticError('HISTORY_SEMANTIC_BAD_OUTPUT', 'local history embedding returned the wrong number of vectors')
        }
        if (vectors.some(vector => (
          vector === null
          || typeof vector !== 'object'
          || (!Array.isArray(vector) && !(vector instanceof Float32Array))
          || vector.length === 0
        ))) {
          throw new HistorySemanticError('HISTORY_SEMANTIC_BAD_OUTPUT', 'local history embedding returned an invalid vector')
        }
      }
      const insert = db.prepare(`
        INSERT OR REPLACE INTO chunks
          (id, rowid, chat_key, message_id, chat_name, sender_id, sender_name, time_ms,
           addressed, is_self, chunk_index, chunk_count, text, message_text, embedding,
           embedding_dim, model_key, indexed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      const now = Date.now()
      const added = []
      db.exec('BEGIN IMMEDIATE')
      try {
        for (let index = 0; index < pending.length; index++) {
          const chunk = pending[index]
          const floats = new Float32Array(vectors[index])
          insert.run(
            chunk.id,
            chunk.rowId,
            chunk.chatKey,
            chunk.messageId,
            chunk.chatName ?? null,
            chunk.senderId,
            chunk.senderName,
            chunk.timeMs,
            chunk.addressed,
            chunk.isSelf,
            chunk.chunkIndex,
            chunk.chunkCount,
            chunk.text,
            chunk.messageText,
            vectorBuffer(floats),
            floats.length,
            this.modelKey(),
            now,
          )
          added.push({
            ...chunk,
            embedding: floats,
            embeddingDim: floats.length,
            modelKey: this.modelKey(),
            indexedAt: now,
          })
        }
        this.#putMeta('lastRowId', lastRowId)
        this.#putMeta('updatedAt', now)
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
      this.lastRowId = lastRowId
      this.updatedAt = now
      this.error = undefined
      if (this.chunks !== undefined) this.chunks.push(...added)
    }
  }

  #loadChunks() {
    const db = this.#open()
    const rows = db.prepare(`
      SELECT id, rowid, chat_key, message_id, chat_name, sender_id, sender_name,
             time_ms, addressed, is_self, chunk_index, chunk_count, text, message_text,
             embedding, embedding_dim, model_key, indexed_at
      FROM chunks ORDER BY rowid ASC, chunk_index ASC
    `).all()
    const chunks = []
    for (const row of rows) {
      const embedding = vectorFromBuffer(row.embedding, Number(row.embedding_dim))
      if (embedding === undefined) continue
      chunks.push({
        id: row.id,
        rowId: Number(row.rowid),
        chatKey: row.chat_key,
        messageId: row.message_id,
        chatName: row.chat_name ?? undefined,
        senderId: row.sender_id,
        senderName: row.sender_name,
        timeMs: Number(row.time_ms),
        addressed: row.addressed === 1,
        isSelf: row.is_self === 1,
        chunkIndex: Number(row.chunk_index),
        chunkCount: Number(row.chunk_count),
        text: row.text,
        messageText: row.message_text,
        embedding,
        embeddingDim: Number(row.embedding_dim),
        modelKey: row.model_key,
        indexedAt: Number(row.indexed_at),
      })
    }
    this.chunks = chunks
    return chunks
  }

  #indexSummary() {
    const rows = this.chunks ?? this.#loadChunks()
    const messageIds = new Set(rows.map(row => `${row.chatKey}\u0000${row.messageId}`))
    return {
      indexFile: this.indexFile,
      indexedMessages: messageIds.size,
      indexedChunks: rows.length,
      lastRowId: this.lastRowId,
      updatedAt: this.updatedAt,
      indexing: this.task !== undefined,
      ...(this.error === undefined ? {} : { error: this.error }),
    }
  }

  /**
   * Query the history index. All archived chats are eligible unless the
   * caller supplies chat filters or an internal allowedChats scope. A hit
   * carries the full original message text, chat/time/sender metadata and its
   * local cosine/hybrid scores.
   */
  async search(input = {}) {
    const options = searchDefaults(input)
    const chunks = this.chunks ?? this.#loadChunks()
    if (chunks.length === 0) {
      return {
        query: options.query,
        mode: options.mode,
        topK: options.topK,
        minSimilarity: options.minSimilarity,
        returned: 0,
        total: 0,
        results: [],
        index: this.#indexSummary(),
        hint: 'The chat-archive semantic index has no embedded messages yet.',
      }
    }
    const vectors = await this.embedder.embed([options.query], { query: true })
    const queryVector = vectors?.[0]
    if (!queryVector || queryVector.length === 0) {
      throw new HistorySemanticError('HISTORY_SEMANTIC_BAD_OUTPUT', 'local history embedding returned no query vector')
    }
    const terms = keywordTerms(options.query)
    const scored = []
    for (const chunk of chunks) {
      if (options.chat !== undefined && chunk.chatKey !== options.chat) continue
      if (options.sender !== undefined && chunk.senderId !== options.sender) continue
      if (options.after !== undefined && chunk.timeMs < options.after) continue
      if (options.before !== undefined && chunk.timeMs >= options.before) continue
      if (options.allowedChats !== undefined && !options.allowedChats.has(chunk.chatKey)) continue
      const similarity = cosine(queryVector, chunk.embedding)
      if (similarity < options.minSimilarity) continue
      const lexical = keywordScore(terms, chunk.text)
      const score = options.mode === 'hybrid'
        ? HISTORY_HYBRID_SEMANTIC_WEIGHT * similarity + HISTORY_HYBRID_LEXICAL_WEIGHT * lexical
        : similarity
      if (score < options.minScore) continue
      scored.push({ chunk, similarity, lexical, score })
    }
    scored.sort((left, right) => right.score - left.score
      || right.similarity - left.similarity
      || right.chunk.timeMs - left.chunk.timeMs
      || left.chunk.id.localeCompare(right.chunk.id, 'en', { numeric: true }))
    const seen = new Set()
    const allHits = []
    for (const hit of scored) {
      const key = `${hit.chunk.chatKey}\u0000${hit.chunk.messageId}`
      if (seen.has(key)) continue
      seen.add(key)
      allHits.push(hit)
    }
    const hits = allHits.slice(0, options.topK)
    const results = hits.map((hit, index) => ({
      rank: index + 1,
      id: hit.chunk.id,
      rowId: hit.chunk.rowId,
      messageId: hit.chunk.messageId,
      chat: hit.chunk.chatKey,
      chatKey: hit.chunk.chatKey,
      ...(hit.chunk.chatName === undefined ? {} : { chatName: hit.chunk.chatName }),
      senderId: hit.chunk.senderId,
      senderName: hit.chunk.senderName,
      time: hit.chunk.timeMs,
      timeMs: hit.chunk.timeMs,
      timeIso: formatLocalIso(hit.chunk.timeMs),
      isSelf: hit.chunk.isSelf,
      addressed: hit.chunk.addressed,
      text: hit.chunk.messageText,
      matchedText: hit.chunk.text,
      chunkIndex: hit.chunk.chunkIndex,
      chunkCount: hit.chunk.chunkCount,
      similarity: round4(hit.similarity),
      keywordScore: round4(hit.lexical),
      score: round4(hit.score),
    }))
    return {
      query: options.query,
      mode: options.mode,
      topK: options.topK,
      minSimilarity: options.minSimilarity,
      returned: results.length,
      total: allHits.length,
      results,
      index: this.#indexSummary(),
      ...(results.length === 0 ? { hint: 'No archived message passed the history semantic threshold.' } : {}),
    }
  }

  /** Index-only diagnostics; never reads every message text or loads the model. */
  async status() {
    const db = this.#open()
    const chunkRow = db.prepare('SELECT COUNT(*) AS chunks, COUNT(DISTINCT rowid) AS messages FROM chunks').get()
    const archive = this.historyStore.archiveStats?.() ?? { messages: 0, maxRowId: 0 }
    const meta = this.embedder?.meta ?? {}
    return {
      source: 'history',
      indexFile: this.indexFile,
      historyFile: this.historyFile,
      indexed: Number(chunkRow?.chunks ?? 0) > 0,
      upToDate: this.lastRowId >= archive.maxRowId,
      indexing: this.task !== undefined,
      dirty: this.dirty,
      chunks: Number(chunkRow?.chunks ?? 0),
      messages: Number(chunkRow?.messages ?? 0),
      totalMessages: archive.messages,
      lastRowId: this.lastRowId,
      maxRowId: archive.maxRowId,
      builtAt: this.builtAt,
      updatedAt: this.updatedAt,
      ...(this.error === undefined ? {} : { error: this.error }),
      modelKey: this.modelKey(),
      model: {
        id: meta.id,
        dir: meta.dir,
        dtype: meta.dtype,
        device: meta.device,
        cacheDir: meta.cacheDir,
      },
      chunking: {
        version: HISTORY_CHUNKER_VERSION,
        maxChars: HISTORY_CHUNK_MAX_CHARS,
        overlapChars: HISTORY_CHUNK_OVERLAP_CHARS,
      },
    }
  }
}
