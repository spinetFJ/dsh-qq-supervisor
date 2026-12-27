/**
 * QQ id parsing helpers shared by the runtime core and the group-admin
 * service. Pure functions, no host dependencies. Moved verbatim out of
 * runtime.js during the service extraction; behaviour must not change.
 */

/** @param {unknown} value */
export function positiveNumericId(value) {
  const text = typeof value === 'number' && Number.isSafeInteger(value)
    ? String(value)
    : typeof value === 'string' ? value.trim() : ''
  return /^[1-9]\d*$/.test(text) ? text : undefined
}

/** @param {unknown} value */
export function recallMessageId(value) {
  const messageId = typeof value === 'number' && Number.isFinite(value)
    ? String(value)
    : typeof value === 'string' ? value.trim() : ''
  if (messageId.length === 0 || messageId.length > 128 || /[\u0000-\u001f\u007f]/.test(messageId)) {
    throw new Error('message_id is required')
  }
  return messageId
}

/** @param {unknown} value */
export function groupInviteFlag(value) {
  const text = typeof value === 'number' && Number.isFinite(value)
    ? String(value)
    : typeof value === 'string' ? value.trim() : ''
  if (text.length === 0) throw new Error('flag is required (the invite msgseq or pending-request flag)')
  if (text.length > 1024 || /[\u0000-\u001f\u007f]/.test(text)) throw new Error('flag is invalid')
  return text
}

/** QQ message/forward ids are opaque: keep exact strings (64-bit ids lose precision as JS numbers). */
export function opaqueQqId(value, label) {
  let text
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`${label} must be passed as an exact string (not a large JS number)`)
    }
    text = String(value)
  } else if (typeof value === 'string') {
    text = value.trim()
  } else {
    throw new Error(`${label} must be a non-empty string`)
  }
  if (text.length === 0 || text.length > 200 || /[\u0000-\u001f\u007f]/.test(text)) {
    throw new Error(`${label} is invalid`)
  }
  return text
}