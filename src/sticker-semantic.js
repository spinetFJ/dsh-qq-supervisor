/**
 * Local image-text semantic search for the QQ sticker cache.
 *
 * The image vectors come from a local Qwen3-VL-Embedding-2B model, reached
 * through a long-lived Python worker. This module owns the cache index, the
 * worker protocol, and the small amount of similarity math; it never touches
 * QQ sends. The existing list/save/remove paths remain independent and keep
 * working when the model or worker is unavailable.
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

import { listStickers } from './stickers.js'

export const STICKER_SEMANTIC_MODEL = 'Qwen3-VL-Embedding-2B'
export const STICKER_SEMANTIC_MAX_FRAMES = 3
const INDEX_FORMAT = 'qq-sticker-vectors'
const INDEX_VERSION = 1
const WORKER_SCRIPT = fileURLToPath(new URL('./sticker_embedding_worker.py', import.meta.url))
const WORKER_STDERR_LIMIT = 16 * 1024
const NAME_MATCH_EXACT_BONUS = 0.12
const NAME_MATCH_PARTIAL_BONUS = 0.06

/** @param {unknown} value */
function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * Normalize one vector to unit L2 length. The worker already requests
 * normalized embeddings; repeating the math here keeps the index safe if a
 * model ever returns unnormalized output or an old index contains raw floats.
 *
 * @param {readonly number[]} vector
 */
export function normalizeStickerVector(vector) {
  if (!Array.isArray(vector) || vector.length === 0 || !vector.every(finiteNumber)) {
    throw new Error('sticker embedding vector is empty or not finite')
  }
  let sum = 0
  for (const value of vector) sum += value * value
  const length = Math.sqrt(sum)
  if (!Number.isFinite(length) || length <= 0) throw new Error('sticker embedding vector has zero length')
  return vector.map(value => value / length)
}

/** @param {readonly number[]} left @param {readonly number[]} right */
export function stickerCosineSimilarity(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length === 0 || left.length !== right.length) return 0
  let score = 0
  for (let index = 0; index < left.length; index += 1) {
    if (!finiteNumber(left[index]) || !finiteNumber(right[index])) return 0
    score += left[index] * right[index]
  }
  return score
}

/**
 * A small lexical tie-breaker for the human-given sticker names. Picture
 * similarity stays the main signal; an exact name match only adds a bounded
 * bonus so an obvious query such as "比心" is not buried under visually
 * similar but differently named stickers.
 *
 * @param {string} query
 * @param {string} name
 */
export function stickerNameMatchBonus(query, name) {
  const normalizedQuery = String(query ?? '').trim().toLowerCase()
  const normalizedName = String(name ?? '').trim().toLowerCase()
  if (normalizedQuery.length === 0 || normalizedName.length === 0) return 0
  if (normalizedQuery === normalizedName) return NAME_MATCH_EXACT_BONUS
  if (normalizedQuery.length >= 2 && normalizedName.length >= 2
    && (normalizedQuery.includes(normalizedName) || normalizedName.includes(normalizedQuery))) {
    return NAME_MATCH_PARTIAL_BONUS
  }
  return 0
}

/** @param {Uint8Array} bytes */
function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/** @param {readonly number[]} vector */
function compactVector(vector) {
  return vector.map(value => Number(value.toFixed(6)))
}

/**
 * One local Python process that loads the embedding model lazily. It is
 * spawned only when a search or an index refresh needs an embedding, so an
 * unconfigured or cold install does not pay model load at plugin start.
 */
export class StickerEmbeddingWorker {
  /**
   * @param {{
   *   pythonPath: string,
   *   modelDir: string,
   *   cacheDir?: string,
   *   device?: 'auto'|'cuda'|'cpu',
   *   workerScript?: string,
   *   log?: (level: string, message: string) => void,
   * }} options
   */
  constructor(options) {
    this.pythonPath = options.pythonPath
    this.modelDir = options.modelDir
    this.cacheDir = options.cacheDir
    this.device = options.device ?? 'auto'
    this.workerScript = options.workerScript ?? WORKER_SCRIPT
    this.log = options.log
    this.child = undefined
    this.pending = new Map()
    this.nextId = 1
    this.stderrTail = ''
    this.stopping = false
  }

