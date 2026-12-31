/**
 * Local semantic recall over the human-readable MEMORY.md source.
 *
 * MEMORY.md remains the only source of truth; this module derives chunk text
 * and local embedding vectors into a small JSON index. The model runtime is
 * CPU-only ONNX (no cloud embedding, no API credentials, no model-route
 * changes). Model files and the Transformers.js cache live on a caller-
 * configured local path (E:\models\qq-memory-embedding here), never in the
 * C: user profile.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'

export const MEMORY_EMBEDDING_MODEL_ID = 'Xenova/bge-small-zh-v1.5'
export const MEMORY_EMBEDDING_DTYPE = 'q8'
export const MEMORY_EMBEDDING_DEVICE = 'cpu'
export const MEMORY_EMBEDDING_DIMENSION = 512
export const MEMORY_CHUNKER_VERSION = 1
export const MEMORY_SEARCH_INDEX_VERSION = 1
export const MEMORY_CHUNK_MAX_CHARS = 360
export const MEMORY_CHUNK_OVERLAP_CHARS = 60
export const MEMORY_SEARCH_DEFAULT_TOP_K = 5
export const MEMORY_SEARCH_MAX_TOP_K = 20
export const MEMORY_SEARCH_DEFAULT_MIN_SIMILARITY = 0.45
export const MEMORY_SEARCH_QUERY_INSTRUCTION = '为这个句子生成表示以用于检索相关文章：'
export const SLANG_SEARCH_INDEX_VERSION = 1
export const SLANG_PARSER_VERSION = 1
export const SLANG_CHUNKER_VERSION = 1
export const SLANG_SOURCE_KIND = 'slang'
export const SLANG_SEARCH_DEFAULT_MIN_SIMILARITY = 0.45
export const SLANG_HYBRID_SEMANTIC_WEIGHT = 0.65
export const SLANG_HYBRID_LEXICAL_WEIGHT = 0.35
const EMBED_BATCH_SIZE = 16
const MAX_QUERY_CHARS = 2_000

export class MemorySearchError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'MemorySearchError'
    this.code = code
  }
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function dateHint(text) {
  const match = /(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})日?/.exec(text)
  if (match === null) return undefined
  return `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`
}

function timeHint(text) {
  const match = /\b([01]?\d|2[0-3]):([0-5]\d)\b/.exec(text)
  if (match === null) return undefined
  return `${match[1].padStart(2, '0')}:${match[2]}`
}

/**
 * Heuristic status label from a section heading. The raw heading is always
 * returned too; this is only a small navigation hint for the model.
 * @param {string} text
 */
export function memoryStatusHint(text) {
  const heading = String(text ?? '')
  if (/待(?:跟进|办|确认|补)/.test(heading)) return 'pending'
  if (/已(?:办|定|提交|上线|完成|归档)/.test(heading)) return 'done'
  if (/教训|翻车/.test(heading)) return 'lesson'
  if (/反转|更正/.test(heading)) return 'reversed'
  if (/过期|作废/.test(heading)) return 'may_be_stale'
  return undefined
}

/**
 * Split MEMORY.md into independently retrievable chunks while preserving
 * section paths and original line ranges. Every non-heading line is indexed
 * (except blank separators); headings/date/status become metadata, not source
 * mutations. Small list items/paragraphs in one section are packed up to
 * maxChars; a long unit is split with overlap so a single huge entry cannot
 * exceed the model context.
 *
 * @param {string} source
 * @param {{ maxChars?: number, overlapChars?: number }} [options]
 */
export function chunkMemory(source, options = {}) {
  const maxChars = Number.isSafeInteger(options.maxChars) && options.maxChars >= 120 ? options.maxChars : MEMORY_CHUNK_MAX_CHARS
  const overlap = Number.isSafeInteger(options.overlapChars) && options.overlapChars >= 0 && options.overlapChars < maxChars
    ? options.overlapChars
    : MEMORY_CHUNK_OVERLAP_CHARS
  const lines = String(source ?? '').replace(/^\uFEFF/, '').split(/\r?\n/)
  const headingStack = []
  const chunks = []
  let block = []
  let pack = []
  let packChars = 0
  let inFence = false

  const headingPath = () => headingStack.filter(Boolean).join(' › ')
  const lastHeading = () => headingStack.filter(Boolean).at(-1) ?? 'MEMORY.md'

  const pushChunk = (text, lineStart, lineEnd) => {
    if (text.length === 0) return
    const metadata = headingPath()
    chunks.push({
      id: `memory-${chunks.length + 1}`,
      text,
      heading: lastHeading(),
      headingPath: metadata,
      lineStart,
      lineEnd,
      ...(dateHint(metadata) === undefined ? {} : { dateHint: dateHint(metadata) }),
      ...(timeHint(metadata) === undefined ? {} : { timeHint: timeHint(metadata) }),
      ...(memoryStatusHint(metadata) === undefined ? {} : { statusHint: memoryStatusHint(metadata) }),
    })
  }

  const flushPack = () => {
    if (pack.length === 0) return
    pushChunk(pack.map(unit => unit.text).join('\n').trim(), pack[0].lineStart, pack.at(-1).lineEnd)
    pack = []
    packChars = 0
  }

  const addUnit = unit => {
    const text = unit.text.trim()
    if (text.length === 0) return
    const chars = Array.from(text)
    if (chars.length > maxChars) {
      flushPack()
      const step = maxChars - overlap
      for (let start = 0; start < chars.length; start += step) {
        const piece = chars.slice(start, start + maxChars).join('').trim()
        if (piece.length > 0) pushChunk(piece, unit.lineStart, unit.lineEnd)
        if (start + maxChars >= chars.length) break
      }
      return
    }
    if (pack.length > 0 && packChars + 1 + chars.length > maxChars) flushPack()
    pack.push({ text, lineStart: unit.lineStart, lineEnd: unit.lineEnd })
    packChars += (pack.length > 1 ? 1 : 0) + chars.length
  }

  const flushBlock = () => {
    if (block.length === 0) return
    const linesInBlock = block
    block = []
    const listPattern = /^\s{0,3}(?:[-*+]|\d+[.)])\s+/
    if (!linesInBlock.some(line => listPattern.test(line.text))) {
      addUnit({
        text: linesInBlock.map(line => line.text.trimEnd()).join('\n').trim(),
        lineStart: linesInBlock[0].line,
        lineEnd: linesInBlock.at(-1).line,
      })
      return
    }
    let current
    let prefix
    const flushCurrent = () => {
      if (current === undefined) return
      addUnit({ text: current.texts.join('\n').trim(), lineStart: current.lineStart, lineEnd: current.lineEnd })
      current = undefined
    }
    for (const line of linesInBlock) {
      if (listPattern.test(line.text)) {
        if (prefix !== undefined) {
          addUnit({ text: prefix.map(item => item.text.trimEnd()).join('\n').trim(), lineStart: prefix[0].line, lineEnd: prefix.at(-1).line })
          prefix = undefined
        }
        flushCurrent()
        current = { lineStart: line.line, lineEnd: line.line, texts: [line.text.trimEnd()] }
      } else if (current !== undefined) {
        current.texts.push(line.text.trimEnd())
        current.lineEnd = line.line
      } else {
        if (prefix === undefined) prefix = []
        prefix.push(line)
      }
    }
    if (prefix !== undefined) {
      addUnit({ text: prefix.map(item => item.text.trimEnd()).join('\n').trim(), lineStart: prefix[0].line, lineEnd: prefix.at(-1).line })
    }
    flushCurrent()
  }

  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index]
    const trimmed = raw.trim()
    if (/^(?:```|~~~)/.test(trimmed)) inFence = !inFence
    if (!inFence) {
      const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(trimmed)
      if (heading !== null) {
        flushBlock()
        flushPack()
        const level = heading[1].length
        headingStack.length = Math.min(headingStack.length, level - 1)
        headingStack[level - 1] = heading[2].trim()
        continue
      }
      if (trimmed.length === 0) {
        flushBlock()
        continue
      }
    }
    block.push({ line: index + 1, text: raw })
  }
  flushBlock()
  flushPack()
  return chunks
}

function splitSlangTableRow(line) {
  let text = String(line ?? '').trim()
  if (text.startsWith('|')) text = text.slice(1)
  if (text.endsWith('|') && !text.endsWith('\\|')) text = text.slice(0, -1)
  const cells = []
  let current = ''
  let inCode = false
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (char === '\\' && text[index + 1] === '|') {
      current += '|'
      index++
      continue
    }
    if (char === '`') {
      inCode = !inCode
      current += char
      continue
    }
    if (char === '|' && !inCode) {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += char
  }
  cells.push(current.trim())
  return cells
}

