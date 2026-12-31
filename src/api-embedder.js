/**
 * Remote API embedding adapter.
 *
 * Speaks two wire formats and satisfies BOTH duck-typed embedder contracts the
 * plugin already knows:
 *   - text index embedder: { meta: {id,dir,dtype,device,cacheDir}, embed(texts,{query}) }
 *   - multimodal embedder: { embedTexts(texts,{prompt}), embedImages(items), warmup(), stop() }
 *
 * Pure logic, no host dependencies. Network/file access goes through injectable
 * `fetchImpl`/`readFileImpl`, so tests never touch the network and the test
 * runner refuses a real fetch unless a fake implementation is injected.
 *
 * The API key only ever lives in the request Authorization header; error
 * messages and logs are scrubbed of it before they leave this module.
 */

const DEFAULT_FORMAT = 'openai'
const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_BATCH_SIZE = 16
const MAX_BODY_CHARS = 400
const MAX_MESSAGE_CHARS = 700

/** @param {unknown} value */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

/** @param {unknown} value */
function isPositiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0
}

/** @param {unknown} error */
function isAbortError(error) {
  return error instanceof Error && error.name === 'AbortError'
}

/** @param {AbortSignal|undefined|null} signal */
function abortedSignal(signal) {
  return signal !== undefined && signal !== null && signal.aborted === true
}

/** @param {unknown} text @param {number} max */
function clipText(text, max) {
  const value = String(text ?? '')
  return value.length > max ? `${value.slice(0, max)}…` : value
}

/** @param {string} format */
function normalizeFormat(format) {
  if (format === undefined || format === null || format === '') return DEFAULT_FORMAT
  if (format !== 'openai' && format !== 'dashscope') {
    throw new TypeError(`api embedder: unsupported format ${JSON.stringify(format)} (expected "openai" or "dashscope")`)
  }
  return format
}

/**
 * Canonical base URL: no trailing slashes, query/hash dropped. This is what
 * meta.dir and the cache key expose, so an otherwise identical provider config
 * maps to one index.
 * @param {string} baseUrl
 */
function normalizeBaseUrl(baseUrl) {
  if (!isNonEmptyString(baseUrl)) throw new TypeError('api embedder: baseUrl is required')
  let url
  try {
    url = new URL(baseUrl.trim())
  } catch {
    throw new TypeError(`api embedder: baseUrl must be an absolute URL, got ${JSON.stringify(clipText(baseUrl, 120))}`)
  }
  let pathname = url.pathname.replace(/\/+$/, '')
  if (pathname.length === 0) pathname = '/'
  return `${url.protocol}//${url.host}${pathname}`
}

/**
 * @param {string} format normalized format
 * @param {string} normalizedBaseUrl output of normalizeBaseUrl
 */
function resolveEndpoint(format, normalizedBaseUrl) {
  if (format === 'dashscope') return normalizedBaseUrl
  if (/\/embeddings$/i.test(normalizedBaseUrl)) return normalizedBaseUrl
  const trimmed = normalizedBaseUrl.replace(/\/+$/, '')
  return `${trimmed}/embeddings`
}

/** @param {{format?: string, baseUrl: string, model?: string, dimensions?: number} | undefined | null} cfg */
function normalizeConfig(cfg) {
  const format = normalizeFormat(cfg?.format)
  const model = isNonEmptyString(cfg?.model) ? cfg.model.trim() : ''
  const rawDimensions = cfg?.dimensions
  const dimensions = Number.isFinite(rawDimensions) && rawDimensions > 0 ? Math.trunc(Number(rawDimensions)) : 0
  const baseUrl = normalizeBaseUrl(cfg?.baseUrl ?? '')
  return { format, model, dimensions, baseUrl }
}

/**
 * Cache key for a remote embedding provider. Includes provider format, the
 * canonical base URL, model and dimensions so switching any of them rebuilds.
 * @param {{format?: string, baseUrl: string, model?: string, dimensions?: number}} cfg
 */
export function apiEmbedderConfigKey(cfg) {
  const { format, model, dimensions, baseUrl } = normalizeConfig(cfg)
  const dimensionKey = dimensions > 0 ? `d${dimensions}` : 'dauto'
  return `api:${format}:${model}@${dimensionKey}|${baseUrl}`
}

