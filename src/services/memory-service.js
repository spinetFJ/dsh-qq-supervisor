/**
 * Memory service: the MEMORY.md prompt cache, qq_memory read/append/slang
 * writes, the local multi-source semantic store and the history semantic
 * index lifecycle/status, extracted verbatim from QQSupervisorRuntime. All
 * shared state stays on the runtime and is read dynamically through this.rt
 * (config/workspaceRoot/memoryPath/memoryText/historyStore/stopping are
 * replaced during the lifecycle; never snapshot them). Cross-subsystem calls
 * (including the auto-recall settings used by the status shapes) go through
 * public runtime methods only.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { appendMemory, appendMarkdownFile, readMemory } from '../memory.js'
import { MultiSourceMemorySearch } from '../memory-search.js'
import { HistorySemanticIndex } from '../history-semantic-index.js'
import { clipUtf8 } from '../lib/text.js'

const MEMORY_REFRESH_BYTES = 4 * 1024 * 1024
const SLANG_APPEND_MAX_BYTES = 1_048_576

export class MemoryService {
  /** @param {any} runtime */
  constructor(runtime) {
    this.rt = runtime
  }

  async refreshMemory() {
    try {
      const text = await readMemory(this.rt.workspaceRoot, this.rt.config.memoryFile)
      this.rt.memoryText = clipUtf8(text, MEMORY_REFRESH_BYTES)
    } catch (error) {
      this.rt.memoryText = ''
      this.rt.log('warn', `memory read failed: ${String(error?.message ?? error)}`)
    }
  }

  async memoryRead() {
    await this.refreshMemory()
    const content = clipUtf8(this.rt.memoryText.trim(), this.rt.config.memoryMaxBytes)
    return { file: this.rt.memoryPath, bytes: Buffer.byteLength(this.rt.memoryText, 'utf8'), content }
  }

  async memoryAppend(text) {
    if (typeof text !== 'string' || text.trim().length === 0) throw new Error('text must contain non-whitespace characters')
    const result = await appendMemory(this.rt.workspaceRoot, this.rt.config.memoryFile, text, this.rt.config.memoryMaxBytes)
    await this.refreshMemory()
    return { ...result, file: this.rt.memoryPath }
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
    const configured = String(this.rt.config.slangFile ?? '').trim()
    if (configured.length === 0) {
      const error = new Error('slangFile is not configured; cannot write the group-slang table')
      error.code = 'SLANG_NOT_CONFIGURED'
      throw error
    }
    const slangPath = path.isAbsolute(configured) ? path.normalize(configured) : path.resolve(this.rt.workspaceRoot, configured)
    try {
      await fs.access(slangPath)
    } catch {
      const error = new Error(`group-slang table not found: ${slangPath}; create it with a Markdown header (词条/含义) first`)
      error.code = 'SLANG_FILE_NOT_FOUND'
      throw error
    }
    const store = await this.getMemorySearchStore()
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
    const configured = String(this.rt.config.memoryEmbeddingModelDir ?? '').trim()
    return configured.length > 0
      ? (path.isAbsolute(configured) ? path.normalize(configured) : path.resolve(this.rt.workspaceRoot, configured))
      : 'E:/models/qq-memory-embedding'
  }

  /** Current local memory embedding model directory (public for the runtime selector). */
  memoryEmbeddingModelDir() {
    return this.#memoryEmbeddingModelDir()
  }

  async getMemorySearchStore() {
    // Provider 'none' (local off + API unavailable): no embedder, no index.
    const selected = await this.rt.resolveTextEmbedder()
    if (selected.provider === 'none') return undefined
    const modelDir = this.#memoryEmbeddingModelDir()
    const indexDir = path.dirname(this.rt.config.historyFile)
    const memoryIndexFile = path.join(indexDir, 'memory-semantic-index.json')
    const configuredSlang = String(this.rt.config.slangFile ?? '').trim()
    const slangPath = configuredSlang.length > 0
      ? (path.isAbsolute(configuredSlang) ? path.normalize(configuredSlang) : path.resolve(this.rt.workspaceRoot, configuredSlang))
      : undefined
    const slangIndexFile = path.join(indexDir, 'slang-semantic-index.json')
    const key = JSON.stringify({ memoryPath: this.rt.memoryPath, indexDir, modelDir, slangPath: slangPath ?? '', provider: selected.provider, providerKey: selected.key })
    if (this.rt.memorySearchStore === undefined || this.rt.memorySearchStoreKey !== key) {
      this.rt.memorySearchStore = new MultiSourceMemorySearch({
        memoryPath: this.rt.memoryPath,
        memoryIndexFile,
        ...(slangPath === undefined ? {} : { slangPath }),
        slangIndexFile,
        embedder: selected.embedder,
      })
      this.rt.memorySearchStoreKey = key
    }
    return this.rt.memorySearchStore
  }

  #historySemanticIndexFile() {
    return path.join(path.dirname(this.rt.config.historyFile), 'history-semantic-index.sqlite')
  }

  async getHistorySemanticIndex() {
    if (this.rt.config.historySemanticEnabled === false || this.rt.historyStore === undefined) return undefined
    const selected = await this.rt.resolveTextEmbedder()
    if (selected.provider === 'none') return undefined
    const modelDir = this.#memoryEmbeddingModelDir()
    const indexFile = this.#historySemanticIndexFile()
    const key = JSON.stringify({ historyFile: this.rt.historyStore.file, indexFile, modelDir, provider: selected.provider, providerKey: selected.key })
    if (this.rt.historySemanticIndex === undefined || this.rt.historySemanticIndexKey !== key) {
      this.rt.historySemanticIndex = new HistorySemanticIndex({
        historyStore: this.rt.historyStore,
        indexFile,
        embedder: selected.embedder,
        log: (level, message) => this.rt.log(level, message),
      })
      this.rt.historySemanticIndexKey = key
    }
    return this.rt.historySemanticIndex
  }

  /**
   * Start the background history index and subscribe to archive inserts. A
   * failed index (for example a missing local model) is logged and left
   * unavailable; it never blocks plugin start, QQ delivery or memory recall.
   */
  async setupHistorySemanticIndex() {
    try { this.rt.offHistoryArchiveChange?.() } catch { /* ignore */ }
    this.rt.offHistoryArchiveChange = undefined
    const index = await this.getHistorySemanticIndex()
    if (index === undefined) return
    try {
      await index.start()
      this.rt.offHistoryArchiveChange = this.rt.historyStore.onChange(() => index.notifyChanged())
    } catch (error) {
      this.rt.historySemanticIndex = undefined
      this.rt.historySemanticIndexKey = undefined
      this.rt.log('warn', `history semantic index unavailable: ${String(error?.message ?? error)}`)
    }
  }

  /**
   * Read-only local semantic recall over MEMORY.md. The index is derived from
   * the current file and automatically refreshed; the memory file itself is
   * never edited here. Uses the local CPU ONNX model by default, or the
   * configured remote embedding API when apiEmbeddingEnabled is complete.
   * @param {{ query?: string, topK?: number, minSimilarity?: number, mode?: string }} input
   */
  async memorySearch(input = {}) {
    const store = await this.getMemorySearchStore()
    if (store === undefined) throw new Error('semantic search is disabled: both local and API embedding are disabled (localEmbeddingEnabled=false and apiEmbeddingEnabled unavailable)')
    const result = await store.search(input)
    return { ok: true, action: 'search', ...result }
  }

  async memorySearchStatus() {
    const store = await this.getMemorySearchStore()
    const result = store === undefined
      ? {
          indexed: false,
          disabled: true,
          reason: 'embedding-disabled',
          model: { provider: 'none', id: 'none', dir: '', dtype: 'none', available: false, missing: [] },
          sources: {},
        }
      : await store.status()
    const autoRecall = this.rt.autoMemoryRecallSettings()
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
        last: this.rt.lastAutoMemoryRecall ?? null,
      },
    }
  }

  async memoryReindex(input = {}) {
    const store = await this.getMemorySearchStore()
    if (store === undefined) throw new Error('semantic search is disabled: both local and API embedding are disabled (localEmbeddingEnabled=false and apiEmbeddingEnabled unavailable)')
    const result = await store.reindex(input)
    return { ok: true, action: 'reindex', ...result }
  }

  /** Combined history-index + automatic-recall status for operators/tests. */
  async historySemanticStatus() {
    const settings = this.rt.autoHistoryRecallSettings()
    let index
    if (this.rt.config.historySemanticEnabled === false) {
      index = { enabled: false, indexing: false, chunks: 0, messages: 0 }
    } else if (this.rt.historySemanticIndex === undefined) {
      index = { enabled: true, indexing: false, chunks: 0, messages: 0, error: 'history semantic index is not initialized' }
    } else {
      try {
        index = { enabled: true, ...(await this.rt.historySemanticIndex.status()) }
      } catch (error) {
        index = { enabled: true, indexing: false, chunks: 0, messages: 0, error: clipUtf8(String(error?.message ?? error), 300) }
      }
    }
    return {
      enabled: this.rt.config.historySemanticEnabled !== false,
      settings: {
        autoHistoryRecallEnabled: settings.enabled,
        topK: settings.topK,
        minSimilarity: settings.minSimilarity,
        minScore: settings.minScore,
        maxChars: settings.maxChars,
        timeoutMs: settings.timeoutMs,
      },
      last: this.rt.lastAutoHistoryRecall ?? null,
      index,
    }
  }
}
