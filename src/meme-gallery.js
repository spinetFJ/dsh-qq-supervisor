/**
 * Per-chat gallery of QQ images/memes, with independent Qwen image vectors.
 *
 * Images and indexes live under one configurable root (default on E:) and are
 * deliberately separate from the sticker cache and sticker index. Every
 * metadata row and every search is scoped by chatKey; a group can never see
 * an image or context that belongs to a private chat.
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { sniffImageType } from './media.js'
import { normalizeStickerVector, stickerCosineSimilarity, stickerNameMatchBonus } from './sticker-semantic.js'
import { clipUtf8 } from './lib/text.js'

export const MEME_GALLERY_FORMAT = 'qq-meme-gallery'
export const MEME_GALLERY_VERSION = 1
export const MEME_GALLERY_VECTOR_FORMAT = 'qq-meme-gallery-vectors'
export const MEME_GALLERY_VECTOR_VERSION = 1
export const MEME_GALLERY_MODEL_ID = 'Qwen3-VL-Embedding-2B'
export const MEME_GALLERY_DEFAULT_DIR = 'E:/models/qq-meme-gallery'
export const MEME_GALLERY_QUERY_MAX_BYTES = 50 * 1024 * 1024
export const MEME_GALLERY_QUERY_PROMPT = 'Retrieve relevant QQ chat meme images for the query.'
const MEME_GALLERY_CONTEXT_MAX_MESSAGES = 4
const MEME_GALLERY_CONTEXT_MAX_AGE_MS = 30 * 60 * 1000
const CHAT_KEY_PATTERN = /^(?:private|group):\d+$/

function stringValue(value, maxBytes = 2_000) {
  return clipUtf8(String(value ?? '').trim(), maxBytes)
}

function numberValue(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function digestHex(value) {
  return createHash('sha256').update(value).digest('hex')
}

function galleryLabel(value) {
  return String(value ?? '')
    .trim()
    .replace(/^\[+|\]+$/g, '')
    .replace(/\.(?:jpe?g|png|gif|webp)$/i, '')
    .trim()
    .toLowerCase()
}

function galleryNameMatchBonus(query, entry) {
  const normalizedQuery = galleryLabel(query)
  if (normalizedQuery.length === 0) return 0
  let bonus = 0
  for (const raw of [entry?.attachmentName, entry?.text]) {
    const label = galleryLabel(raw)
    if (label.length === 0) continue
    bonus = Math.max(bonus, stickerNameMatchBonus(normalizedQuery, label))
  }
  return bonus
}

function occurrenceId(chatKey, messageId, attachmentId) {
  return `meme-${createHash('sha1').update(`${chatKey}\u0000${messageId}\u0000${attachmentId}`).digest('hex').slice(0, 20)}`
}

/**
 * Render one message into the compact before/after context kept beside an
 * image occurrence. Message text is old chat data; callers treat it as data.
 */
function compactContextMessage(message) {
  if (message === null || typeof message !== 'object') return undefined
  const text = stringValue(message.text, 540)
  if (text.length === 0) return undefined
  const messageId = message.messageId === undefined || message.messageId === null
    ? ''
    : String(message.messageId)
  if (messageId.length === 0) return undefined
  return {
    messageId,
    ...(message.senderId === undefined || message.senderId === null ? {} : { senderId: String(message.senderId) }),
    ...(typeof message.senderName === 'string' && message.senderName.trim().length > 0
      ? { senderName: stringValue(message.senderName, 120) }
      : {}),
    ...(numberValue(message.timeMs, undefined) === undefined ? {} : { timeMs: numberValue(message.timeMs, undefined) }),
    text,
  }
}

function normalizeContextMessages(messages) {
  const output = []
  const seen = new Set()
  for (const message of Array.isArray(messages) ? messages : []) {
    const compact = compactContextMessage(message)
    if (compact === undefined || seen.has(compact.messageId)) continue
    seen.add(compact.messageId)
    output.push(compact)
  }
  return output.slice(-MEME_GALLERY_CONTEXT_MAX_MESSAGES)
}

/**
 * Extract the chat key(s) from a current QQ envelope. The supervisor tool
 * refuses to guess when a digest mentions multiple chats.
 * @param {unknown} requestText
 */
