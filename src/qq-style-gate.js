/**
 * Hard QQ text style gates.
 *
 * These checks run before qq_chat send creates a receipt or calls OneBot.
 * They are intentionally enforced in code, not only in the prompt. A rejected
 * message has no partial send and can be rewritten without losing earlier
 * confirmed messages.
 */

export const QQ_STYLE_MAX_CHARS = 40
export const QQ_STYLE_MAX_CONSECUTIVE_TEXT = 3
export const QQ_STYLE_TOO_LONG = 'STYLE_TOO_LONG'
export const QQ_STYLE_TOO_MANY = 'STYLE_TOO_MANY'

export class QqStyleGateError extends Error {
  constructor(code, message) {
    super(`${code}：${message}`)
    this.name = 'QqStyleGateError'
    this.status = 'rejected'
    this.code = code
  }
}

// URLs are opaque for the text-length budget. The ASCII-only set keeps CJK
// prose appended directly after a link counted, while percent-encoded paths
// and query strings stay exempt.
const URL_PATTERN = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/gi
const QUOTED_PATH_PATTERN = /(["'`])(?:(?:[A-Za-z]:[\\/])|(?:\\\\[^\\/\s]+[\\/])|(?:\.{1,2}[\\/])|(?:\/))[^"'`\r\n]*\1/g
const WINDOWS_FILE_PATTERN = /[A-Za-z]:[\\/](?:[^\s\\/:"'`<>|?*，。；：、！？（）【】《》]+[\\/])*[^\s\\/:"'`<>|?*，。；：、！？（）【】《》]*\.[A-Za-z0-9]{1,8}/g
const WINDOWS_DIRECTORY_PATTERN = /[A-Za-z]:[\\/](?:[^\s\\/:"'`<>|?*，。；：、！？（）【】《》]+[\\/])*[^\s\\/:"'`<>|?*，。；：、！？（）【】《》]+(?=$|[\s，。；：、！？（）【】《》])/g
const UNC_FILE_PATTERN = /\\\\[^\\/\s]+\\[^\\/\s]+(?:\\[^\\/\s]+)*\.[A-Za-z0-9]{1,8}/g
const POSIX_FILE_PATTERN = /(?:^|(?<=[\s，。；：、！？（）【】《]))\/[^\s"'`<>|?*，。；：、！？（）【】《》]*\.[A-Za-z0-9]{1,8}/g
const POSIX_PATH_PATTERN = /(?:^|(?<=[\s，。；：、！？（）【】《]))\/[^\s"'`<>|?*，。；：、！？（）【】《》]+(?=$|[\s，。；：、！？（）【】《》])/g
const RELATIVE_FILE_PATTERN = /(?:^|(?<=[\s，。；：、！？（）【】《]))(?:\.{1,2}[\\/])?(?:[A-Za-z0-9_.\-\u4e00-\u9fff]+[\\/])+[A-Za-z0-9_.\-\u4e00-\u9fff]+\.[A-Za-z0-9]{1,8}/g
const RELATIVE_DIRECTORY_PATTERN = /(?:^|(?<=[\s，。；：、！？（）【】《]))\.{1,2}[\\/][^\s"'`<>|?*，。；：、！？（）【】《》]+(?=$|[\s，。；：、！？（）【】《》])/g

/**
 * Text after removing exempt URLs/file paths. Whitespace is ignored when
 * counting so whitespace cannot be used to pad a short message or to sneak
 * prose past the limit.
 */
export function styleAccountableText(value) {
  let text = String(value ?? '')
  text = text.replace(URL_PATTERN, ' ')
  text = text.replace(QUOTED_PATH_PATTERN, ' ')
  // Longer absolute/drive forms first; relative-with-extension before the
  // permissive directory forms.
  text = text.replace(WINDOWS_FILE_PATTERN, ' ')
  text = text.replace(UNC_FILE_PATTERN, ' ')
  text = text.replace(WINDOWS_DIRECTORY_PATTERN, ' ')
  text = text.replace(POSIX_FILE_PATTERN, ' ')
  text = text.replace(POSIX_PATH_PATTERN, ' ')
  text = text.replace(RELATIVE_FILE_PATTERN, ' ')
  text = text.replace(RELATIVE_DIRECTORY_PATTERN, ' ')
  return text.replace(/\s+/gu, '')
}

export function countQqStyleChars(value) {
  return Array.from(styleAccountableText(value)).length
}

function buildError(code, message) {
  return new QqStyleGateError(code, message)
}

/**
 * Validate one outgoing text before any receipt is written or OneBot is
 * called. `allowLong` only waives the per-message length cap; it does not
 * waive the consecutive-text cap.
 *
 * @param {{ text: string, allowLong?: boolean, priorTextCount?: number,
 *   maxChars?: number, maxConsecutiveText?: number }} input
 * @returns {{ chars: number, allowLong: boolean, priorTextCount: number }}
 */
export function assertQqStyleSendAllowed(input = {}) {
  const text = typeof input.text === 'string' ? input.text : ''
  if (text.trim().length === 0) return { chars: 0, allowLong: input.allowLong === true, priorTextCount: input.priorTextCount ?? 0 }
  const maxChars = Number.isSafeInteger(input.maxChars) && input.maxChars > 0 ? input.maxChars : QQ_STYLE_MAX_CHARS
  const maxConsecutive = Number.isSafeInteger(input.maxConsecutiveText) && input.maxConsecutiveText > 0
    ? input.maxConsecutiveText
    : QQ_STYLE_MAX_CONSECUTIVE_TEXT
  const prior = Number.isSafeInteger(input.priorTextCount) && input.priorTextCount > 0 ? input.priorTextCount : 0
  const allowLong = input.allowLong === true
  if (prior >= maxConsecutive) {
    throw buildError(
      QQ_STYLE_TOO_MANY,
      `同一聊天已连续发了 ${maxConsecutive} 条文字，先收嘴等对方回复再发；纯表情包可以单独发。`,
    )
  }
  const chars = countQqStyleChars(text)
  if (!allowLong && chars > maxChars) {
    throw buildError(
      QQ_STYLE_TOO_LONG,
      `这条文字 ${chars} 字，超过 ${maxChars} 字上限；请拆成最多 ${maxConsecutive} 条短句再发（URL 和文件路径不计长度）。`,
    )
  }
  return { chars, allowLong, priorTextCount: prior }
}