function isSlangTableSeparator(line) {
  const cells = splitSlangTableRow(line)
  return cells.length > 0 && cells.every(cell => /^:?-{3,}:?$/.test(cell))
}

function slangColumnKey(value) {
  return String(value ?? '').replace(/\s+/g, '').trim()
}

function normalizedSlangMatchText(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase()
}

/**
 * True when a substantive term or alias is present as a whole term in the
 * query. Single-character terms deliberately never qualify: they are too
 * ambiguous for an exact-match boost and must pass the semantic/hybrid gates.
 */
export function slangExactTermMatch(query, term, aliases = []) {
  const haystack = normalizedSlangMatchText(query)
  const compactHaystack = haystack.replace(/\s+/g, '')
  for (const candidate of new Set([term, ...(Array.isArray(aliases) ? aliases : [])])) {
    const normalized = normalizedSlangMatchText(candidate)
    const compact = normalized.replace(/\s+/g, '')
    if (Array.from(compact).length < 2) continue
    if (/^[a-z0-9_]+$/.test(normalized)) {
      const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      if (new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`, 'u').test(haystack)) return true
    } else if (compactHaystack.includes(compact)) {
      return true
    }
  }
  return false
}

/**
 * Parse Markdown tables whose header contains both 词条 and 含义.
 *
 * Every data row becomes exactly one chunk; table rows are never packed or
 * truncated. Multiple tables, new sections and new rows are discovered from
 * the document structure of each call (nothing is row-count or section-name
 * specific). Prose outside recognized tables is ignored.
 */
export function chunkSlangTable(source, options = {}) {
  const documentName = typeof options.documentName === 'string' && options.documentName.trim().length > 0
    ? options.documentName.trim()
    : '群梗摘录'
  const lines = String(source ?? '').replace(/^\uFEFF/, '').split(/\r?\n/)
  const headingStack = []
  const chunks = []
  let documentTitle = documentName
  let foundDocumentTitle = false
  let inFence = false

  for (let index = 0; index < lines.length; index++) {
    const trimmed = lines[index].trim()
    if (/^(?:```|~~~)/.test(trimmed)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(trimmed)
    if (heading !== null) {
      const level = heading[1].length
      const title = heading[2].trim()
      if (level === 1 && !foundDocumentTitle) {
        foundDocumentTitle = true
        documentTitle = title
      }
      headingStack.length = Math.min(headingStack.length, level - 1)
      headingStack[level - 1] = title
      continue
    }
    if (trimmed.length === 0 || !trimmed.includes('|')) continue
    if (index + 1 >= lines.length || !isSlangTableSeparator(lines[index + 1])) continue
    const header = splitSlangTableRow(lines[index])
    const headerKeys = header.map(slangColumnKey)
    const termIndex = headerKeys.indexOf('词条')
    const meaningIndex = headerKeys.indexOf('含义')
    if (termIndex < 0 || meaningIndex < 0) continue

    let row = index + 2
    for (; row < lines.length; row++) {
      const rawLine = lines[row]
      const rowTrimmed = rawLine.trim()
      if (rowTrimmed.length === 0 || !rowTrimmed.includes('|')) break
      const cells = splitSlangTableRow(rawLine)
      if (cells.every(cell => cell.length === 0)) continue
      const term = cells[termIndex] ?? ''
      const meaning = cells[meaningIndex] ?? ''
      if (term.trim().length === 0 && meaning.trim().length === 0) continue

      const fields = header
        .map((label, column) => [label, cells[column] ?? ''])
        .filter(([, value]) => value.length > 0)
      for (let column = header.length; column < cells.length; column++) {
        if (cells[column].length > 0) fields.push([`列${column + 1}`, cells[column]])
      }
      const section = headingStack
        .filter(Boolean)
        .filter(title => title !== documentTitle)
        .join(' › ')
      const headingPath = [documentTitle, section, term.trim()].filter(Boolean).join(' › ')
      const aliases = [...new Set(term.split(/\s*[\/／]\s*/).map(value => value.trim()).filter(Boolean))]
      chunks.push({
        id: `slang-${chunks.length + 1}`,
        source: SLANG_SOURCE_KIND,
        text: fields.map(([label, value]) => `${label}：${value}`).join('\n'),
        raw: rawLine,
        term: term.trim(),
        termAliases: aliases,
        heading: term.trim(),
        headingPath,
        ...(section.length > 0 ? { section } : {}),
        lineStart: row + 1,
        lineEnd: row + 1,
      })
    }
    index = row - 1
  }
  return chunks
}

function embeddingInput(chunk) {
  return chunk.headingPath.length > 0 ? `${chunk.headingPath}\n${chunk.text}` : chunk.text
}

/**
 * Lazily-loaded local Transformers.js feature-extraction pipeline. No network
 * is permitted: local manifest files must exist and allowRemoteModels is false.
 */
class LocalMemoryEmbedder {
  constructor(modelDir) {
    this.modelDir = path.resolve(modelDir)
    this.modelDirForLibrary = this.modelDir.split(path.sep).join('/')
    this.cacheDir = path.resolve(path.dirname(this.modelDir), 'cache', 'huggingface', 'transformers')
    this.meta = {
      id: MEMORY_EMBEDDING_MODEL_ID,
      dir: this.modelDir,
      dtype: MEMORY_EMBEDDING_DTYPE,
      device: MEMORY_EMBEDDING_DEVICE,
      cacheDir: this.cacheDir,
    }
    this.pipelinePromise = undefined
  }

  async #load() {
    if (this.pipelinePromise !== undefined) return await this.pipelinePromise
    const task = (async () => {
      for (const relative of ['config.json', 'tokenizer.json', 'onnx/model_quantized.onnx']) {
        const file = path.join(this.modelDir, ...relative.split('/'))
        try {
          await fs.access(file)
        } catch {
          throw new MemorySearchError(
            'MEMORY_EMBEDDING_MODEL_MISSING',
            `local memory embedding model file is missing: ${file}. Expected the local ${MEMORY_EMBEDDING_MODEL_ID} copy; no remote download was attempted.`,
          )
        }
      }
      let transformers
      try {
        transformers = await import('@huggingface/transformers')
      } catch (error) {
        throw new MemorySearchError(
          'MEMORY_EMBEDDING_RUNTIME_MISSING',
          `local memory embedding runtime is not installed (optional dependency @huggingface/transformers): ${String(error?.message ?? error)}`,
        )
      }
      const { env, pipeline, LogLevel } = transformers
      env.allowRemoteModels = false
      env.allowLocalModels = true
      env.localModelPath = `${path.dirname(this.modelDir).split(path.sep).join('/')}/`
      env.cacheDir = `${this.cacheDir.split(path.sep).join('/')}/`
      env.useFSCache = true
      env.logLevel = LogLevel.ERROR
      try {
        await fs.mkdir(this.cacheDir, { recursive: true })
        return await pipeline('feature-extraction', this.modelDirForLibrary, {
          dtype: MEMORY_EMBEDDING_DTYPE,
          device: MEMORY_EMBEDDING_DEVICE,
        })
      } catch (error) {
        throw new MemorySearchError(
          'MEMORY_EMBEDDING_LOAD_FAILED',
          `could not load the local memory embedding model from ${this.modelDir}: ${String(error?.message ?? error)}`,
        )
      }
    })()
    this.pipelinePromise = task
    void task.catch(() => {
      if (this.pipelinePromise === task) this.pipelinePromise = undefined
    })
    return await task
  }

  /** @param {string[]} texts @param {{ query?: boolean }} [options] */
  async embed(texts, options = {}) {
    if (!Array.isArray(texts) || texts.length === 0) return []
    const extractor = await this.#load()
    const inputs = options.query === true
      ? texts.map(text => `${MEMORY_SEARCH_QUERY_INSTRUCTION}${text}`)
      : texts
    const vectors = []
    for (let offset = 0; offset < inputs.length; offset += EMBED_BATCH_SIZE) {
      let tensor
      try {
        tensor = await extractor(inputs.slice(offset, offset + EMBED_BATCH_SIZE), {
          pooling: 'cls',
          normalize: true,
          truncation: true,
        })
        vectors.push(...tensor.tolist())
      } catch (error) {
        throw new MemorySearchError(
          'MEMORY_EMBEDDING_INFERENCE_FAILED',
          `local memory embedding inference failed: ${String(error?.message ?? error)}`,
        )
      }
    }
    if (vectors.length !== texts.length || vectors.some(vector => !Array.isArray(vector) || vector.length === 0)) {
      throw new MemorySearchError('MEMORY_EMBEDDING_BAD_OUTPUT', 'local memory embedding returned an unexpected shape')
    }
    return vectors
  }
}