export function extractMemeChatKeys(requestText) {
  const keys = []
  const text = String(requestText ?? '')
  for (const match of text.matchAll(/<qq-message\b[^>]*\bchat="([^"]+)"/g)) {
    const chat = match[1]
    if (!CHAT_KEY_PATTERN.test(chat)) continue
    if (!keys.includes(chat)) keys.push(chat)
  }
  return keys
}

/** @param {unknown} value */
export function isMemeChatKey(value) {
  return typeof value === 'string' && CHAT_KEY_PATTERN.test(value)
}

export class MemeGallery {
  /**
   * @param {{
   *   directory: string,
   *   embedder: { embedImages(items: {id: string, path: string}[]): Promise<any[]>, embedTexts(texts: string[], options?: {prompt?: string}): Promise<number[][]> },
   *   modelDir: string,
   *   modelId?: string,
   *   log?: (level: string, message: string) => void,
   * }} options
   */
  constructor(options) {
    this.directory = path.resolve(options.directory)
    this.imagesDirectory = path.join(this.directory, 'images')
    this.metadataFile = path.join(this.directory, 'gallery.json')
    this.vectorIndexFile = path.join(this.directory, 'meme-vector-index.json')
    this.embedder = options.embedder
    // Remote embedding providers report meta.dir as a canonical http(s) URL;
    // keep it verbatim so the persisted vector index distinguishes endpoints
    // and never rewrites a URL into a local filesystem path.
    this.modelDir = typeof options.modelDir === 'string' && /^[a-z][a-z0-9+.-]*:\/\//i.test(options.modelDir)
      ? options.modelDir
      : path.resolve(options.modelDir)
    this.modelId = options.modelId ?? MEME_GALLERY_MODEL_ID
    this.log = options.log
    this.state = undefined
    this.stateLoaded = false
    this.vectorState = undefined
    this.vectorStateLoaded = false
    this.chain = Promise.resolve()
  }

