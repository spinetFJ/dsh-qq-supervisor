/**
 * Query preparation for the pre-send semantic self-check.
 *
 * The check normally searches the memory/slang indexes with the outgoing text.
 * When the model exposed reasoning for the exact step that requested the send,
 * that reasoning becomes the query instead. It is split into bounded blocks so
 * a long step does not get truncated by the embedding model's token limit.
 */

export const SEND_REASONING_CHUNK_MIN_CHARS = 350
export const SEND_REASONING_CHUNK_MAX_CHARS = 450
export const SEND_REASONING_CHUNK_OVERLAP_CHARS = 50
export const SEND_REASONING_MAX_CHUNKS = 10
export const SEND_REASONING_LEADING_CHUNKS = 2

const SENTENCE_BREAKS = new Set(Array.from('。！？!?；;…\n'))
const CLOSING_PUNCTUATION = new Set(Array.from('”’」』）)】》"\'）'))

function integerOption(value, fallback, min, max) {
  const numeric = Number(value)
  return Number.isFinite(numeric) ? Math.min(max, Math.max(min, Math.trunc(numeric))) : fallback
}

/**
 * Return the reasoning text from one committed assistant message, or an empty
 * string when that message did not expose any non-whitespace reasoning.
 *
 * @param {any} message
 * @returns {string}
 */
export function reasoningTextFromMessage(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block?.type === 'reasoning' && typeof block.text === 'string' && block.text.trim().length > 0) {
      parts.push(block.text.trim())
    }
  }
  return parts.join('\n').trim()
}

/**
 * Split reasoning at paragraph/sentence boundaries into bounded, overlapping
 * chunks. Long reasoning keeps a few leading chunks and as many trailing
 * chunks as the budget allows; the tail is closest to the actual action.
 *
 * @param {string} text
 * @param {{ minChars?: number, maxChars?: number, overlapChars?: number, maxChunks?: number, leadingChunks?: number }} [options]
 * @returns {string[]}
 */
export function chunkReasoningQuery(text, options = {}) {
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n').trim()
  if (normalized.length === 0) return []
  const chars = Array.from(normalized)
  const minChars = integerOption(options.minChars, SEND_REASONING_CHUNK_MIN_CHARS, 1, 4_000)
  const maxChars = integerOption(options.maxChars, SEND_REASONING_CHUNK_MAX_CHARS, minChars, 4_000)
  const overlapChars = integerOption(
    options.overlapChars,
    SEND_REASONING_CHUNK_OVERLAP_CHARS,
    0,
    Math.max(0, minChars - 1),
  )
  const maxChunks = integerOption(options.maxChunks, SEND_REASONING_MAX_CHUNKS, 1, 100)
  const leadingChunks = integerOption(
    options.leadingChunks,
    SEND_REASONING_LEADING_CHUNKS,
    0,
    Math.max(0, maxChunks - 1),
  )

  const all = []
  let start = 0
  while (start < chars.length) {
    const hardEnd = Math.min(chars.length, start + maxChars)
    let end = hardEnd
    if (hardEnd < chars.length) {
      const earliest = Math.min(hardEnd, start + minChars)
      for (let index = hardEnd - 1; index >= earliest; index -= 1) {
        if (SENTENCE_BREAKS.has(chars[index])) {
          end = index + 1
          while (end < hardEnd && (SENTENCE_BREAKS.has(chars[end]) || CLOSING_PUNCTUATION.has(chars[end]))) {
            end += 1
          }
          break
        }
      }
    }
    const chunk = chars.slice(start, end).join('').trim()
    if (chunk.length > 0) all.push(chunk)
    if (end >= chars.length) break
    start = Math.max(start + 1, end - overlapChars)
  }

  if (all.length <= maxChunks) return all
  if (maxChunks === 1) return all.slice(-1)
  const leading = Math.min(leadingChunks, maxChunks - 1)
  return [...all.slice(0, leading), ...all.slice(-(maxChunks - leading))]
}

function hitKey(hit) {
  return `${String(hit?.source ?? '')}:${String(hit?.id ?? '')}`
}

function compareHits(left, right) {
  return Number(right.exactTermMatch === true) - Number(left.exactTermMatch === true)
    || Number(right.score ?? 0) - Number(left.score ?? 0)
    || Number(right.similarity ?? 0) - Number(left.similarity ?? 0)
    || String(left.source ?? '').localeCompare(String(right.source ?? ''))
    || String(left.id ?? '').localeCompare(String(right.id ?? ''), 'en', { numeric: true })
}

/**
 * Merge hits from every reasoning chunk. The same source/id is returned only
 * once; the final model-facing hit list is bounded to memory<=3 and slang<=1.
 *
 * @param {any[]} hits
 * @param {{ minSimilarity: number, slangMinSimilarity?: number, memoryLimit?: number, slangLimit?: number, totalLimit?: number }} options
 */
export function selectReasoningSemanticHits(hits, options) {
  const minSimilarity = Number(options.minSimilarity)
  const slangMinSimilarity = Number.isFinite(Number(options.slangMinSimilarity))
    ? Number(options.slangMinSimilarity)
    : minSimilarity
  const memoryLimit = Math.max(0, Math.trunc(Number(options.memoryLimit ?? 3)))
  const slangLimit = Math.max(0, Math.trunc(Number(options.slangLimit ?? 1)))
  const totalLimit = Math.max(1, Math.trunc(Number(options.totalLimit ?? memoryLimit + slangLimit)))
  const matched = []
  for (const hit of Array.isArray(hits) ? hits : []) {
    if (hit === null || typeof hit !== 'object') continue
    const similarity = Number(hit.similarity)
    const threshold = hit.source === 'slang' ? slangMinSimilarity : minSimilarity
    if (hit.exactTermMatch !== true && !(Number.isFinite(similarity) && similarity >= threshold)) continue
    matched.push(hit)
  }
  matched.sort(compareHits)
  const kept = []
  const seen = new Set()
  const used = { memory: 0, slang: 0 }
  for (const hit of matched) {
    const source = hit.source === 'memory' ? 'memory' : hit.source === 'slang' ? 'slang' : undefined
    if (source === undefined) continue
    if (used[source] >= (source === 'memory' ? memoryLimit : slangLimit)) continue
    const key = hitKey(hit)
    if (seen.has(key)) continue
    seen.add(key)
    used[source] += 1
    kept.push(hit)
    if (kept.length >= totalLimit) break
  }
  return kept
}