const localEmbedders = new Map()

export function getLocalMemoryEmbedder(modelDir) {
  const key = path.resolve(modelDir)
  if (!localEmbedders.has(key)) localEmbedders.set(key, new LocalMemoryEmbedder(key))
  return localEmbedders.get(key)
}

function cosine(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length === 0 || left.length !== right.length) return 0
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

function normalizedKeywordText(text) {
  return String(text ?? '').toLowerCase()
}

/**
 * Small, dependency-free lexical side signal for hybrid ranking: ASCII words
 * and Chinese character bigrams (short CJK runs stay whole). It is deliberately
 * bounded and is not a replacement for semantic search.
 */
export function keywordTerms(query) {
  const text = normalizedKeywordText(query)
  const terms = new Set()
  for (const match of text.matchAll(/[a-z0-9_]{2,}/g)) terms.add(match[0])
  for (const match of text.matchAll(/\p{Script=Han}+/gu)) {
    const chars = Array.from(match[0])
    if (chars.length <= 2) terms.add(chars.join(''))
    else for (let index = 0; index < chars.length - 1; index++) terms.add(`${chars[index]}${chars[index + 1]}`)
  }
  return [...terms]
}

function keywordScore(terms, text) {
  if (terms.length === 0) return 0
  const haystack = normalizedKeywordText(text)
  let matched = 0
  for (const term of terms) if (haystack.includes(term)) matched++
  return matched / terms.length
}

function round4(value) {
  return Number(value.toFixed(4))
}

async function localQueryVector(embedder, query) {
  let queryVector
  try {
    const vectors = await embedder.embed([query], { query: true })
    queryVector = vectors?.[0]
  } catch (error) {
    if (error instanceof MemorySearchError) throw error
    throw new MemorySearchError('MEMORY_EMBEDDING_INFERENCE_FAILED', `could not embed the memory search query locally: ${String(error?.message ?? error)}`)
  }
  if (!Array.isArray(queryVector) || queryVector.length === 0) {
    throw new MemorySearchError('MEMORY_EMBEDDING_BAD_OUTPUT', 'local memory embedding returned no query vector')
  }
  return queryVector
}

/**
 * Disk-backed derived index and semantic query engine for one memory file.
 * Uses a lazy local embedder; inject a stub embedder in tests with:
 *   { meta: {id,dir,dtype,device,cacheDir}, async embed(texts,{query}) }
 */
export class MemorySemanticIndex {
  constructor({ memoryPath, indexFile, embedder }) {
    this.memoryPath = path.resolve(memoryPath)
    this.indexFile = path.resolve(indexFile)
    this.embedder = embedder
    this.current = undefined
    this.refreshTask = undefined
  }

  modelKey() {
    const meta = this.embedder?.meta ?? {}
    return [meta.id, meta.dir, meta.dtype, meta.device, MEMORY_CHUNKER_VERSION, MEMORY_CHUNK_MAX_CHARS, MEMORY_CHUNK_OVERLAP_CHARS].join('|')
  }

  async #readSource() {
    let text
    try {
      text = await fs.readFile(this.memoryPath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') text = ''
      else throw error
    }
    return { text, hash: sha256(text), bytes: Buffer.byteLength(text, 'utf8'), lines: text.length === 0 ? 0 : text.split(/\r?\n/).length }
  }