  async #ensureChild() {
    if (this.child !== undefined) return this.child
    if (this.stopping) throw new Error('sticker embedding worker is stopping')
    // Test safety: under the Node test runner every test child process carries
    // NODE_TEST_CONTEXT. The full suite must never load the real multi-GB GPU
    // model (parallel workers exhausted the GPU and crashed the host). A test
    // that deliberately exercises the real spawn/kill path with a stand-in
    // interpreter opts in explicitly via QQ_TEST_ALLOW_GPU=1.
    if (process.env.NODE_TEST_CONTEXT !== undefined && process.env.QQ_TEST_ALLOW_GPU !== '1') {
      throw new Error('sticker embedding worker spawn is blocked in test mode; set QQ_TEST_ALLOW_GPU=1 to opt in')
    }

    const env = {
      ...process.env,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
      HF_HUB_OFFLINE: '1',
      TRANSFORMERS_OFFLINE: '1',
    }
    if (this.cacheDir !== undefined && this.cacheDir.length > 0) {
      const tmp = path.join(this.cacheDir, 'tmp')
      const hfHome = path.join(this.cacheDir, 'hf-home')
      const torchHome = path.join(this.cacheDir, 'torch')
      await fs.mkdir(tmp, { recursive: true })
      await fs.mkdir(hfHome, { recursive: true })
      await fs.mkdir(torchHome, { recursive: true })
      env.TEMP = tmp
      env.TMP = tmp
      env.TMPDIR = tmp
      env.HF_HOME = hfHome
      env.TORCH_HOME = torchHome
    }

