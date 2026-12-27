/**
 * Embedding service: the shared resident sticker-embedding worker, the
 * send-recall VL store and the background prewarm task, extracted verbatim
 * from QQSupervisorRuntime. All shared state stays on the runtime and is read
 * dynamically through this.rt (config/workspaceRoot/memoryPath/stopping are
 * replaced during the lifecycle; never snapshot them). Cross-subsystem calls
 * go through public runtime methods only.
 */

import path from 'node:path'
import { MultiSourceMemorySearch } from '../memory-search.js'
import { QwenTextEmbedder, sendRecallVlIndexPaths } from '../send-recall-vl.js'
import { StickerEmbeddingWorker } from '../sticker-semantic.js'

export class EmbeddingService {
  /** @param {any} runtime */
  constructor(runtime) {
    this.rt = runtime
  }

  /**
   * Resolve the local model, Python and vector-cache locations. Defaults point
   * at the E drive so installing the QQ runtime never puts a multimodal model
   * or its cache under the DSH home on C.
   */
  getStickerEmbeddingPaths() {
    const resolve = (value, fallback) => {
      const configured = String(value ?? '').trim()
      const selected = configured.length > 0 ? configured : fallback
      return path.isAbsolute(selected) ? path.normalize(selected) : path.resolve(this.rt.workspaceRoot, selected)
    }
    return {
      modelDir: resolve(this.rt.config.stickerEmbeddingModelDir, 'E:/models/qq-sticker-qwen3vl'),
      pythonPath: resolve(this.rt.config.stickerEmbeddingPython, 'E:/models/qq-sticker-vl/venv/Scripts/python.exe'),
      indexFile: resolve(this.rt.config.stickerEmbeddingIndexFile, 'E:/models/qq-sticker-vl/sticker-index.json'),
    }
  }

  /**
   * One resident Python/Qwen worker shared by sticker image search and the
   * text-side pre-send memory recall. Keeping one instance is what avoids a
   * second 4 GB model load.
   */
  getStickerEmbeddingWorker() {
    const { modelDir, pythonPath, indexFile } = this.getStickerEmbeddingPaths()
    const cacheDir = path.dirname(indexFile)
    const key = JSON.stringify({ modelDir, pythonPath, cacheDir })
    if (this.rt.stickerEmbeddingWorker === undefined || this.rt.stickerEmbeddingWorkerKey !== key) {
      const previous = this.rt.stickerEmbeddingWorker
      if (previous !== undefined) {
        void previous.stop().catch(error => this.rt.log('warn', `sticker embedding worker stop: ${String(error?.message ?? error)}`))
      }
      this.rt.stickerEmbeddingWorker = new StickerEmbeddingWorker({
        pythonPath,
        modelDir,
        cacheDir,
        device: 'auto',
        log: (level, message) => this.rt.log(level, message),
      })
      this.rt.stickerEmbeddingWorkerKey = key
    }
    return this.rt.stickerEmbeddingWorker
  }

  getSendRecallVlStore() {
    const { modelDir, pythonPath, indexFile } = this.getStickerEmbeddingPaths()
    const { memoryIndexFile, slangIndexFile } = sendRecallVlIndexPaths(indexFile)
    const configuredSlang = String(this.rt.config.slangFile ?? '').trim()
    const slangPath = configuredSlang.length > 0
      ? (path.isAbsolute(configuredSlang) ? path.normalize(configuredSlang) : path.resolve(this.rt.workspaceRoot, configuredSlang))
      : undefined
    const key = JSON.stringify({
      memoryPath: this.rt.memoryPath,
      memoryIndexFile,
      slangPath: slangPath ?? '',
      slangIndexFile,
      modelDir,
      pythonPath,
    })
    if (this.rt.sendRecallVlStore === undefined || this.rt.sendRecallVlStoreKey !== key) {
      this.rt.sendRecallVlStore = new MultiSourceMemorySearch({
        memoryPath: this.rt.memoryPath,
        memoryIndexFile,
        ...(slangPath === undefined ? {} : { slangPath }),
        slangIndexFile,
        embedder: new QwenTextEmbedder({
          worker: this.getStickerEmbeddingWorker(),
          modelDir,
        }),
      })
      this.rt.sendRecallVlStoreKey = key
    }
    return this.rt.sendRecallVlStore
  }

  /**
   * Build/load the separate 2048-dimensional MEMORY.md + slang indexes for
   * pre-send recall. This uses the shared resident worker but never touches
   * memory-semantic-index.json or slang-semantic-index.json (the manual BGE
   * indexes). Called only from the background prewarm task.
   */
  async warmSendRecallVlStore() {
    if (this.rt.config.stickerEmbeddingEnabled === false) return undefined
    const store = this.getSendRecallVlStore()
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

  /**
   * Fire-and-forget background prewarm for the sticker embedding worker.
   * This is safe to call more than once: the in-flight promise is reused. It
   * never throws and never delays runtime start. If the feature is disabled
   * or the runtime is stopping, no worker or index is created.
   */
  startStickerSemanticPrewarm() {
    if (this.rt.config.stickerEmbeddingEnabled === false || this.rt.stopping) return undefined
    if (this.rt.stickerSemanticPrewarm !== undefined) return this.rt.stickerSemanticPrewarm
    const task = Promise.resolve().then(async () => {
      if (this.rt.stopping) return undefined
      const startedAt = Date.now()
      const info = await this.rt.warmStickerSemanticIndex()
      if (info === undefined || this.rt.stopping) return undefined
      this.rt.log('info', `sticker embedding prewarm ready in ${Date.now() - startedAt}ms: ${info.model} indexed=${info.indexed} vectors=${info.vectors}${info.device === undefined ? '' : ` device=${info.device}`}${info.dimension === undefined ? '' : ` dimension=${info.dimension}`}`)
      try {
        const recall = await this.rt.warmSendRecallVlStore()
        if (recall !== undefined && !this.rt.stopping) {
          this.rt.log('info', `send recall VL index prewarm ready: memoryChunks=${recall.memoryChunks} slangChunks=${recall.slangChunks ?? 0} memoryRebuilt=${recall.memoryRebuilt === true} slangRebuilt=${recall.slangRebuilt === true}`)
        }
      } catch (error) {
        if (!this.rt.stopping) {
          this.rt.log('warn', `send recall VL index prewarm failed; send recall will retry lazily: ${String(error?.message ?? error)}`)
        }
      }
      try {
        const gallery = await this.rt.warmMemeGallery()
        if (gallery !== undefined && !this.rt.stopping) {
          this.rt.log('info', `meme gallery prewarm ready: entries=${gallery.entries} images=${gallery.images} vectors=${gallery.vectors} repairedVectors=${gallery.repairedVectors}`)
        }
      } catch (error) {
        if (!this.rt.stopping) {
          this.rt.log('warn', `meme gallery prewarm failed; qq_meme and automatic meme recall will retry lazily: ${String(error?.message ?? error)}`)
        }
      }
      return info
    }).catch(error => {
      if (!this.rt.stopping) this.rt.log('warn', `sticker embedding prewarm failed; qq_sticker search will retry lazily: ${String(error?.message ?? error)}`)
      return undefined
    }).finally(() => {
      if (this.rt.stickerSemanticPrewarm === task) this.rt.stickerSemanticPrewarm = undefined
    })
    this.rt.stickerSemanticPrewarm = task
    return task
  }
}