  async #readPersisted() {
    let raw
    try {
      raw = await fs.readFile(this.indexFile, 'utf8')
    } catch {
      return undefined
    }
    try {
      const parsed = JSON.parse(raw)
      if (parsed === null || typeof parsed !== 'object' || parsed.version !== MEMORY_SEARCH_INDEX_VERSION || !Array.isArray(parsed.chunks)) return undefined
      return parsed
    } catch {
      return undefined
    }
  }

  #isFresh(index, source) {
    return index !== undefined
      && index !== null
      && index.version === MEMORY_SEARCH_INDEX_VERSION
      && index.chunkerVersion === MEMORY_CHUNKER_VERSION
      && index.modelKey === this.modelKey()
      && index.sourceHash === source.hash
      && index.memoryFile === this.memoryPath
      && Array.isArray(index.chunks)
  }

  async #write(index) {
    await fs.mkdir(path.dirname(this.indexFile), { recursive: true })
    const temporary = `${this.indexFile}.${process.pid}.${Date.now()}.tmp`
    try {
      await fs.writeFile(temporary, `${JSON.stringify(index)}\n`, 'utf8')
      await fs.rename(temporary, this.indexFile)
    } catch (error) {
      try { await fs.unlink(temporary) } catch { /* ignore cleanup failure */ }
      throw error
    }
  }

  async #ensure(force) {
    const source = await this.#readSource()
    const cached = this.current ?? await this.#readPersisted()
    if (!force && this.#isFresh(cached, source)) {
      this.current = cached
      return { index: cached, rebuilt: false, newChunks: 0, reusedChunks: cached.chunks.length }
    }
    const parsedChunks = chunkMemory(source.text)
    const oldByHash = new Map()
    if (cached !== undefined && cached !== null && cached.modelKey === this.modelKey()
      && cached.chunkerVersion === MEMORY_CHUNKER_VERSION && Array.isArray(cached.chunks)) {
      for (const chunk of cached.chunks) {
        if (typeof chunk?.embeddingHash === 'string' && Array.isArray(chunk.embedding) && chunk.embedding.length > 0) {
          oldByHash.set(chunk.embeddingHash, chunk.embedding)
        }
      }
    }
    const chunks = parsedChunks.map(chunk => {
      const input = embeddingInput(chunk)
      return { ...chunk, embeddingHash: sha256(input), embedding: undefined }
    })
    const missing = []
    for (const chunk of chunks) {
      const old = oldByHash.get(chunk.embeddingHash)
      if (old !== undefined) chunk.embedding = old
      else missing.push(chunk)
    }
    if (missing.length > 0) {
      const vectors = await this.embedder.embed(missing.map(chunk => embeddingInput(chunk)), { query: false })
      if (!Array.isArray(vectors) || vectors.length !== missing.length) {
        throw new MemorySearchError('MEMORY_EMBEDDING_BAD_OUTPUT', 'local memory embedding returned the wrong number of vectors')
      }
      for (let index = 0; index < missing.length; index++) {
        const vector = vectors[index]
        if (!Array.isArray(vector) || vector.length === 0) {
          throw new MemorySearchError('MEMORY_EMBEDDING_BAD_OUTPUT', 'local memory embedding returned an invalid vector')
        }
        missing[index].embedding = vector.map(value => Number(value.toFixed(6)))
      }
    }
    if (chunks.some(chunk => !Array.isArray(chunk.embedding) || chunk.embedding.length === 0)) {
      throw new MemorySearchError('MEMORY_EMBEDDING_BAD_OUTPUT', 'memory index contains chunks without embeddings')
    }
    const meta = this.embedder?.meta ?? {}
    const index = {
      version: MEMORY_SEARCH_INDEX_VERSION,
      chunkerVersion: MEMORY_CHUNKER_VERSION,
      builtAt: Date.now(),
      memoryFile: this.memoryPath,
      sourceHash: source.hash,
      sourceBytes: source.bytes,
      sourceLines: source.lines,
      modelKey: this.modelKey(),
      model: modelFieldsOf(this.embedder),
      chunking: { maxChars: MEMORY_CHUNK_MAX_CHARS, overlapChars: MEMORY_CHUNK_OVERLAP_CHARS, version: MEMORY_CHUNKER_VERSION },
      chunks,
    }
    await this.#write(index)
    this.current = index
    return { index, rebuilt: true, newChunks: missing.length, reusedChunks: chunks.length - missing.length }
  }

  async ensureFresh({ force = false } = {}) {
    if (this.refreshTask !== undefined) {
      await this.refreshTask
      if (!force) return { index: this.current, rebuilt: false }
    }
    const task = this.#ensure(force)
    this.refreshTask = task
    try {
      return await task
    } finally {
      if (this.refreshTask === task) this.refreshTask = undefined
    }
  }

  #statusPayload(index, source) {
    const meta = this.embedder?.meta ?? {}
    const indexed = index !== undefined && index !== null
    return {
      memoryFile: this.memoryPath,
      memoryBytes: source.bytes,
      memoryLines: source.lines,
      sourceHash: source.hash,
      indexFile: this.indexFile,
      indexed,
      fresh: indexed && this.#isFresh(index, source),
      ...(indexed ? {
        chunks: index.chunks.length,
        builtAt: index.builtAt,
        indexedSourceBytes: index.sourceBytes,
        indexedSourceHash: index.sourceHash,
        modelKey: index.modelKey,
      } : {}),
      model: {
        provider: modelProviderOf(this.embedder),
        ...modelFieldsOf(this.embedder),
      },
      chunking: { version: MEMORY_CHUNKER_VERSION, maxChars: MEMORY_CHUNK_MAX_CHARS, overlapChars: MEMORY_CHUNK_OVERLAP_CHARS },
    }
  }

  /** Return index/model status without loading the model or rebuilding. */
  async status() {
    const source = await this.#readSource()
    const index = await this.#readPersisted()
    const payload = this.#statusPayload(index, source)
    return { ...payload, model: await embeddingModelAvailability(this.embedder, payload.model) }
  }

  /** Force rebuild from the current MEMORY.md, reusing embeddings for unchanged chunk text. */
  async reindex() {
    const result = await this.ensureFresh({ force: true })
    const source = await this.#readSource()
    return {
      ...this.#statusPayload(result.index, source),
      rebuilt: true,
      newChunks: result.newChunks,
      reusedChunks: result.reusedChunks,
    }
  }

  /**
   * @param {{ query: string, topK?: number, minSimilarity?: number, mode?: 'hybrid' | 'semantic' }} input
   */
  async search(input = {}) {
    const query = typeof input.query === 'string' ? input.query.trim() : ''
    if (query.length === 0) throw new MemorySearchError('MEMORY_SEARCH_INVALID_QUERY', 'query must be a non-empty string')
    if (Array.from(query).length > MAX_QUERY_CHARS) throw new MemorySearchError('MEMORY_SEARCH_INVALID_QUERY', `query must be at most ${MAX_QUERY_CHARS} Unicode characters`)
    const topK = Number.isSafeInteger(input.topK) && input.topK >= 1 ? Math.min(input.topK, MEMORY_SEARCH_MAX_TOP_K) : MEMORY_SEARCH_DEFAULT_TOP_K
    const minSimilarity = typeof input.minSimilarity === 'number' && Number.isFinite(input.minSimilarity) && input.minSimilarity >= 0 && input.minSimilarity <= 1
      ? input.minSimilarity
      : MEMORY_SEARCH_DEFAULT_MIN_SIMILARITY
    const mode = input.mode === 'semantic' ? 'semantic' : 'hybrid'
    const ensured = await this.ensureFresh()
    const index = ensured.index
    if (index.chunks.length === 0) {
      return {
        query, mode, topK, minSimilarity, returned: 0, results: [],
        index: this.#searchIndexSummary(index, ensured),
        hint: 'MEMORY.md has no searchable non-heading text yet.',
      }
    }
    let queryVector = Array.isArray(input.queryVector) && input.queryVector.length > 0 ? input.queryVector : undefined
    if (queryVector === undefined) queryVector = await localQueryVector(this.embedder, query)
    const terms = keywordTerms(query)
    const scored = []
    for (const chunk of index.chunks) {
      const similarity = cosine(queryVector, chunk.embedding)
      const lexical = keywordScore(terms, `${chunk.headingPath}\n${chunk.text}`)
      const score = mode === 'hybrid' ? 0.85 * similarity + 0.15 * lexical : similarity
      scored.push({ chunk, similarity, lexical, score })
    }
    scored.sort((left, right) => right.score - left.score || right.similarity - left.similarity || left.chunk.id.localeCompare(right.chunk.id, 'en', { numeric: true }))
    const hits = scored.filter(hit => hit.similarity >= minSimilarity).slice(0, topK)
    return {
      query,
      mode,
      topK,
      minSimilarity,
      returned: hits.length,
      results: hits.map((hit, position) => ({
        rank: position + 1,
        id: hit.chunk.id,
        title: hit.chunk.heading,
        headingPath: hit.chunk.headingPath,
        lineStart: hit.chunk.lineStart,
        lineEnd: hit.chunk.lineEnd,
        ...(hit.chunk.dateHint === undefined ? {} : { dateHint: hit.chunk.dateHint }),
        ...(hit.chunk.timeHint === undefined ? {} : { timeHint: hit.chunk.timeHint }),
        ...(hit.chunk.statusHint === undefined ? {} : { statusHint: hit.chunk.statusHint }),
        text: hit.chunk.text,
        similarity: round4(hit.similarity),
        keywordScore: round4(hit.lexical),
        score: round4(hit.score),
      })),
      index: this.#searchIndexSummary(index, ensured),
      ...(hits.length === 0 ? { hint: 'No memory chunk passed min_similarity. Try a shorter/natural-language query, lower min_similarity, or check status/reindex.' } : {}),
    }
  }

  #searchIndexSummary(index, ensured) {
    return {
      builtAt: index.builtAt,
      chunks: index.chunks.length,
      newChunks: ensured.newChunks ?? 0,
      reusedChunks: ensured.reusedChunks ?? 0,
      rebuilt: ensured.rebuilt === true,
      model: {
        ...(index.model ?? {}),
        provider: index.model?.provider ?? (typeof index.model?.dtype === 'string' && index.model.dtype === 'api' ? 'api' : 'local'),
        modelKey: index.modelKey,
      },
      indexFile: this.indexFile,
    }
  }
}

