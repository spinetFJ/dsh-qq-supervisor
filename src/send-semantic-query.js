/**
 * Query preparation for the pre-send semantic self-check.
 *
 * The check normally searches the memory/slang indexes with the outgoing text.
 * When the model exposed reasoning for the exact step that requested the send,
 * that reasoning becomes the query instead. It is split into bounded blocks so
 * a long step does not get truncated by the embedding model's token limit.
 */

import { createHash } from 'node:crypto'

import { clipUtf8 } from './lib/text.js'

export const SEND_REASONING_CHUNK_MIN_CHARS = 350
export const SEND_REASONING_CHUNK_MAX_CHARS = 450
export const SEND_REASONING_CHUNK_OVERLAP_CHARS = 50
export const SEND_REASONING_MAX_CHUNKS = 10
export const SEND_REASONING_LEADING_CHUNKS = 2
export const DEFAULT_COLLAPSE_MAX_SNIPPET_CHARS = 800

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
  const source = String(hit?.source ?? '')
  if (hit?.id !== undefined && hit?.id !== null && String(hit.id) !== '') {
    return `${source}:${String(hit.id)}`
  }
  const normalized = String(hit?.text ?? '').trim().replace(/\s+/g, ' ')
  const digest = createHash('sha1').update(normalized).digest('hex').slice(0, 16)
  return `${source}|${String(hit?.headingPath ?? hit?.title ?? '')}|${hit?.lineStart ?? ''}|${hit?.lineEnd ?? ''}|${digest}`
}

function compareHits(left, right) {
  return Number(right.exactTermMatch === true) - Number(left.exactTermMatch === true)
    || Number(right.score ?? 0) - Number(left.score ?? 0)
    || Number(right.similarity ?? 0) - Number(left.similarity ?? 0)
    || String(left.source ?? '').localeCompare(String(right.source ?? ''))
    || String(left.id ?? '').localeCompare(String(right.id ?? ''), 'en', { numeric: true })
}

function sectionKey(hit) {
  return `${String(hit?.source ?? '')}|${String(hit?.headingPath || hit?.title || hit?.term || '')}`
}

function hitBody(hit) {
  const value = hit?.text ?? hit?.snippet
  return typeof value === 'string' ? value : ''
}

/**
 * Collapse multiple chunks from the same memory section into one hit while
 * preserving every chunk's text. Different sources never merge.
 *
 * @param {any[]} hits
 * @param {{ maxSnippetChars?: number }} [options]
 * @returns {any[]}
 */
export function collapseSameSectionRecallHits(hits, options = {}) {
  const list = Array.isArray(hits) ? hits : []
  if (list.length === 0) return []
  const maxSnippetChars = integerOption(
    options?.maxSnippetChars,
    DEFAULT_COLLAPSE_MAX_SNIPPET_CHARS,
    0,
    1_000_000,
  )
  const ordered = list
    .filter(hit => hit !== null && typeof hit === 'object')
    .sort(compareHits)
  const grouped = new Map()
  for (const hit of ordered) {
    const key = sectionKey(hit)
    const existing = grouped.get(key)
    if (existing) existing.push(hit)
    else grouped.set(key, [hit])
  }
  const collapsed = []
  for (const group of grouped.values()) {
    const primary = group[0]
    if (group.length === 1) {
      collapsed.push({ ...primary })
      continue
    }
    const texts = group.map(hitBody).filter(text => text.length > 0)
    if (texts.length > 0) {
      const mergedText = clipUtf8(texts.join('\n'), maxSnippetChars)
      const next = { ...primary, text: mergedText }
      if (Object.hasOwn(primary, 'snippet')) next.snippet = mergedText
      collapsed.push(next)
    } else {
      collapsed.push({ ...primary })
    }
  }
  return collapsed.sort(compareHits)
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