/** @param {unknown} texts @param {string} label */
function assertTextBatch(texts, label) {
  if (!Array.isArray(texts)) throw new TypeError(`api embedder: ${label} must be an array of strings`)
  for (let index = 0; index < texts.length; index += 1) {
    if (typeof texts[index] !== 'string') {
      throw new TypeError(`api embedder: ${label}[${index}] must be a string`)
    }
  }
}

/** @param {unknown} items */
function assertImageBatch(items) {
  if (!Array.isArray(items)) throw new TypeError('api embedder: image items must be an array of {id,path}')
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (item === null || typeof item !== 'object' || !isNonEmptyString(item.path)) {
      throw new TypeError(`api embedder: image items[${index}] must have a non-empty string path`)
    }
  }
}

/** @param {string} filePath */
function mimeForPath(filePath) {
  const lower = String(filePath).toLowerCase()
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.gif')) return 'image/gif'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  return undefined
}

/**
 * @param {'openai'|'dashscope'} format
 * @param {{input: Array<string|{text:string}|{image:string}>, model:string, dimensions:number}} args
 */
function buildRequestBody(format, { input, model, dimensions }) {
  if (format === 'dashscope') {
    return {
      model,
      input: { contents: input },
      parameters: {
        ...(dimensions > 0 ? { dimension: dimensions } : {}),
        output_type: 'dense',
      },
    }
  }
  return {
    model,
    input,
    encoding_format: 'float',
    ...(dimensions > 0 ? { dimensions } : {}),
  }
}

/**
 * Pull the embedding array out of either response envelope and restore input
 * order via each entry's `index`.
 * @param {'openai'|'dashscope'} format
 * @param {any} data
 * @param {number} expected
 */
function parseEmbeddings(format, data, expected) {
  const bad = detail => new ApiEmbeddingError('API_EMBEDDING_BAD_RESPONSE', `API embedding returned a malformed response: ${detail}`)
  const raw = format === 'dashscope'
    ? data?.output?.embeddings
    : data?.data
  if (!Array.isArray(raw)) throw bad(`missing ${format === 'dashscope' ? 'output.embeddings' : 'data'} array`)
  if (raw.length !== expected) throw bad(`expected ${expected} embedding(s), received ${raw.length}`)
  const ordered = new Array(expected)
  const seen = new Set()
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') throw bad('embedding entry is not an object')
    const index = entry.index
    if (!Number.isSafeInteger(index) || index < 0 || index >= expected) throw bad(`entry index ${JSON.stringify(index)} out of range`)
    if (seen.has(index)) throw bad(`duplicate entry index ${index}`)
    seen.add(index)
    const embedding = entry.embedding
    if (!Array.isArray(embedding) || embedding.length === 0) throw bad(`entry ${index} has an empty or missing embedding`)
    for (const value of embedding) {
      if (typeof value !== 'number' || !Number.isFinite(value)) throw bad(`entry ${index} has a non-numeric vector value`)
    }
    ordered[index] = embedding
  }
  if (ordered.some(vector => vector === undefined)) throw bad('embedding entries are missing indices')
  return ordered
}

/** @param {'openai'|'dashscope'} format @param {number} status @param {string} body */
function classifyHttpStatus(format, status, body) {
  const label = format === 'dashscope' ? 'DashScope embedding' : 'OpenAI-compatible embedding'
  const detail = body.length > 0 ? `: ${body}` : ''
  if (status === 401 || status === 403) {
    return new ApiEmbeddingError('API_EMBEDDING_UNAUTHORIZED', `${label} unauthorized (HTTP ${status})${detail}`)
  }
  if (status === 429) {
    return new ApiEmbeddingError('API_EMBEDDING_RATE_LIMITED', `${label} rate limited (HTTP ${status})${detail}`)
  }
  return new ApiEmbeddingError('API_EMBEDDING_FAILED', `${label} failed (HTTP ${status})${detail}`)
}

export class ApiEmbeddingError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message)
    this.name = 'ApiEmbeddingError'
    this.code = code
  }
}