/**
 * Provider tag for status payloads: a remote embedding API (meta.dtype
 * 'api' or an id starting with 'api:') is reported as 'api', everything else
 * (local ONNX, the Qwen worker, test stubs) as 'local'.
 */
function modelProviderOf(embedder) {
  const meta = embedder?.meta ?? {}
  return meta.dtype === 'api' || (typeof meta.id === 'string' && meta.id.startsWith('api:')) ? 'api' : 'local'
}

/**
 * Model descriptor shared by status payloads and index summaries. `dir` is
 * kept verbatim for API providers (a canonical http(s) URL); only local
 * providers resolve it as a filesystem path.
 */
function modelFieldsOf(embedder, fallback) {
  const meta = embedder?.meta ?? {}
  const provider = modelProviderOf(embedder)
  const base = fallback ?? {}
  const rawDir = base.dir ?? meta.dir ?? embedder?.modelDir
  const dir = provider === 'api' ? rawDir : (typeof rawDir === 'string' && rawDir.length > 0 ? path.resolve(rawDir) : rawDir)
  return {
    provider,
    id: base.id ?? meta.id ?? MEMORY_EMBEDDING_MODEL_ID,
    dir,
    dtype: base.dtype ?? meta.dtype ?? MEMORY_EMBEDDING_DTYPE,
    device: base.device ?? meta.device ?? MEMORY_EMBEDDING_DEVICE,
    ...(meta.cacheDir === undefined ? (base.cacheDir === undefined ? {} : { cacheDir: base.cacheDir }) : { cacheDir: meta.cacheDir }),
  }
}

/**
 * Availability for status output. Local models are files on disk, so the
 * three required files must exist. A remote API embedder has no local files:
 * constructing it already required a complete, valid configuration (enabled
 * + baseUrl + model + key), so it is reported available with no local file
 * check, and `missing` is always empty.
 */
async function embeddingModelAvailability(embedder, precomputed) {
  const base = modelFieldsOf(embedder, precomputed)
  if (base.provider === 'api') return { ...base, available: true, missing: [] }
  const modelDir = base.dir
  let available = false
  let missing = []
  if (typeof modelDir === 'string' && modelDir.length > 0) {
    for (const relative of ['config.json', 'tokenizer.json', 'onnx/model_quantized.onnx']) {
      try { await fs.access(path.join(modelDir, ...relative.split('/'))) } catch { missing.push(relative) }
    }
    available = missing.length === 0
  }
  return { ...base, available, missing }
}

/**
 * Local semantic index for the separate group-slang Markdown table.
 *
 * The file, cache path, freshness fields and parser/chunker versions are all
 * independent from MEMORY.md's v1 index. A missing or invalid slang source
 * never rewrites or invalidates the memory index.
 */
export class SlangSemanticIndex {
  constructor({ slangPath, indexFile, embedder }) {
    this.slangPath = path.resolve(slangPath)
    this.indexFile = path.resolve(indexFile)
    this.embedder = embedder
    this.current = undefined
    this.refreshTask = undefined
  }

  modelKey() {
    const meta = this.embedder?.meta ?? {}
    return [SLANG_SOURCE_KIND, meta.id, meta.dir, meta.dtype, meta.device,
      SLANG_PARSER_VERSION, SLANG_CHUNKER_VERSION].join('|')
  }

