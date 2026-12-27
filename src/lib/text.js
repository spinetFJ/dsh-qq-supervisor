/** Small text/time helpers shared by the QQ supervisor. */

/** @param {number} value */
const pad2 = value => String(value).padStart(2, '0')

/**
 * Local ISO-8601 timestamp with a numeric offset, e.g. 2026-12-22T19:01:02+08:00.
 * @param {number} ms
 */
export function formatLocalIso(ms) {
  const date = new Date(Number.isFinite(ms) ? ms : Date.now())
  const offsetMinutes = -date.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMinutes)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`
}

/**
 * OneBot's `time` is normally epoch seconds; accept milliseconds and numeric
 * strings too, falling back to the current time when it is missing.
 * @param {unknown} value
 * @param {number} [now]
 */
export function epochMs(value, now = Date.now()) {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
  if (!Number.isFinite(number) || number <= 0) return now
  return number < 1e12 ? number * 1000 : number
}

/** @param {unknown} value */
export function escapeXmlText(value) {
  return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

/** @param {unknown} value */
export function escapeXmlAttr(value) {
  return escapeXmlText(value).replaceAll('"', '&quot;').replaceAll("'", '&apos;')
}

/**
 * Clip a string so its UTF-8 encoding is at most `maxBytes` bytes. Never cuts
 * a surrogate pair in half.
 * @param {string} text
 * @param {number} maxBytes
 * @param {string} [suffix]
 */
export function clipUtf8(text, maxBytes, suffix = '') {
  const source = String(text)
  if (!Number.isFinite(maxBytes) || maxBytes < 0) return ''
  if (Buffer.byteLength(source, 'utf8') <= maxBytes) return source
  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  const budget = Math.max(0, maxBytes - suffixBytes)
  let used = 0
  let out = ''
  for (const char of source) {
    const bytes = Buffer.byteLength(char, 'utf8')
    if (used + bytes > budget) break
    out += char
    used += bytes
  }
  return suffixBytes <= maxBytes ? out + suffix : out
}

/**
 * Split outgoing QQ text into chunks no longer than `maxChars` code points.
 * Prefers paragraph, line, sentence then whitespace boundaries; falls back to
 * a hard split only when a single token is longer than the limit.
 *
 * @param {string} text
 * @param {number} maxChars
 * @returns {string[]}
 */
export function splitText(text, maxChars) {
  if (typeof text !== 'string') throw new TypeError('text must be a string')
  if (!Number.isSafeInteger(maxChars) || maxChars < 1) throw new RangeError('maxChars must be a positive integer')
  if (text.length === 0) return []
  const chars = Array.from(text)
  if (chars.length <= maxChars) return [text]

  /** @type {string[]} */
  const chunks = []
  let start = 0
  const minBoundary = Math.max(1, Math.floor(maxChars * 0.4))
  while (start < chars.length) {
    let end = Math.min(start + maxChars, chars.length)
    if (end < chars.length) {
      const window = chars.slice(start, end).join('')
      let cut = 0
      for (const token of ['\n\n', '\n', '。', '！', '？', '!', '?', '；', ';', '. ']) {
        const index = window.lastIndexOf(token)
        if (index < 0) continue
        const length = Array.from(window.slice(0, index + token.length)).length
        if (length >= minBoundary) {
          cut = length
          break
        }
      }
      if (cut === 0) {
        const index = window.lastIndexOf(' ')
        if (index > 0) {
          const length = Array.from(window.slice(0, index + 1)).length
          if (length >= minBoundary) cut = length
        }
      }
      end = start + (cut > 0 ? cut : maxChars)
    }
    const chunk = chars.slice(start, end).join('')
    if (chunk.length > 0) chunks.push(chunk)
    start = end
  }
  return chunks
}

/**
 * Render a half-open time window in local time.
 * @param {number} startMs
 * @param {number} endMs
 */
export function formatWindow(startMs, endMs) {
  return `${formatLocalIso(startMs)} / ${formatLocalIso(endMs)}`
}
