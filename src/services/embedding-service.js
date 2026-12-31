/**
 * Embedding service: the shared resident sticker-embedding worker, the
 * send-recall VL store and the background prewarm task, extracted verbatim
 * from QQSupervisorRuntime. All shared state stays on the runtime and is read
 * dynamically through this.rt (config/workspaceRoot/memoryPath/stopping are
 * replaced during the lifecycle; never snapshot them). Cross-subsystem calls
 * go through public runtime methods only.
 */

import path from 'node:path'
import { ApiEmbedder, apiEmbedderConfigKey } from '../api-embedder.js'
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

  /**
   * Describe the remote embedding API configuration on the live config.
   * Returns `{configured:false, reason}` when disabled or incomplete, otherwise
   * the concrete options for ApiEmbedder plus the cache key. `apiEmbeddingKey`
   * is the resolved plaintext key (volatile holder read through config.js).
   */
  getApiEmbeddingSettings() {
    const config = this.rt.config
    const format = config.apiEmbeddingFormat === 'dashscope' ? 'dashscope' : 'openai'
    const baseUrl = String(config.apiEmbeddingBaseUrl ?? '').trim()
    const model = String(config.apiEmbeddingModel ?? '').trim()
    const apiKey = String(config.apiEmbeddingKey ?? '').trim()
    const dimensions = Number(config.apiEmbeddingDimensions)
    const timeoutMs = Number(config.apiEmbeddingTimeoutMs)
    const batchSize = Number(config.apiEmbeddingBatchSize)
    const options = {
      format,
      baseUrl,
      model,
      apiKey,
      dimensions: Number.isFinite(dimensions) && dimensions > 0 ? Math.trunc(dimensions) : 0,
      timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.trunc(timeoutMs) : 30_000,
      batchSize: Number.isFinite(batchSize) && batchSize > 0 ? Math.trunc(batchSize) : 16,
    }
    if (config.apiEmbeddingEnabled !== true) return { configured: false, reason: 'disabled', options }
    const missing = []
    if (baseUrl.length === 0) missing.push('apiEmbeddingBaseUrl')
    if (model.length === 0) missing.push('apiEmbeddingModel')
    if (apiKey.length === 0) missing.push('apiEmbeddingKey')
    if (missing.length > 0) return { configured: false, reason: `missing ${missing.join(', ')}`, options }
    let key
    try {
      key = apiEmbedderConfigKey(options)
    } catch {
      return { configured: false, reason: 'invalid apiEmbeddingBaseUrl', options }
    }
    return { configured: true, key, options }
  }

  /** Cache identity for the model provider currently selected (API or local). */
  getEmbeddingProviderKey() {
    const settings = this.getApiEmbeddingSettings()
    if (settings.configured) return settings.key
    if (this.rt.config.localEmbeddingEnabled === false) return 'none'
    return `local:${path.resolve(this.rt.getStickerEmbeddingPaths().modelDir)}`
  }

  /**
   * Build one remote embedder shared by the text index, the history archive,
   * send recall and the multimodal sticker/meme indexes. Returns undefined
   * when the API is not fully configured.
   */
  getApiMultimodalEmbedder() {
    const settings = this.getApiEmbeddingSettings()
    if (!settings.configured) return undefined
    const key = JSON.stringify({ ...settings.options, apiKey: undefined, provider: settings.key })
    if (this.rt.apiMultimodalEmbedder === undefined || this.rt.apiMultimodalEmbedderKey !== key) {
      this.rt.apiMultimodalEmbedder = new ApiEmbedder({
        ...settings.options,
        fetchImpl: this.rt.fetchImpl,
      })
      this.rt.apiMultimodalEmbedderKey = key
    }
    return this.rt.apiMultimodalEmbedder
  }

  /**
   * Text-side embedder shared by qq_memory search and history semantic
   * indexing (the local BGE text tower, or the configured API). A configured
   * API wins; incomplete configuration fails open to the local ONNX model
   * when localEmbeddingEnabled is on. When the local models are switched off
   * and no API is usable, nothing is loaded and provider 'none' is returned.
   *
   * Async because the local embedder module is imported lazily: resolving an
   * API provider must not load Transformers.js/ONNX at all.
   * @returns {Promise<{ embedder: any, provider: 'api' | 'local' | 'none', modelDir: string, key: string }>}
   */
  async resolveTextEmbedder() {
    const settings = this.getApiEmbeddingSettings()
    if (settings.configured) {
      try {
        const embedder = new ApiEmbedder({ ...settings.options, fetchImpl: this.rt.fetchImpl })
        return { embedder, provider: 'api', modelDir: embedder.meta.dir, key: settings.key }
      } catch (error) {
        if (this.rt.config.localEmbeddingEnabled !== false) {
          this.rt.log('warn', `API text embedder unavailable (${String(error?.message ?? error)}); falling back to the local memory embedding model`)
        }
      }
    } else if (this.rt.config.apiEmbeddingEnabled === true && this.rt.config.localEmbeddingEnabled !== false) {
      this.rt.log('warn', `API embedding is enabled but ${settings.reason}; falling back to the local memory embedding model`)
    }
    if (this.rt.config.localEmbeddingEnabled === false) {
      if (settings.configured || this.rt.config.apiEmbeddingEnabled === true) {
        this.rt.log('warn', 'local embedding disabled and API embedding is unavailable; semantic search and recall are disabled')
      }
      return { embedder: undefined, provider: 'none', modelDir: '', key: 'none' }
    }
    const modelDir = this.rt.getMemoryEmbeddingModelDir()
    const { getLocalMemoryEmbedder } = await import('../memory-search.js')
    return { embedder: getLocalMemoryEmbedder(modelDir), provider: 'local', modelDir, key: `local:${modelDir}` }
  }

  /**
   * Multimodal embedder shared by sticker image search, meme gallery and the
   * send-recall VL text tower: the remote API when fully configured, else the
   * resident local Python/Qwen worker (unless localEmbeddingEnabled is off,
   * in which case nothing is started and provider 'none' is returned).
   * @returns {{ embedder: any, provider: 'api' | 'local' | 'none', modelDir: string, modelId: string | undefined, key: string }}
   */
  resolveMultimodalEmbedder() {
    const settings = this.getApiEmbeddingSettings()
    if (settings.configured) {
      try {
        const embedder = this.getApiMultimodalEmbedder()
        return { embedder, provider: 'api', modelDir: embedder.meta.dir, modelId: embedder.meta.id, key: settings.key }
      } catch (error) {
        if (this.rt.config.localEmbeddingEnabled !== false) {
          this.rt.log('warn', `API multimodal embedder unavailable (${String(error?.message ?? error)}); falling back to the local multimodal worker`)
        }
      }
    } else if (settings.reason !== 'disabled' && this.rt.config.apiEmbeddingEnabled === true && this.rt.config.localEmbeddingEnabled !== false) {
      this.rt.log('warn', `API embedding is enabled but ${settings.reason}; falling back to the local multimodal worker`)
    }
    if (this.rt.config.localEmbeddingEnabled === false) {
      if (settings.configured || this.rt.config.apiEmbeddingEnabled === true) {
        this.rt.log('warn', 'local embedding disabled and API embedding is unavailable; multimodal semantic search and recall are disabled')
      }
      return { embedder: undefined, provider: 'none', modelDir: '', modelId: undefined, key: 'none' }
    }
    const { modelDir } = this.getStickerEmbeddingPaths()
    return { embedder: this.getStickerEmbeddingWorker(), provider: 'local', modelDir, modelId: undefined, key: `local:${modelDir}` }
  }

  async getSendRecallVlStore() {
    const { modelDir, pythonPath, indexFile } = this.getStickerEmbeddingPaths()
    const { memoryIndexFile, slangIndexFile } = sendRecallVlIndexPaths(indexFile)
    const configuredSlang = String(this.rt.config.slangFile ?? '').trim()
    const slangPath = configuredSlang.length > 0
      ? (path.isAbsolute(configuredSlang) ? path.normalize(configuredSlang) : path.resolve(this.rt.workspaceRoot, configuredSlang))
      : undefined
    const selected = this.resolveMultimodalEmbedder()
    if (selected.provider === 'none') {
      // Both local and API embeddings are unavailable: no worker, no index.
      return undefined
    }
    const key = JSON.stringify({
      memoryPath: this.rt.memoryPath,
      memoryIndexFile,
      slangPath: slangPath ?? '',
      slangIndexFile,
      modelDir,
      pythonPath,
      provider: selected.key,
    })
    if (this.rt.sendRecallVlStore === undefined || this.rt.sendRecallVlStoreKey !== key) {
      const embedder = selected.provider === 'api'
        ? new QwenTextEmbedder({ worker: selected.embedder, modelDir: selected.embedder.meta.dir, modelId: selected.embedder.meta.id })
        : new QwenTextEmbedder({ worker: selected.embedder, modelDir })
      this.rt.sendRecallVlStore = new MultiSourceMemorySearch({
        memoryPath: this.rt.memoryPath,
        memoryIndexFile,
        ...(slangPath === undefined ? {} : { slangPath }),
        slangIndexFile,
        embedder,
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
    if (store === undefined) return undefined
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