  async #readSource() {
    let text
    let exists = true
    try {
      text = await fs.readFile(this.slangPath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') {
        text = ''
        exists = false
      } else throw error
    }
    return {
      text,
      exists,
      hash: sha256(text),
      bytes: Buffer.byteLength(text, 'utf8'),
      lines: text.length === 0 ? 0 : text.split(/\r?\n/).length,
    }
  }

  async #readPersisted() {
    let raw
    try {
      raw = await fs.readFile(this.indexFile, 'utf8')
    } catch {
      return undefined
    }
    try {
      const parsed = JSON.parse(raw)
      if (parsed === null || typeof parsed !== 'object'
        || parsed.version !== SLANG_SEARCH_INDEX_VERSION
        || parsed.sourceKind !== SLANG_SOURCE_KIND
        || !Array.isArray(parsed.chunks)) return undefined
      return parsed
    } catch {
      return undefined
    }
  }

  #isFresh(index, source) {
    return index !== undefined
      && index !== null
      && index.version === SLANG_SEARCH_INDEX_VERSION
      && index.sourceKind === SLANG_SOURCE_KIND
      && index.parserVersion === SLANG_PARSER_VERSION
      && index.chunkerVersion === SLANG_CHUNKER_VERSION
      && index.modelKey === this.modelKey()
      && index.sourceHash === source.hash
      && index.slangFile === this.slangPath
      && Array.isArray(index.chunks)
  }

  async #write(index) {
    await fs.mkdir(path.dirname(this.indexFile), { recursive: true })
    const temporary = `${this.indexFile}.${process.pid}.${Date.now()}.tmp`
    try {
      await fs.writeFile(temporary, `${JSON.stringify(index)}\n`, 'utf8')
      await fs.rename(temporary, this.indexFile)
    } catch (error) {
      try { await fs.unlink(temporary) } catch { /* ignore cleanup failure */ }
      throw error
    }
  }

  async #ensure(force) {
    const source = await this.#readSource()
    const cached = this.current ?? await this.#readPersisted()
    if (!force && this.#isFresh(cached, source)) {
      this.current = cached
      return { index: cached, rebuilt: false, newChunks: 0, reusedChunks: cached.chunks.length }
    }
    const documentName = path.basename(this.slangPath, path.extname(this.slangPath)) || '群梗摘录'
    const parsedChunks = chunkSlangTable(source.text, { documentName })
    const oldByHash = new Map()
    if (cached !== undefined && cached !== null && cached.modelKey === this.modelKey()
      && cached.sourceKind === SLANG_SOURCE_KIND
      && cached.parserVersion === SLANG_PARSER_VERSION
      && cached.chunkerVersion === SLANG_CHUNKER_VERSION
      && Array.isArray(cached.chunks)) {
      for (const chunk of cached.chunks) {
        if (typeof chunk?.embeddingHash === 'string' && Array.isArray(chunk.embedding) && chunk.embedding.length > 0) {
          oldByHash.set(chunk.embeddingHash, chunk.embedding)
        }
      }
    }
    const chunks = parsedChunks.map(chunk => ({
      ...chunk,
      embeddingHash: sha256(embeddingInput(chunk)),
      embedding: undefined,
    }))
    const missing = []
    for (const chunk of chunks) {
      const old = oldByHash.get(chunk.embeddingHash)
      if (old !== undefined) chunk.embedding = old
      else missing.push(chunk)
    }
    if (missing.length > 0) {
      const vectors = await this.embedder.embed(missing.map(chunk => embeddingInput(chunk)), { query: false })
      if (!Array.isArray(vectors) || vectors.length !== missing.length) {
        throw new MemorySearchError('SLANG_EMBEDDING_BAD_OUTPUT', 'local slang embedding returned the wrong number of vectors')
      }
      for (let index = 0; index < missing.length; index++) {
        const vector = vectors[index]
        if (!Array.isArray(vector) || vector.length === 0) {
          throw new MemorySearchError('SLANG_EMBEDDING_BAD_OUTPUT', 'local slang embedding returned an invalid vector')
        }
        missing[index].embedding = vector.map(value => Number(value.toFixed(6)))
      }
    }
    if (chunks.some(chunk => !Array.isArray(chunk.embedding) || chunk.embedding.length === 0)) {
      throw new MemorySearchError('SLANG_EMBEDDING_BAD_OUTPUT', 'slang index contains chunks without embeddings')
    }
    const meta = this.embedder?.meta ?? {}
    const index = {
      version: SLANG_SEARCH_INDEX_VERSION,
      sourceKind: SLANG_SOURCE_KIND,
      parserVersion: SLANG_PARSER_VERSION,
      chunkerVersion: SLANG_CHUNKER_VERSION,
      builtAt: Date.now(),
      slangFile: this.slangPath,
      sourceHash: source.hash,
      sourceBytes: source.bytes,
      sourceLines: source.lines,
      modelKey: this.modelKey(),
      model: modelFieldsOf(this.embedder),
      chunking: {
        parser: 'markdown-table',
        parserVersion: SLANG_PARSER_VERSION,
        chunkerVersion: SLANG_CHUNKER_VERSION,
        oneRowPerChunk: true,
        packed: false,
        truncation: false,
      },
      chunks,
    }
    await this.#write(index)
    this.current = index
    return { index, rebuilt: true, newChunks: missing.length, reusedChunks: chunks.length - missing.length }
  }

  async ensureFresh({ force = false } = {}) {
    if (this.refreshTask !== undefined) {
      await this.refreshTask
      if (!force) return { index: this.current, rebuilt: false }
    }
    const task = this.#ensure(force)
    this.refreshTask = task
    try {
      return await task
    } finally {
      if (this.refreshTask === task) this.refreshTask = undefined
    }
  }

  #statusPayload(index, source) {
    const meta = this.embedder?.meta ?? {}
    const indexed = index !== undefined && index !== null
    return {
      source: SLANG_SOURCE_KIND,
      sourceKind: SLANG_SOURCE_KIND,
      slangFile: this.slangPath,
      sourceExists: source.exists,
      sourceBytes: source.bytes,
      sourceLines: source.lines,
      sourceHash: source.hash,
      indexFile: this.indexFile,
      indexed,
      fresh: indexed && this.#isFresh(index, source),
      ...(indexed ? {
        chunks: index.chunks.length,
        builtAt: index.builtAt,
        indexedSourceBytes: index.sourceBytes,
        indexedSourceHash: index.sourceHash,
        modelKey: index.modelKey,
      } : {}),
      version: SLANG_SEARCH_INDEX_VERSION,
      parserVersion: SLANG_PARSER_VERSION,
      chunkerVersion: SLANG_CHUNKER_VERSION,
      model: {
        provider: modelProviderOf(this.embedder),
        ...modelFieldsOf(this.embedder),
      },
      chunking: {
        parser: 'markdown-table',
        parserVersion: SLANG_PARSER_VERSION,
        chunkerVersion: SLANG_CHUNKER_VERSION,
        oneRowPerChunk: true,
        packed: false,
        truncation: false,
      },
    }
  }

  /** Return slang index/model status without loading or embedding. */
  async status() {
    const source = await this.#readSource()
    const index = await this.#readPersisted()
    const payload = this.#statusPayload(index, source)
    return { ...payload, model: await embeddingModelAvailability(this.embedder) }
  }

  async reindex() {
    const result = await this.ensureFresh({ force: true })
    const source = await this.#readSource()
    return {
      ...this.#statusPayload(result.index, source),
      rebuilt: true,
      newChunks: result.newChunks,
      reusedChunks: result.reusedChunks,
    }
  }

  async search(input = {}) {
    const query = typeof input.query === 'string' ? input.query.trim() : ''
    if (query.length === 0) throw new MemorySearchError('MEMORY_SEARCH_INVALID_QUERY', 'query must be a non-empty string')
    if (Array.from(query).length > MAX_QUERY_CHARS) throw new MemorySearchError('MEMORY_SEARCH_INVALID_QUERY', `query must be at most ${MAX_QUERY_CHARS} Unicode characters`)
    const topK = Number.isSafeInteger(input.topK) && input.topK >= 1 ? Math.min(input.topK, MEMORY_SEARCH_MAX_TOP_K) : MEMORY_SEARCH_DEFAULT_TOP_K
    const minSimilarity = typeof input.minSimilarity === 'number' && Number.isFinite(input.minSimilarity) && input.minSimilarity >= 0 && input.minSimilarity <= 1
      ? input.minSimilarity
      : SLANG_SEARCH_DEFAULT_MIN_SIMILARITY
    const mode = input.mode === 'semantic' ? 'semantic' : 'hybrid'
    const ensured = await this.ensureFresh()
    const index = ensured.index
    if (index.chunks.length === 0) {
      return {
        query, mode, topK, minSimilarity, returned: 0, results: [], source: SLANG_SOURCE_KIND,
        index: this.#searchIndexSummary(index, ensured),
        hint: '群梗库文件不存在或没有可解析的 词条/含义 表格行。',
      }
    }
    let queryVector = Array.isArray(input.queryVector) && input.queryVector.length > 0 ? input.queryVector : undefined
    if (queryVector === undefined) queryVector = await localQueryVector(this.embedder, query)
    const terms = keywordTerms(query)
    const scored = []
    for (const chunk of index.chunks) {
      const similarity = cosine(queryVector, chunk.embedding)
      const lexicalBase = keywordScore(terms, `${chunk.headingPath}\n${chunk.text}`)
      const exactTermMatch = slangExactTermMatch(query, chunk.term, chunk.termAliases)
      const lexical = exactTermMatch ? 1 : lexicalBase
      const score = mode === 'hybrid'
        ? SLANG_HYBRID_SEMANTIC_WEIGHT * similarity + SLANG_HYBRID_LEXICAL_WEIGHT * lexical
        : similarity
      scored.push({ chunk, similarity, lexical, lexicalBase, exactTermMatch, score })
    }
    scored.sort((left, right) => right.score - left.score
      || right.similarity - left.similarity
      || left.chunk.id.localeCompare(right.chunk.id, 'en', { numeric: true }))
    const hits = scored.filter(hit => hit.similarity >= minSimilarity).slice(0, topK)
    return {
      query,
      mode,
      topK,
      minSimilarity,
      returned: hits.length,
      source: SLANG_SOURCE_KIND,
      results: hits.map((hit, position) => ({
        rank: position + 1,
        id: hit.chunk.id,
        source: SLANG_SOURCE_KIND,
        sourceFile: this.slangPath,
        sourceLabel: path.basename(this.slangPath),
        title: hit.chunk.term || hit.chunk.heading,
        term: hit.chunk.term,
        headingPath: hit.chunk.headingPath,
        ...(hit.chunk.section === undefined ? {} : { section: hit.chunk.section }),
        lineStart: hit.chunk.lineStart,
        lineEnd: hit.chunk.lineEnd,
        text: hit.chunk.text,
        raw: hit.chunk.raw,
        similarity: round4(hit.similarity),
        keywordScore: round4(hit.lexical),
        exactTermMatch: hit.exactTermMatch,
        score: round4(hit.score),
      })),
      index: this.#searchIndexSummary(index, ensured),
      ...(hits.length === 0 ? { hint: 'No slang row passed min_similarity. Try a shorter query or lower min_similarity.' } : {}),
    }
  }

  #searchIndexSummary(index, ensured) {
    return {
      source: SLANG_SOURCE_KIND,
      builtAt: index.builtAt,
      chunks: index.chunks.length,
      newChunks: ensured.newChunks ?? 0,
      reusedChunks: ensured.reusedChunks ?? 0,
      rebuilt: ensured.rebuilt === true,
      model: index.model,
      indexFile: this.indexFile,
      slangFile: this.slangPath,
    }
  }
}