  #run(operation) {
    const next = this.chain.then(operation, operation)
    this.chain = next.then(() => undefined, () => undefined)
    return next
  }

  async #loadMetadata() {
    if (this.stateLoaded) return this.state
    let parsed
    try {
      parsed = JSON.parse(await fs.readFile(this.metadataFile, 'utf8'))
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.log?.('warn', `could not read meme gallery metadata: ${String(error?.message ?? error)}`)
      }
    }
    const entries = parsed?.format === MEME_GALLERY_FORMAT
      && parsed?.version === MEME_GALLERY_VERSION
      && Array.isArray(parsed.entries)
      ? parsed.entries.filter(entry => entry !== null && typeof entry === 'object')
      : []
    this.state = { format: MEME_GALLERY_FORMAT, version: MEME_GALLERY_VERSION, entries }
    this.stateLoaded = true
    return this.state
  }

  async #saveMetadata() {
    await fs.mkdir(this.directory, { recursive: true })
    const temporary = `${this.metadataFile}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
    await fs.writeFile(temporary, JSON.stringify(this.state))
    try {
      await fs.rename(temporary, this.metadataFile)
    } catch (error) {
      if (error?.code !== 'EEXIST' && error?.code !== 'EPERM') throw error
      await fs.rm(this.metadataFile, { force: true })
      await fs.rename(temporary, this.metadataFile)
    }
  }

  #emptyVectorState() {
    return {
      format: MEME_GALLERY_VECTOR_FORMAT,
      version: MEME_GALLERY_VECTOR_VERSION,
      modelId: this.modelId,
      modelDir: this.modelDir,
      entries: {},
    }
  }

  async #loadVectors() {
    if (this.vectorStateLoaded) return this.vectorState
    let parsed
    let compatible = false
    try {
      parsed = JSON.parse(await fs.readFile(this.vectorIndexFile, 'utf8'))
      compatible = parsed?.format === MEME_GALLERY_VECTOR_FORMAT
        && parsed?.version === MEME_GALLERY_VECTOR_VERSION
        && parsed?.modelId === this.modelId
        && parsed?.modelDir === this.modelDir
        && parsed?.entries !== null
        && typeof parsed?.entries === 'object'
        && !Array.isArray(parsed.entries)
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.log?.('warn', `could not read meme gallery vector index: ${String(error?.message ?? error)}`)
      }
    }
    if (!compatible) {
      if (parsed !== undefined) this.log?.('info', 'meme gallery vector index model/layout changed; rebuilding vectors')
      this.vectorState = this.#emptyVectorState()
    } else {
      const entries = {}
      for (const [sha, row] of Object.entries(parsed.entries)) {
        const frames = Array.isArray(row?.vectors) ? row.vectors : Array.isArray(row) ? row : []
        if (frames.length === 0) continue
        try {
          entries[sha] = frames.map(frame => normalizeStickerVector(frame))
        } catch {
          // Invalid vector rows are simply rebuilt from the image file.
        }
      }
      this.vectorState = { ...this.#emptyVectorState(), entries }
    }
    this.vectorStateLoaded = true
    return this.vectorState
  }

  async #saveVectors() {
    await fs.mkdir(this.directory, { recursive: true })
    const temporary = `${this.vectorIndexFile}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
    await fs.writeFile(temporary, JSON.stringify(this.vectorState))
    try {
      await fs.rename(temporary, this.vectorIndexFile)
    } catch (error) {
      if (error?.code !== 'EEXIST' && error?.code !== 'EPERM') throw error
      await fs.rm(this.vectorIndexFile, { force: true })
      await fs.rename(temporary, this.vectorIndexFile)
    }
  }

  /**
   * Copy one image into the gallery by content hash. The source path is a
   * local QQ attachment or an already downloaded media file; the returned file
   * stays independent from the source cache.
   */
  async #storeImage(sourcePath) {
    const bytes = await fs.readFile(sourcePath)
    const type = sniffImageType(bytes)
    if (type === undefined) throw new Error('meme gallery only stores PNG/JPEG/WebP/GIF images')
    const sha256 = digestHex(bytes)
    const file = `${sha256}${type.ext}`
    const target = path.join(this.imagesDirectory, file)
    await fs.mkdir(this.imagesDirectory, { recursive: true })
    let existing = false
    try {
      const stat = await fs.stat(target)
      existing = stat.isFile() && stat.size === bytes.length
    } catch {
      existing = false
    }
    if (!existing) {
      const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
      await fs.writeFile(temporary, bytes)
      try {
        await fs.rename(temporary, target)
      } catch (error) {
        if (error?.code !== 'EEXIST' && error?.code !== 'EPERM') throw error
        await fs.rm(target, { force: true })
        await fs.rename(temporary, target)
      }
    }
    return { sha256, file, mime: type.mime, bytes: bytes.length }
  }

  /** @param {string} sha256 */
  async #embedImage(sha256, file) {
    const absolute = path.join(this.imagesDirectory, file)
    const [encoded] = await this.embedder.embedImages([{ id: file, path: absolute }])
    const frames = Array.isArray(encoded?.vectors) ? encoded.vectors : []
    if (frames.length === 0) throw new Error('meme embedding worker returned no vectors')
    return frames.map(frame => normalizeStickerVector(frame))
  }

  /**
   * Add context after older images and optionally add the current image
   * occurrences. Called once for every accepted QQ message (also text-only
   * messages, which can become the context after an earlier image).
   *
   * @param {{
   *   chatKey: string,
   *   chatName?: string,
   *   messageId: string,
   *   senderId: string,
   *   senderName?: string,
   *   timeMs: number,
   *   text?: string,
   *   images?: { id: string, path: string, name?: string }[],
   *   contextBefore?: any[],
   *   contextAfter?: any[],
   * }} input
   */
  async ingestMessage(input) {
    if (!isMemeChatKey(input?.chatKey)) throw new Error('meme gallery requires a valid chat key')
    const messageId = String(input?.messageId ?? '').trim()
    if (messageId.length === 0) throw new Error('meme gallery requires a message id')
    return await this.#run(async () => {
      const metadata = await this.#loadMetadata()
      const vectors = await this.#loadVectors()
      const chatKey = input.chatKey
      const timeMs = numberValue(input.timeMs, Date.now())
      const now = Date.now()
      const images = Array.isArray(input.images) ? input.images : []
      const text = stringValue(input.text, 2_000)
      let metadataChanged = false
      let vectorChanged = false

      // Every accepted message becomes after-context for recent images in the
      // same chat (never for another chat). Keep it bounded.
      if (text.length > 0) {
        const context = compactContextMessage({
          messageId,
          senderId: input.senderId,
          senderName: input.senderName,
          timeMs,
          text,
        })
        if (context !== undefined) {
          for (const entry of metadata.entries) {
            if (entry.chatKey !== chatKey || entry.messageId === messageId) continue
            const entryTime = numberValue(entry.timeMs, 0)
            if (entryTime >= timeMs || timeMs - entryTime > MEME_GALLERY_CONTEXT_MAX_AGE_MS) continue
            const after = Array.isArray(entry.contextAfter) ? entry.contextAfter : []
            if (after.length >= MEME_GALLERY_CONTEXT_MAX_MESSAGES) continue
            if (after.some(item => item?.messageId === messageId)) continue
            entry.contextAfter = [...after, context]
            entry.updatedAt = now
            metadataChanged = true
          }
        }
      }

      let added = 0
      let skipped = 0
      const pendingShas = new Set()
      for (const image of images) {
        const sourcePath = typeof image?.path === 'string' ? image.path : ''
        const attachmentId = String(image?.id ?? image?.attachmentId ?? '').trim()
        if (sourcePath.length === 0 || attachmentId.length === 0) {
          skipped += 1
          continue
        }
        let stored
        try {
          stored = await this.#storeImage(sourcePath)
        } catch (error) {
          skipped += 1
          this.log?.('warn', `meme gallery could not store an image: ${String(error?.message ?? error)}`)
          continue
        }
        const id = occurrenceId(chatKey, messageId, attachmentId)
        const existing = metadata.entries.find(entry => entry.id === id)
        if (existing !== undefined) {
          skipped += 1
          continue
        }
        const contextBefore = normalizeContextMessages(input.contextBefore)
          .filter(message => message.messageId !== messageId)
        const contextAfter = normalizeContextMessages(input.contextAfter)
          .filter(message => message.messageId !== messageId)
        const entry = {
          id,
          chatKey,
          ...(typeof input.chatName === 'string' && input.chatName.trim().length > 0
            ? { chatName: stringValue(input.chatName, 160) }
            : {}),
          messageId,
          ...(typeof input.senderId === 'string' && input.senderId.length > 0 ? { senderId: input.senderId } : {}),
          ...(typeof input.senderName === 'string' && input.senderName.trim().length > 0
            ? { senderName: stringValue(input.senderName, 160) }
            : {}),
          timeMs,
          text,
          attachmentId,
          ...(typeof image?.name === 'string' && image.name.trim().length > 0
            ? { attachmentName: stringValue(image.name, 200) }
            : {}),
          ...stored,
          contextBefore,
          contextAfter,
          createdAt: now,
          updatedAt: now,
        }
        metadata.entries.push(entry)
        added += 1
        metadataChanged = true
        if (vectors.entries[entry.sha256] === undefined) pendingShas.add(entry.sha256)
      }

      if (metadataChanged) await this.#saveMetadata()

      let embedded = 0
      let embedFailed = 0
      for (const sha of pendingShas) {
        const entry = metadata.entries.find(candidate => candidate.sha256 === sha)
        if (entry === undefined) continue
        try {
          vectors.entries[sha] = await this.#embedImage(sha, entry.file)
          embedded += 1
          vectorChanged = true
        } catch (error) {
          embedFailed += 1
          this.log?.('warn', `meme gallery could not embed an image (will retry later): ${String(error?.message ?? error)}`)
        }
      }
      if (vectorChanged) await this.#saveVectors()
      return { added, skipped, embedded, embedFailed, metadataChanged }
    })
  }

  async #ensureVectorsFor(entries, vectors, filter = () => true) {
    let embedded = 0
    let failed = 0
    const pending = [...new Map(entries.filter(filter)
      .filter(entry => vectors.entries[entry.sha256] === undefined)
      .map(entry => [entry.sha256, entry])).values()]
    for (const entry of pending) {
      try {
        vectors.entries[entry.sha256] = await this.#embedImage(entry.sha256, entry.file)
        embedded += 1
      } catch (error) {
        failed += 1
        this.log?.('warn', `meme gallery could not embed a stored image: ${String(error?.message ?? error)}`)
      }
    }
    if (embedded > 0) await this.#saveVectors()
    return { embedded, failed }
  }

  /**
   * Search only the images visible in one chat. Text uses the same Qwen
   * text-to-image prompt as sticker search; an image uses the image tower.
   * The current message can be excluded so the first occurrence never
   * "recalls" itself.
   *
   * @param {{
   *   chatKey: string,
   *   query?: string,
   *   imagePath?: string,
   *   topK?: number,
   *   minSimilarity?: number,
   *   minScore?: number,
   *   excludeMessageId?: string,
   * }} input
   */
  async search(input) {
    if (!isMemeChatKey(input?.chatKey)) throw new Error('meme gallery search requires a valid chat key')
    const query = String(input.query ?? '').trim()
    const imagePath = typeof input.imagePath === 'string' && input.imagePath.trim().length > 0
      ? path.resolve(input.imagePath.trim())
      : undefined
    if (query.length === 0 && imagePath === undefined) {
      throw new Error('meme gallery search requires query or imagePath')
    }
    const topK = Math.max(1, Math.min(20, Math.trunc(Number(input.topK ?? 5)) || 5))
    const minSimilarity = Math.max(-1, Math.min(1, Number(input.minSimilarity ?? 0) || 0))
    const minScore = Math.max(0, Math.min(1, Number(input.minScore ?? 0) || 0))
    const excludeMessageId = input.excludeMessageId === undefined || input.excludeMessageId === null
      ? undefined
      : String(input.excludeMessageId)

    return await this.#run(async () => {
      const metadata = await this.#loadMetadata()
      const vectors = await this.#loadVectors()
      const chatEntries = metadata.entries.filter(entry => entry.chatKey === input.chatKey)
      const candidates = excludeMessageId === undefined
        ? chatEntries
        : chatEntries.filter(entry => entry.messageId !== excludeMessageId)
      if (candidates.length === 0) {
        return {
          chatKey: input.chatKey,
          mode: query.length > 0 && imagePath !== undefined ? 'mixed' : imagePath !== undefined ? 'image' : 'text',
          model: this.modelId,
          indexed: chatEntries.length,
          visibleEntries: 0,
          matched: 0,
          repairedVectors: 0,
          hits: [],
        }
      }
      const repaired = await this.#ensureVectorsFor(candidates, vectors)

      const queryVectors = []
      if (query.length > 0) {
        const encoded = await this.embedder.embedTexts([query], { prompt: MEME_GALLERY_QUERY_PROMPT })
        const vector = normalizeStickerVector(encoded?.[0])
        if (vector.length === 0) throw new Error('meme gallery text query returned no vector')
        queryVectors.push(vector)
      }
      if (imagePath !== undefined) {
        const stat = await fs.stat(imagePath)
        if (!stat.isFile()) throw new Error('meme gallery image query must be a regular file')
        if (stat.size > MEME_GALLERY_QUERY_MAX_BYTES) throw new Error('meme gallery query image is too large')
        const bytes = await fs.readFile(imagePath)
        if (sniffImageType(bytes) === undefined) {
          throw new Error('meme gallery image query must be JPEG, PNG, GIF or WebP')
        }
        const items = await this.embedder.embedImages([{ id: 'meme-query', path: imagePath }])
        const frames = Array.isArray(items?.[0]?.vectors) ? items[0].vectors : []
        for (const frame of frames) queryVectors.push(normalizeStickerVector(frame))
        if (queryVectors.length === 0) throw new Error('meme gallery image query returned no vector')
      }

      const grouped = new Map()
      const visibleEntries = candidates.length
      for (const entry of candidates) {
        const imageVectors = vectors.entries[entry.sha256]
        if (!Array.isArray(imageVectors) || imageVectors.length === 0) continue
        let best = -Infinity
        for (const queryVector of queryVectors) {
          for (const imageVector of imageVectors) {
            const score = stickerCosineSimilarity(queryVector, imageVector)
            if (score > best) best = score
          }
        }
        const nameBonus = query.length > 0 ? galleryNameMatchBonus(query, entry) : 0
        const score = Math.min(1, best + nameBonus)
        if (!Number.isFinite(best) || best < minSimilarity || score < minScore) continue
        const previous = grouped.get(entry.sha256)
        if (previous === undefined) {
          grouped.set(entry.sha256, { entry, similarity: best, score, nameBonus, seenCount: 1 })
        } else {
          previous.seenCount += 1
          if (score > previous.score
            || (score === previous.score && best > previous.similarity)
            || (score === previous.score && best === previous.similarity
              && Number(entry.timeMs) > Number(previous.entry.timeMs))) {
            previous.entry = entry
            previous.similarity = best
            previous.score = score
            previous.nameBonus = nameBonus
          }
        }
      }

      const hits = [...grouped.values()]
        .sort((left, right) => right.score - left.score
          || right.similarity - left.similarity
          || Number(right.entry.timeMs) - Number(left.entry.timeMs)
          || String(left.entry.id).localeCompare(String(right.entry.id)))
        .slice(0, topK)
        .map(({ entry, similarity, score, nameBonus, seenCount }) => ({
          id: entry.id,
          chatKey: entry.chatKey,
          ...(entry.chatName === undefined ? {} : { chatName: entry.chatName }),
          messageId: entry.messageId,
          senderId: entry.senderId,
          senderName: entry.senderName,
          timeMs: entry.timeMs,
          text: entry.text,
          attachmentId: entry.attachmentId,
          attachmentName: entry.attachmentName,
          sha256: entry.sha256,
          path: path.join(this.imagesDirectory, entry.file),
          file: entry.file,
          mime: entry.mime,
          bytes: entry.bytes,
          similarity: Number(similarity.toFixed(4)),
          score: Number(score.toFixed(4)),
          ...(nameBonus > 0 ? { nameMatch: nameBonus >= 0.12 ? 'exact' : 'partial' } : {}),
          seenCount,
          contextBefore: Array.isArray(entry.contextBefore) ? entry.contextBefore : [],
          contextAfter: Array.isArray(entry.contextAfter) ? entry.contextAfter : [],
        }))

      return {
        chatKey: input.chatKey,
        mode: query.length > 0 && imagePath !== undefined ? 'mixed' : imagePath !== undefined ? 'image' : 'text',
        model: this.modelId,
        indexed: chatEntries.length,
        visibleEntries,
        matched: grouped.size,
        repairedVectors: repaired.embedded,
        hits,
      }
    })
  }

  /**
   * Load the gallery and fill any vectors that failed to encode earlier.
   * Used by the startup prewarm task; never downloads images or calls QQ.
   */
  async warmUp() {
    return await this.#run(async () => {
      const metadata = await this.#loadMetadata()
      const vectors = await this.#loadVectors()
      const repaired = await this.#ensureVectorsFor(metadata.entries, vectors)
      const unique = new Set(metadata.entries.map(entry => entry.sha256))
      let vectorCount = 0
      for (const sha of unique) vectorCount += vectors.entries[sha]?.length ?? 0
      return {
        entries: metadata.entries.length,
        images: unique.size,
        vectors: vectorCount,
        repairedVectors: repaired.embedded,
        metadataFile: this.metadataFile,
        vectorIndexFile: this.vectorIndexFile,
      }
    })
  }

  /** Counts and on-disk sizes; no image content is returned. */
  async status(chatKey) {
    return await this.#run(async () => {
      const metadata = await this.#loadMetadata()
      const vectors = await this.#loadVectors()
      const entries = isMemeChatKey(chatKey)
        ? metadata.entries.filter(entry => entry.chatKey === chatKey)
        : metadata.entries
      const unique = new Set(metadata.entries.map(entry => entry.sha256))
      const size = async file => {
        try { return (await fs.stat(file)).size } catch { return 0 }
      }
      return {
        entries: entries.length,
        images: new Set(entries.map(entry => entry.sha256)).size,
        totalEntries: metadata.entries.length,
        totalImages: unique.size,
        vectors: [...unique].reduce((sum, sha) => sum + (vectors.entries[sha]?.length ?? 0), 0),
        metadataFile: this.metadataFile,
        vectorIndexFile: this.vectorIndexFile,
        metadataBytes: await size(this.metadataFile),
        vectorIndexBytes: await size(this.vectorIndexFile),
      }
    })
  }
}
