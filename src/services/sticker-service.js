/**
 * Sticker service: the sticker cache directory, its relocation on setting
 * changes, list/save/remove/search and the semantic index, extracted verbatim
 * from QQSupervisorRuntime. All shared state stays on the runtime and is read
 * dynamically through this.rt (config/workspaceRoot/lastStickerRoot are
 * replaced during the lifecycle; never snapshot them). Cross-subsystem calls
 * go through public runtime methods only.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { moveDirectoryContents } from '../fs-migrate.js'
import { resolveMediaRoot } from '../media.js'
import { StickerSemanticIndex } from '../sticker-semantic.js'
import { listStickers, removeSticker, resolveSticker, saveSticker } from '../stickers.js'

export class StickerService {
  /** @param {any} runtime */
  constructor(runtime) {
    this.rt = runtime
  }

  /** Current effective sticker directory (follows the live stickerDir setting). */
  stickerRoot() {
    const setting = typeof this.rt.config.stickerDir === 'string' && this.rt.config.stickerDir.trim().length > 0
      ? this.rt.config.stickerDir.trim()
      : '.qq-stickers'
    return resolveMediaRoot(this.rt.workspaceRoot, setting)
  }

  scheduleStickerRelocation() {
    this.rt.stickerMigration = this.rt.stickerMigration
      .then(() => this.relocateStickerCacheIfNeeded())
      .catch(error => this.rt.log('warn', `sticker directory migration failed: ${String(error?.message ?? error)}`))
  }

  /**
   * When the live stickerDir setting changes, move every existing cache file
   * to the new directory instead of leaving it behind.
   */
  async relocateStickerCacheIfNeeded() {
    const next = this.stickerRoot()
    const previous = this.rt.lastStickerRoot
    if (next === previous) return
    try {
      const stats = await moveDirectoryContents(previous, next)
      for (const error of stats.errors) {
        this.rt.log('warn', `sticker migration skipped ${error.path}: ${error.message}`)
      }
      if (stats.movedFiles + stats.deduplicated + stats.renamed > 0) {
        this.rt.log('info', `sticker cache moved from ${previous} to ${next}: ${stats.movedFiles} files, ${stats.deduplicated} deduplicated, ${stats.renamed} renamed`)
      }
    } catch (error) {
      this.rt.log('warn', `could not move sticker cache from ${previous} to ${next}: ${String(error?.message ?? error)}`)
    } finally {
      this.rt.lastStickerRoot = next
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
      const download = await this.rt.downloadAttachments([id], signal)
      const item = download.results[0]
      if (item === undefined || item.ok !== true) throw new Error(item?.error ?? `could not download attachment ${id}`)
      bytes = await fs.readFile(item.path)
      if (fallbackName === undefined || String(fallbackName).trim().length === 0) fallbackName = item.name
    } else if (typeof sourcePath === 'string' && sourcePath.trim().length > 0) {
      const cwd = this.rt.currentDirectory(agent)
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
      maxBytes: this.rt.config.stickerMaxBytes,
      maxCount: this.rt.config.stickerMaxCount,
    })
    return { ...info, directory: this.stickerRoot() }
  }

  /** @param {string} spec */
  async stickerRemove(spec) {
    return removeSticker(this.stickerRoot(), spec)
  }

  getStickerSemanticIndex() {
    const directory = this.stickerRoot()
    const { modelDir, pythonPath, indexFile } = this.rt.getStickerEmbeddingPaths()
    const selected = this.rt.resolveMultimodalEmbedder()
    // Provider 'none' (local off + API unavailable): no worker, no index.
    if (selected.provider === 'none') return undefined
    const key = JSON.stringify({ directory, modelDir, pythonPath, indexFile, provider: selected.provider, providerKey: selected.key })
    if (this.rt.stickerSemantic === undefined || this.rt.stickerSemanticKey !== key) {
      // Do not call the old index's stop(): its embedder is now the shared
      // worker also used by send recall. The worker lifecycle is owned by
      // #getStickerEmbeddingWorker()/runtime.stop(), not by one index.
      // In API mode the index must carry the API model id (meta.id): the
      // persisted index records modelId and is rebuilt when it changes, so a
      // fixed local model id would silently reuse vectors from another model.
      this.rt.stickerSemantic = new StickerSemanticIndex({
        directory,
        indexFile,
        embedder: selected.embedder,
        modelDir: selected.modelDir,
        ...(selected.modelId === undefined ? {} : { modelId: selected.modelId }),
        log: (level, message) => this.rt.log(level, message),
      })
      this.rt.stickerSemanticKey = key
    }
    return this.rt.stickerSemantic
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
    if (this.rt.config.stickerEmbeddingEnabled === false) {
      throw new Error('sticker semantic search is disabled by stickerEmbeddingEnabled=false')
    }
    const index = this.getStickerSemanticIndex()
    if (index === undefined) {
      return {
        query,
        model: 'none',
        indexed: 0,
        matched: 0,
        hits: [],
        disabled: true,
        warning: 'sticker semantic search is disabled: both local and API embedding are disabled',
      }
    }
    return await index.search({
      query,
      limit: input.limit,
      minScore: input.minScore,
      signal: input.signal,
    })
  }

  /** Load the sticker vector index and make the local model worker resident. */
  async warmStickerSemanticIndex() {
    if (this.rt.config.stickerEmbeddingEnabled === false) return undefined
    const index = this.getStickerSemanticIndex()
    if (index === undefined) return undefined
    return await index.warmUp()
  }

  /** @param {string} spec */
  async readStickerForSend(spec) {
    const info = await resolveSticker(this.stickerRoot(), spec)
    const bytes = await fs.readFile(info.path)
    if (bytes.length > this.rt.config.stickerMaxBytes) {
      throw new Error(`sticker is ${bytes.length} bytes, over the ${this.rt.config.stickerMaxBytes}-byte sticker limit`)
    }
    return { ...info, bytes }
  }
}