function searchQueryInput(input) {
  const query = typeof input.query === 'string' ? input.query.trim() : ''
  if (query.length === 0) throw new MemorySearchError('MEMORY_SEARCH_INVALID_QUERY', 'query must be a non-empty string')
  if (Array.from(query).length > MAX_QUERY_CHARS) throw new MemorySearchError('MEMORY_SEARCH_INVALID_QUERY', `query must be at most ${MAX_QUERY_CHARS} Unicode characters`)
  const topK = Number.isSafeInteger(input.topK) && input.topK >= 1 ? Math.min(input.topK, MEMORY_SEARCH_MAX_TOP_K) : MEMORY_SEARCH_DEFAULT_TOP_K
  const mode = input.mode === 'semantic' ? 'semantic' : 'hybrid'
  const source = input.source === 'memory' || input.source === 'slang' ? input.source : 'all'
  if (input.source !== undefined && input.source !== null && !['all', 'memory', 'slang'].includes(input.source)) {
    throw new MemorySearchError('MEMORY_SEARCH_INVALID_SOURCE', 'source must be "all", "memory", or "slang"')
  }
  const scalarMin = typeof input.minSimilarity === 'number' ? input.minSimilarity : undefined
  const perSource = input.minSimilarities !== null && typeof input.minSimilarities === 'object' ? input.minSimilarities : {}
  return {
    query,
    topK,
    mode,
    source,
    memoryMinSimilarity: perSource.memory ?? scalarMin ?? MEMORY_SEARCH_DEFAULT_MIN_SIMILARITY,
    slangMinSimilarity: perSource.slang ?? scalarMin ?? SLANG_SEARCH_DEFAULT_MIN_SIMILARITY,
  }
}

/**
 * Two independent source indexes (existing MEMORY.md v1 index + separate
 * slang index) with one query embedding per call. The memory index file and
 * schema are never rewritten by a slang refresh, and vice versa.
 */
