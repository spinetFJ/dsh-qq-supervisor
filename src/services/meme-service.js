/**
 * Meme service: the independent per-chat QQ meme gallery, its background
 * ingest chain and current-chat-only search/status, extracted verbatim from
 * QQSupervisorRuntime. All shared state stays on the runtime and is read
 * dynamically through this.rt (config/domain/abort/stopping/currentInboundText
 * are replaced during the lifecycle; never snapshot them). Cross-subsystem
 * calls go through public runtime methods only.
 */

import path from 'node:path'
import { MemeGallery, MEME_GALLERY_DEFAULT_DIR, extractMemeChatKeys, isMemeChatKey } from '../meme-gallery.js'

export class MemeService {
  /** @param {any} runtime */
  constructor(runtime) {
    this.rt = runtime
  }

  #memeGalleryPaths() {
    const configured = String(this.rt.config.memeGalleryDir ?? '').trim()
    const selected = configured.length > 0 ? configured : MEME_GALLERY_DEFAULT_DIR
    return path.isAbsolute(selected) ? path.normalize(selected) : path.resolve(this.rt.workspaceRoot, selected)
  }

  getMemeGallery() {
    const directory = this.#memeGalleryPaths()
    const { modelDir, pythonPath, indexFile } = this.rt.getStickerEmbeddingPaths()
    const selected = this.rt.resolveMultimodalEmbedder()
    // Provider 'none' (local off + API unavailable): no worker, no gallery.
    if (selected.provider === 'none') return undefined
    const key = JSON.stringify({ directory, modelDir, pythonPath, indexFile, provider: selected.provider, providerKey: selected.key })
    if (this.rt.memeGallery === undefined || this.rt.memeGalleryKey !== key) {
      // Same rule as the sticker index: in API mode modelId/modelDir come from
      // ApiEmbedder.meta so the persisted vector index is invalidated when the
      // remote model or endpoint changes.
      this.rt.memeGallery = new MemeGallery({
        directory,
        embedder: selected.embedder,
        modelDir: selected.modelDir,
        ...(selected.modelId === undefined ? {} : { modelId: selected.modelId }),
        log: (level, message) => this.rt.log(level, message),
      })
      this.rt.memeGalleryKey = key
    }
    return this.rt.memeGallery
  }

  /** Load the separate meme gallery metadata/vectors during background prewarm. */
  async warmMemeGallery() {
    if (this.rt.config.memeGalleryEnabled === false || this.rt.config.stickerEmbeddingEnabled === false) return undefined
    const gallery = this.getMemeGallery()
    if (gallery === undefined) return undefined
    return await gallery.warmUp()
  }

  /**
   * Queue the independent meme-gallery capture for one accepted QQ message.
   * Only image rows are downloaded for this hook; usual addressed/ambient
   * media download semantics are unchanged for other callers. Text-only
   * messages still update the after-context of recent images in that chat.
   */
  scheduleMemeGalleryIngest(record, previousHistory) {
    if (this.rt.config.memeGalleryEnabled === false || this.rt.config.stickerEmbeddingEnabled === false) return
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
    const task = this.rt.memeGalleryIngestChain.then(async () => {
      if (this.rt.stopping) return
      const gallery = this.getMemeGallery()
      // Embeddings disabled (local off + API unavailable): nothing to index.
      if (gallery === undefined) return
      const images = []
      const mayCaptureImages = snapshot.addressed || this.rt.config.memeGalleryCaptureAmbient !== false
      if (mayCaptureImages && snapshot.attachments.length > 0) {
        const table = this.rt.domain.table('media')
        for (const attachment of snapshot.attachments) {
          if (attachment?.kind !== 'image' || typeof attachment.id !== 'string') continue
          const row = table.get(attachment.id)
          if (row === undefined || row.kind !== 'image') continue
          let ready = row
          const alreadyDownloaded = row.status === 'downloaded'
            && typeof row.path === 'string' && row.path.length > 0
          if (!alreadyDownloaded) {
            if (this.rt.config.mediaDownload !== true) continue
            try {
              ready = await this.rt.downloadMediaRow(row, this.rt.abort?.signal)
            } catch (error) {
              if (!this.rt.stopping) {
                this.rt.log('warn', `meme gallery image download failed for ${attachment.id}: ${String(error?.message ?? error)}`)
              }
              continue
            }
          }
          if (this.rt.stopping || ready?.status !== 'downloaded' || typeof ready.path !== 'string') continue
          images.push({ id: attachment.id, path: ready.path, ...(ready.name === undefined ? {} : { name: ready.name }) })
        }
      }
      if (this.rt.stopping) return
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
      if (!this.rt.stopping) this.rt.log('warn', `meme gallery ingest failed: ${String(error?.message ?? error)}`)
    })
    this.rt.memeGalleryIngestChain = task
  }

  #currentMemeChatKey() {
    const keys = extractMemeChatKeys(this.rt.currentInboundText)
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
    if (this.rt.config.memeGalleryEnabled === false || this.rt.config.stickerEmbeddingEnabled === false) {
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
      const row = this.rt.domain?.table?.('media')?.get(rawAttachmentId)
      if (row === undefined || row.kind !== 'image') throw new Error(`unknown QQ image attachment id: ${rawAttachmentId}`)
      if (row.chatKey !== chatKey) {
        const error = new Error('permission denied: qq_meme attachment_id belongs to another chat; only the current chat gallery is searchable')
        error.code = 'MEME_SCOPE_FORBIDDEN'
        throw error
      }
      let ready = row
      if (ready.status !== 'downloaded' || typeof ready.path !== 'string' || ready.path.length === 0) {
        if (this.rt.config.mediaDownload !== true) {
          throw new Error('QQ image attachment is not downloaded and mediaDownload=false')
        }
        ready = await this.rt.downloadMediaRow(row, this.rt.abort?.signal)
      }
      imagePath = ready.path
    } else if (rawImagePath.length > 0) {
      imagePath = path.isAbsolute(rawImagePath) ? path.normalize(rawImagePath) : path.resolve(this.rt.workspaceRoot, rawImagePath)
    }
    const topK = typeof input.limit === 'number' && Number.isFinite(input.limit)
      ? Math.max(1, Math.min(10, Math.trunc(input.limit)))
      : 5
    const minSimilarity = typeof input.minSimilarity === 'number' && Number.isFinite(input.minSimilarity)
      ? Math.max(0, Math.min(1, input.minSimilarity))
      : 0
    const gallery = this.getMemeGallery()
    if (gallery === undefined) {
      return {
        ok: true,
        action: 'search',
        chatKey,
        disabled: true,
        warning: 'meme gallery search is disabled: both local and API embedding are disabled',
        indexed: 0,
        matched: 0,
        hits: [],
      }
    }
    const result = await gallery.search({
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
    if (this.rt.config.memeGalleryEnabled === false || this.rt.config.stickerEmbeddingEnabled === false) {
      throw new Error('meme gallery is disabled by memeGalleryEnabled=false or stickerEmbeddingEnabled=false')
    }
    const chatKey = this.#currentMemeChatKey()
    const gallery = this.getMemeGallery()
    if (gallery === undefined) {
      return {
        ok: true,
        action: 'status',
        chatKey,
        disabled: true,
        warning: 'meme gallery is unavailable: both local and API embedding are disabled',
        entries: 0,
        images: 0,
        vectors: 0,
      }
    }
    return { ok: true, action: 'status', chatKey, ...(await gallery.status(chatKey)) }
  }
}