export class ApiEmbedder {
  /**
   * @param {{
   *   format?: 'openai'|'dashscope',
   *   baseUrl: string,
   *   model: string,
   *   apiKey?: string,
   *   dimensions?: number,
   *   timeoutMs?: number,
   *   batchSize?: number,
   *   fetchImpl?: Function,
   *   readFileImpl?: Function,
   *   queryInstruction?: string,
   *   documentInstruction?: string,
   * }} options
   */
  constructor(options = {}) {
    const format = normalizeFormat(options.format)
    if (!isNonEmptyString(options.model)) throw new TypeError('api embedder: model is required')
    const model = options.model.trim()
    const baseUrl = normalizeBaseUrl(options.baseUrl ?? '')
    const dimensions = Number.isFinite(options.dimensions) && options.dimensions > 0 ? Math.trunc(Number(options.dimensions)) : 0
    this.format = format
    this.baseUrl = baseUrl
    this.endpoint = resolveEndpoint(format, baseUrl)
    this.model = model
    this.dimensions = dimensions
    this.apiKey = typeof options.apiKey === 'string' ? options.apiKey : ''
    this.timeoutMs = isPositiveInteger(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS
    this.batchSize = isPositiveInteger(options.batchSize) ? options.batchSize : DEFAULT_BATCH_SIZE
    this.queryInstruction = isNonEmptyString(options.queryInstruction) ? options.queryInstruction : undefined
    this.documentInstruction = isNonEmptyString(options.documentInstruction) ? options.documentInstruction : undefined
    // Only treat an explicitly provided function as an injected implementation;
    // otherwise fall back to the runtime globals at call time.
    this._injectedFetch = typeof options.fetchImpl === 'function' ? options.fetchImpl : undefined
    this._injectedReadFile = typeof options.readFileImpl === 'function' ? options.readFileImpl : undefined
  }

  /** Duck-typed metadata consumed by memory/history/slang indexes. */
  get meta() {
    return {
      id: `api:${this.format}:${this.model}@d${this.dimensions > 0 ? this.dimensions : 'auto'}`,
      dir: this.baseUrl,
      dtype: 'api',
      device: 'api',
      cacheDir: undefined,
    }
  }

  /** Resolve the fetch implementation, refusing real network in tests unless injected. */
  _resolveFetch() {
    if (typeof this._injectedFetch === 'function') return this._injectedFetch
    if (typeof process !== 'undefined' && process.env?.NODE_TEST_CONTEXT !== undefined) {
      throw new ApiEmbeddingError(
        'API_EMBEDDING_FAILED',
        'API embedding network access is blocked in test mode; inject fetchImpl to stub the provider',
      )
    }
    const fetchImpl = globalThis.fetch
    if (typeof fetchImpl !== 'function') {
      throw new ApiEmbeddingError('API_EMBEDDING_FAILED', 'API embedding unavailable: this runtime has no fetch implementation')
    }
    return fetchImpl
  }

  async _resolveReadFile() {
    if (typeof this._injectedReadFile === 'function') return this._injectedReadFile
    if (typeof process !== 'undefined' && process.env?.NODE_TEST_CONTEXT !== undefined) {
      throw new ApiEmbeddingError(
        'API_EMBEDDING_FAILED',
        'API embedding file reads are blocked in test mode; inject readFileImpl to stub image bytes',
      )
    }
    const fs = await import('node:fs/promises')
    return fs.readFile
  }

  /** @param {unknown} message */
  _scrub(message) {
    const key = this.apiKey
    let text = String(message ?? '')
    if (typeof key === 'string' && key.length > 0) {
      text = text.split(key).join('[REDACTED]')
      const bearer = `Bearer ${key}`
      if (bearer !== key) text = text.split(bearer).join('Bearer [REDACTED]')
    }
    return clipText(text, MAX_MESSAGE_CHARS)
  }

  /**
   * Send one batch of prepared input elements and return vectors in order.
   * @param {Array<string|{text:string}|{image:string}>} input
   */
  async _requestBatch(input) {
    if (input.length === 0) return []
    const body = buildRequestBody(this.format, {
      input,
      model: this.model,
      dimensions: this.dimensions,
    })
    const fetchImpl = this._resolveFetch()
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs)
    let response
    try {
      response = await fetchImpl(this.endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: timeoutSignal,
      })
    } catch (error) {
      if (abortedSignal(timeoutSignal)) {
        throw new ApiEmbeddingError('API_EMBEDDING_TIMEOUT', `API embedding timed out after ${this.timeoutMs}ms; the request may or may not have completed`)
      }
      if (isAbortError(error)) {
        throw new ApiEmbeddingError('API_EMBEDDING_FAILED', 'API embedding request was aborted')
      }
      throw new ApiEmbeddingError('API_EMBEDDING_FAILED', this._scrub(`API embedding request failed: ${error?.message ?? error}`))
    }
    let rawText
    try {
      rawText = typeof response?.text === 'function' ? await response.text() : ''
    } catch (error) {
      if (abortedSignal(timeoutSignal)) {
        throw new ApiEmbeddingError('API_EMBEDDING_TIMEOUT', `API embedding timed out after ${this.timeoutMs}ms while reading the response`)
      }
      throw new ApiEmbeddingError('API_EMBEDDING_FAILED', this._scrub(`API embedding response read failed: ${error?.message ?? error}`))
    }
    const ok = response?.ok === true || (typeof response?.status === 'number' && response.status >= 200 && response.status < 300)
    const status = typeof response?.status === 'number' ? response.status : 0
    const clippedBody = this._scrub(rawText).slice(0, MAX_BODY_CHARS)
    if (!ok) {
      throw classifyHttpStatus(this.format, status, clippedBody)
    }
    let data
    try {
      data = rawText.length > 0 ? JSON.parse(rawText) : undefined
    } catch {
      throw new ApiEmbeddingError('API_EMBEDDING_BAD_RESPONSE', `API embedding returned unparseable JSON: ${clippedBody}`)
    }
    try {
      return parseEmbeddings(this.format, data, input.length)
    } catch (error) {
      if (error instanceof ApiEmbeddingError) throw new ApiEmbeddingError(error.code, this._scrub(error.message))
      throw error
    }
  }

  /**
   * Split an input list into contiguous batches and request them in order.
   * @param {Array<any>} entries
   */
  async _embedBatched(entries) {
    if (entries.length === 0) return []
    const results = []
    for (let start = 0; start < entries.length; start += this.batchSize) {
      const slice = entries.slice(start, start + this.batchSize)
      const vectors = await this._requestBatch(slice)
      results.push(...vectors)
    }
    return results
  }

  /**
   * Text embedding for the text-index embedder contract.
   * @param {string[]} texts
   * @param {{query?: boolean}} [options]
   * @returns {Promise<number[][]>}
   */
  async embed(texts, options = {}) {
    assertTextBatch(texts, 'texts')
    const isQuery = options?.query === true
    const instruction = isQuery ? this.queryInstruction : this.documentInstruction
    const prepared = texts.map(text => (typeof instruction === 'string' && instruction.length > 0 ? `${instruction}${text}` : text))
    return await this._embedBatched(prepared)
  }

  /**
   * Multimodal text tower. An explicit `prompt` prefixes every text; omission
   * sends the text bare (matching worker semantics).
   * @param {string[]} texts
   * @param {{prompt?: string}} [options]
   * @returns {Promise<number[][]>}
   */
  async embedTexts(texts, options = {}) {
    assertTextBatch(texts, 'texts')
    const prompt = typeof options?.prompt === 'string' ? options.prompt : undefined
    const prepared = texts.map(text => (prompt !== undefined && prompt.length > 0 ? `${prompt}${text}` : text))
    return await this._embedBatched(prepared.map(text => ({ text })))
  }

  /**
   * Image tower. Reads each image via readFileImpl (or fs) and sends a base64
   * data URI; returns vectors in input order.
   * @param {{id?: string, path: string}[]} items
   * @returns {Promise<number[][]>}
   */
  async embedImages(items) {
    assertImageBatch(items)
    if (items.length === 0) return []
    const readFile = await this._resolveReadFile()
    const entries = []
    for (const item of items) {
      const mime = mimeForPath(item.path)
      if (mime === undefined) {
        throw new ApiEmbeddingError('API_EMBEDDING_FAILED', `API embedding: unsupported image type for ${JSON.stringify(clipText(item.path, 160))}`)
      }
      let bytes
      try {
        bytes = await readFile(item.path)
      } catch (error) {
        throw new ApiEmbeddingError('API_EMBEDDING_FAILED', this._scrub(`API embedding could not read image: ${error?.message ?? error}`))
      }
      const buffer = Buffer.isBuffer(bytes) ? bytes : (bytes instanceof Uint8Array ? Buffer.from(bytes) : Buffer.from(String(bytes ?? '')))
      entries.push({ image: `data:${mime};base64,${buffer.toString('base64')}` })
    }
    return await this._embedBatched(entries)
  }

  /** API providers have nothing to pre-warm. */
  async warmup() {}

  /** API providers hold no resources. */
  async stop() {}
}

export default ApiEmbedder