    const args = [this.workerScript, '--model', this.modelDir, '--device', this.device]
    if (this.cacheDir !== undefined && this.cacheDir.length > 0) args.push('--cache-dir', this.cacheDir)
    const child = spawn(this.pythonPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env,
    })
    this.child = child
    this.stderrTail = ''

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => {
      this.stderrTail = (this.stderrTail + String(chunk)).slice(-WORKER_STDERR_LIMIT)
    })
    child.stdin.on('error', error => {
      this.#rejectPending(new Error(`sticker embedding worker stdin failed: ${String(error?.message ?? error)}`))
    })
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    lines.on('line', line => this.#onLine(line))
    child.on('error', error => {
      if (this.child === child) this.child = undefined
      this.#rejectPending(new Error(`sticker embedding worker could not start: ${String(error?.message ?? error)}`))
    })
    child.on('exit', (code, signal) => {
      if (this.child === child) this.child = undefined
      const detail = this.stderrTail.trim().split(/\r?\n/).slice(-8).join('\n')
      this.#rejectPending(new Error(
        `sticker embedding worker exited (code=${String(code)}, signal=${String(signal)}${detail.length > 0 ? `): ${detail}` : ')'}`,
      ))
    })
    return child
  }

  /** @param {string} line */
  #onLine(line) {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      this.log?.('warn', `sticker embedding worker wrote a non-JSON line: ${line.slice(0, 200)}`)
      return
    }
    const entry = this.pending.get(message?.id)
    if (entry === undefined) return
    this.pending.delete(message.id)
    entry.cleanup()
    if (message.ok === true) entry.resolve(message)
    else entry.reject(new Error(String(message.error ?? 'sticker embedding worker failed')))
  }

  /** @param {Error} error */
  #rejectPending(error) {
    for (const entry of this.pending.values()) {
      entry.cleanup()
      entry.reject(error)
    }
    this.pending.clear()
  }

  /**
   * @param {Record<string, unknown>} payload
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
   */
  async request(payload, options = {}) {
    const child = await this.#ensureChild()
    const id = this.nextId++
    const timeoutMs = options.timeoutMs ?? 180_000
    return await new Promise((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new Error('sticker embedding request aborted'))
        return
      }
      const cleanup = () => {
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
      }
      const fail = error => {
        if (!this.pending.delete(id)) return
        cleanup()
        reject(error)
      }
      const onAbort = () => fail(new Error('sticker embedding request aborted'))
      const timer = setTimeout(() => fail(new Error(`sticker embedding request timed out after ${timeoutMs} ms`)), timeoutMs)
      timer.unref?.()
      this.pending.set(id, {
        resolve,
        reject,
        cleanup,
      })
      options.signal?.addEventListener('abort', onAbort, { once: true })
      try {
        child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`)
      } catch (error) {
        fail(new Error(`could not write to sticker embedding worker: ${String(error?.message ?? error)}`))
      }
    })
  }

  /**
   * @param {string[]} texts
   * @param {{ prompt?: string }} [options] optional instruction for this text
   *   batch. Omission keeps the sticker-query prompt, preserving the existing
   *   visual-search behavior.
   */
  async embedTexts(texts, options = {}) {
    const response = await this.request({
      op: 'embed_texts',
      texts,
      ...(typeof options.prompt === 'string' ? { prompt: options.prompt } : {}),
    }, { timeoutMs: 180_000 })
    if (!Array.isArray(response.vectors)) throw new Error('sticker embedding worker returned no text vectors')
    return response.vectors
  }

  /** @param {{ id: string, path: string }[]} items */
  async embedImages(items) {
    const response = await this.request({
      op: 'embed_images',
      items: items.map(item => ({ ...item, max_frames: STICKER_SEMANTIC_MAX_FRAMES })),
    }, { timeoutMs: 600_000 })
    if (!Array.isArray(response.items)) throw new Error('sticker embedding worker returned no image vectors')
    return response.items
  }

  /**
   * Start the local interpreter and load the model without requesting a
   * vector. The child then stays alive so the first real search is hot.
   */
  async warmup() {
    return await this.request({ op: 'warmup' }, { timeoutMs: 300_000 })
  }

  async stop() {
    this.stopping = true
    const child = this.child
    if (child === undefined) return
    this.child = undefined
    this.#rejectPending(new Error('sticker embedding worker stopped'))
    try { child.stdin.end() } catch { /* ignore */ }
    // Kill the whole worker process tree and wait for it to exit before
    // returning, so the GPU/RAM it held is released before a plugin reload
    // spawns a replacement. The venv launcher re-execs a second Python that
    // actually holds the model; a bare child.kill() neither kills that child nor
    // waits, so a hot reload could briefly run two model workers and exhaust the
    // GPU (the host crash seen on reload). taskkill /T kills the tree on Windows.
    const pid = child.pid
    const exited = new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) { resolve(); return }
      const timer = setTimeout(resolve, 10_000)
      child.once('exit', () => { clearTimeout(timer); resolve() })
    })
    if (process.platform === 'win32' && pid !== undefined) {
      try { child.kill() } catch { /* ignore */ }
      await new Promise(resolve => {
        const killer = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true, stdio: 'ignore' })
        killer.once('exit', resolve)
        killer.once('error', resolve)
      })
    } else {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
    }
    await exited
  }
}

/**
 * The vector index for one sticker directory. One instance serializes all
 * search/index refreshes so concurrent QQ turns cannot write the JSON cache
 * at the same time or embed the same newly saved sticker twice.
 */
export class StickerSemanticIndex {
  /**
   * @param {{
   *   directory: string,
   *   indexFile: string,
   *   embedder: { embedTexts(texts: string[]): Promise<number[][]>, embedImages(items: {id: string, path: string}[]): Promise<any[]>, stop?(): Promise<void> },
   *   modelDir?: string,
   *   modelId?: string,
   *   maxFrames?: number,
   *   log?: (level: string, message: string) => void,
   * }} options
   */
  constructor(options) {
    this.directory = path.resolve(options.directory)
    this.indexFile = path.resolve(options.indexFile)
    this.embedder = options.embedder
    this.modelDir = options.modelDir
    this.modelId = options.modelId ?? STICKER_SEMANTIC_MODEL
    this.maxFrames = options.maxFrames ?? STICKER_SEMANTIC_MAX_FRAMES
    this.log = options.log
    this.state = undefined
    this.stateLoaded = false
    this.chain = Promise.resolve()
  }

  #emptyState() {
    return {
      format: INDEX_FORMAT,
      version: INDEX_VERSION,
      modelId: this.modelId,
      ...(this.modelDir === undefined ? {} : { modelDir: path.resolve(this.modelDir) }),
      maxFrames: this.maxFrames,
      directory: this.directory,
      entries: [],
    }
  }

  async #loadState() {
    if (this.stateLoaded) return this.state
    let parsed
    try {
      parsed = JSON.parse(await fs.readFile(this.indexFile, 'utf8'))
    } catch (error) {
      if (error?.code !== 'ENOENT') this.log?.('warn', `could not read sticker vector index: ${String(error?.message ?? error)}`)
      parsed = undefined
    }
    const sameModel = parsed?.modelId === this.modelId
      && (this.modelDir === undefined || parsed?.modelDir === undefined || path.resolve(parsed.modelDir) === path.resolve(this.modelDir))
    const valid = parsed?.format === INDEX_FORMAT
      && parsed?.version === INDEX_VERSION
      && sameModel
      && Array.isArray(parsed?.entries)
      && parsed.entries.every(entry => entry
        && typeof entry.file === 'string'
        && typeof entry.sha256 === 'string'
        && Array.isArray(entry.vectors)
        && entry.vectors.length > 0
        && entry.vectors.every(vector => {
          try {
            normalizeStickerVector(vector)
            return true
          } catch {
            return false
          }
        }))
    if (!valid) {
      if (parsed !== undefined) {
        this.log?.('warn', 'sticker vector index is missing/incompatible; it will be rebuilt from the current cache')
      }
      this.state = this.#emptyState()
    } else {
      this.state = parsed
      this.state.maxFrames = this.maxFrames
      this.state.entries = this.state.entries.map(entry => ({
        ...entry,
        vectors: entry.vectors.map(vector => normalizeStickerVector(vector)),
      }))
    }
    this.stateLoaded = true
    return this.state
  }

  async #saveState() {
    await fs.mkdir(path.dirname(this.indexFile), { recursive: true })
    const temporary = `${this.indexFile}.${process.pid}.tmp`
    await fs.writeFile(temporary, JSON.stringify(this.state))
    try {
      await fs.rename(temporary, this.indexFile)
    } catch (error) {
      if (error?.code !== 'EEXIST' && error?.code !== 'EPERM') throw error
      await fs.rm(this.indexFile, { force: true })
      await fs.rename(temporary, this.indexFile)
    }
  }

  /** @param {any} entry */
  #reusable(entry) {
    const maxFrames = this.maxFrames ?? STICKER_SEMANTIC_MAX_FRAMES
    return entry.vectors.length <= Math.max(1, maxFrames)
  }

  /**
   * Align the JSON index with the current sticker directory. Existing vector
   * rows are reused by filename and content hash; new/changed images are
   * encoded, and removed images disappear from the index.
   *
   * @returns {Promise<any>}
   */
  async ensureIndex() {
    const state = await this.#loadState()
    const listing = await listStickers(this.directory, { limit: 100_000 })
    const oldEntries = new Map(state.entries.map(entry => [entry.file, entry]))
    const nextEntries = []
    const toEmbed = []
    let changed = state.directory !== this.directory
      || state.maxFrames !== this.maxFrames
      || !Array.isArray(state.entries)
      || state.entries.length !== listing.stickers.length

    for (const info of listing.stickers) {
      const absolute = path.join(this.directory, info.file)
      let bytes
      let hash
      try {
        bytes = await fs.readFile(absolute)
        hash = digest(bytes)
      } catch (error) {
        this.log?.('warn', `could not read sticker for vector index: ${info.file}: ${String(error?.message ?? error)}`)
        continue
      }
      const old = oldEntries.get(info.file)
      if (old !== undefined && old.sha256 === hash && this.#reusable(old)) {
        if (old.name !== info.name || old.bytes !== info.bytes || old.mtimeMs !== info.modifiedAt) changed = true
        nextEntries.push({
          ...old,
          name: info.name,
          bytes: info.bytes,
          mtimeMs: info.modifiedAt,
          vectors: old.vectors.map(vector => normalizeStickerVector(vector)),
        })
        continue
      }
      toEmbed.push({ file: info.file, name: info.name, sha256: hash, bytes: info.bytes, mtimeMs: info.modifiedAt, path: absolute })
    }
    if (nextEntries.length !== listing.stickers.length) changed = true
    else if (toEmbed.length > 0) changed = true

    let embedError
    for (const item of toEmbed) {
      try {
        const [encoded] = await this.embedder.embedImages([{ id: item.file, path: item.path }])
        const frames = Array.isArray(encoded?.vectors) ? encoded.vectors : []
        if (frames.length === 0) throw new Error('embedding worker returned no vectors')
        nextEntries.push({
          file: item.file,
          name: item.name,
          sha256: item.sha256,
          bytes: item.bytes,
          mtimeMs: item.mtimeMs,
          vectors: frames.map(frame => compactVector(normalizeStickerVector(frame))),
        })
        changed = true
      } catch (error) {
        embedError = error
        this.log?.('warn', `could not embed sticker ${item.file}: ${String(error?.message ?? error)}`)
      }
    }

    nextEntries.sort((left, right) => left.file.localeCompare(right.file, 'en'))
    state.directory = this.directory
    state.maxFrames = this.maxFrames
    state.entries = nextEntries
    if (changed) await this.#saveState()
    if (nextEntries.length === 0 && embedError !== undefined) throw embedError
    return state
  }

  /**
   * @param {{ query: string, limit?: number, minScore?: number, signal?: AbortSignal }} input
   */
  search(input) {
    const run = () => this.#search(input)
    const next = this.chain.then(run, run)
    this.chain = next.then(() => undefined, () => undefined)
    return next
  }

  /**
   * Load the cached vector index and ensure the Python worker/model is
   * resident. Unlike search, this is a startup-only operation and uses the
   * same serial chain, so a query arriving during prewarm waits for the hot
   * worker instead of loading a second one. The worker remains alive after
   * the call; stop() is the only teardown.
   *
   * @returns {Promise<{model: string, indexed: number, vectors: number, device?: string, dimension?: number}>}
   */
  warmUp() {
    const run = () => this.#warmUp()
    const next = this.chain.then(run, run)
    this.chain = next.then(() => undefined, () => undefined)
    return next
  }

  async #warmUp() {
    const state = await this.ensureIndex()
    const worker = typeof this.embedder.warmup === 'function' ? await this.embedder.warmup() : undefined
    return {
      model: this.modelId,
      indexed: state.entries.length,
      vectors: state.entries.reduce((sum, entry) => sum + entry.vectors.length, 0),
      ...(worker?.device === undefined ? {} : { device: String(worker.device) }),
      ...(worker?.dimension === undefined || worker?.dimension === null ? {} : { dimension: Number(worker.dimension) }),
    }
  }

  /** @param {{ query: string, limit?: number, minScore?: number, signal?: AbortSignal }} input */
  async #search(input) {
    const query = String(input.query ?? '').trim()
    if (query.length === 0) throw new Error('query must not be empty')
    const limit = Math.max(1, Math.min(50, Math.trunc(Number(input.limit ?? 8)) || 8))
    const minScore = Math.max(-1, Math.min(1, Number(input.minScore ?? 0) || 0))
    const state = await this.ensureIndex()
    if (state.entries.length === 0) {
      return {
        query,
        model: this.modelId,
        indexed: 0,
        matched: 0,
        hits: [],
      }
    }
    const encoded = await this.embedder.embedTexts([query])
    const queryVector = normalizeStickerVector(encoded?.[0])
    const hits = []
    for (const entry of state.entries) {
      let best = -Infinity
      for (const vector of entry.vectors) {
        const score = stickerCosineSimilarity(queryVector, vector)
        if (score > best) best = score
      }
      const nameBonus = stickerNameMatchBonus(query, entry.name)
      const rankedScore = Math.min(1, best + nameBonus)
      if (Number.isFinite(best) && rankedScore >= minScore) {
        hits.push({
          name: entry.name,
          file: entry.file,
          path: path.join(this.directory, entry.file),
          score: Number(rankedScore.toFixed(4)),
          similarity: Number(best.toFixed(4)),
          ...(nameBonus > 0 ? { nameMatch: nameBonus === NAME_MATCH_EXACT_BONUS ? 'exact' : 'partial' } : {}),
          frames: entry.vectors.length,
        })
      }
    }
    hits.sort((left, right) => right.score - left.score || left.name.localeCompare(right.name, 'zh-Hans-CN'))
    return {
      query,
      model: this.modelId,
      indexed: state.entries.length,
      matched: hits.length,
      hits: hits.slice(0, limit),
    }
  }

  async stop() {
    await this.embedder.stop?.()
  }
}