export class MultiSourceMemorySearch {
  constructor({ memoryPath, memoryIndexFile, slangPath, slangIndexFile, embedder }) {
    this.memory = new MemorySemanticIndex({
      memoryPath,
      indexFile: memoryIndexFile,
      embedder,
    })
    this.slang = typeof slangPath === 'string' && slangPath.trim().length > 0
      ? new SlangSemanticIndex({ slangPath, indexFile: slangIndexFile, embedder })
      : undefined
    this.embedder = embedder
  }

  /**
   * Return candidates separately per selected source. Used by automatic recall
   * so the caller can apply per-source thresholds and a bounded slang quota.
   */
  async searchSources(input = {}) {
    const normalized = searchQueryInput(input)
    const wanted = {
      memory: normalized.source === 'all' || normalized.source === 'memory',
      slang: (normalized.source === 'all' || normalized.source === 'slang') && this.slang !== undefined,
    }
    const bySource = {}
    const warnings = []
    const ready = []
    for (const kind of ['memory', 'slang']) {
      if (!wanted[kind]) continue
      const index = kind === 'memory' ? this.memory : this.slang
      try {
        const ensured = await index.ensureFresh()
        ready.push({ kind, index, ensured })
      } catch (error) {
        warnings.push({ source: kind, code: error?.code, error: clipError(error) })
      }
    }
    const hasChunks = ready.some(entry => entry.ensured.index.chunks.length > 0)
    let queryVector
    if (hasChunks) {
      try { queryVector = await localQueryVector(this.embedder, normalized.query) } catch (error) {
        warnings.push({ source: 'query', code: error?.code, error: clipError(error) })
      }
    }
    for (const entry of ready) {
      const minSimilarity = entry.kind === 'memory' ? normalized.memoryMinSimilarity : normalized.slangMinSimilarity
      try {
        const result = await entry.index.search({
          query: normalized.query,
          topK: normalized.topK,
          minSimilarity,
          mode: normalized.mode,
          ...(queryVector === undefined ? {} : { queryVector }),
        })
        if (entry.ensured?.rebuilt === true && result.index !== undefined) {
          result.index = {
            ...result.index,
            rebuilt: true,
            ...(entry.ensured.newChunks === undefined ? {} : { newChunks: entry.ensured.newChunks }),
            ...(entry.ensured.reusedChunks === undefined ? {} : { reusedChunks: entry.ensured.reusedChunks }),
          }
        }
        if (entry.kind === 'memory') {
          result.results = result.results.map(hit => ({
            ...hit,
            source: 'memory',
            sourceFile: this.memory.memoryPath,
            sourceLabel: path.basename(this.memory.memoryPath),
          }))
          result.source = 'memory'
        }
        bySource[entry.kind] = result
      } catch (error) {
        warnings.push({ source: entry.kind, code: error?.code, error: clipError(error) })
      }
    }
    if (Object.keys(bySource).length === 0 && warnings.length > 0) {
      const first = warnings[0]
      throw new MemorySearchError(first.code ?? 'MEMORY_SEARCH_SOURCE_FAILED', first.error ?? 'no memory source could be searched')
    }
    return { query: normalized.query, mode: normalized.mode, topK: normalized.topK, source: normalized.source, bySource, warnings }
  }

  /** Manual unified search. Defaults to both sources with one shared query embedding. */
  async search(input = {}) {
    const candidates = await this.searchSources(input)
    const results = Object.values(candidates.bySource)
      .flatMap(result => result.results)
      .sort((left, right) => Number(right.score) - Number(left.score)
        || Number(right.similarity) - Number(left.similarity)
        || String(left.source ?? '').localeCompare(String(right.source ?? ''))
        || String(left.id ?? '').localeCompare(String(right.id ?? ''), 'en', { numeric: true }))
      .slice(0, candidates.topK)
      .map((hit, index) => ({ ...hit, rank: index + 1 }))
    if (results.length === 0 && candidates.warnings.length > 0 && Object.keys(candidates.bySource).length === 0) {
      const first = candidates.warnings[0]
      throw new MemorySearchError(first.code ?? 'MEMORY_SEARCH_SOURCE_FAILED', first.error ?? 'no memory source could be searched')
    }
    const memoryResult = candidates.bySource.memory
    const slangResult = candidates.bySource.slang
    const indexes = {
      ...(memoryResult === undefined ? {} : { memory: memoryResult.index }),
      ...(slangResult === undefined ? {} : { slang: slangResult.index }),
    }
    return {
      query: candidates.query,
      mode: candidates.mode,
      topK: candidates.topK,
      minSimilarity: typeof input.minSimilarity === 'number' ? input.minSimilarity : undefined,
      returned: results.length,
      results,
      source: candidates.source,
      sources: Object.fromEntries(Object.entries(candidates.bySource).map(([kind, result]) => [kind, result.returned])),
      indexes,
      ...(memoryResult?.index === undefined ? {} : { index: memoryResult.index }),
      ...(candidates.warnings.length === 0 ? {} : { warnings: candidates.warnings }),
      ...(results.length === 0 ? { hint: 'No memory/slang chunk passed min_similarity. Try a shorter query, lower min_similarity, or check source/reindex.' } : {}),
    }
  }

  async status() {
    const memory = await this.memory.status()
    let slang
    if (this.slang === undefined) {
      slang = { source: 'slang', indexed: false, fresh: false, chunks: 0, disabled: true, error: 'slang source is not configured' }
    } else {
      try {
        slang = await this.slang.status()
      } catch (error) {
        slang = {
          source: 'slang', sourceKind: 'slang', slangFile: this.slang.slangPath, indexFile: this.slang.indexFile,
          indexed: false, fresh: false, error: clipError(error),
        }
      }
    }
    return { ...memory, sources: { memory, slang } }
  }

  async reindex(input = {}) {
    const wanted = input.source === 'memory' || input.source === 'slang' ? input.source : 'all'
    const sources = {}
    const warnings = []
    for (const kind of ['memory', 'slang']) {
      if (wanted !== 'all' && wanted !== kind) continue
      const index = kind === 'memory' ? this.memory : this.slang
      if (index === undefined) continue
      try {
        sources[kind] = await index.reindex()
      } catch (error) {
        warnings.push({ source: kind, code: error?.code, error: clipError(error) })
      }
    }
    if (Object.keys(sources).length === 0) {
      const first = warnings[0]
      throw new MemorySearchError(first?.code ?? 'MEMORY_SEARCH_SOURCE_FAILED', first?.error ?? 'no memory source could be reindexed')
    }
    const memory = sources.memory
    return {
      ...(memory ?? {}),
      ...(Object.keys(sources).length > 0 ? { rebuilt: true } : {}),
      sources,
      ...(warnings.length === 0 ? {} : { warnings }),
    }
  }
}

function clipError(error) {
  return String(error?.message ?? error).slice(0, 800)
}
