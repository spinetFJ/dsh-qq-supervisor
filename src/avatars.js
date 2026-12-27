/**
 * QQ avatar helpers: target validation, privilege rules, URL construction and
 * sender identity extraction from the plugin's own QQ message envelopes.
 *
 * Avatars are public images, but bulk or arbitrary lookups still expose social
 * relationships. The runtime therefore limits arbitrary lookups to the owner
 * and lets other QQ users fetch only their own avatar or the bot's public one.
 */

import { OWNER_QQ } from './owner.js'

/** Sizes accepted by the qlogo avatar endpoint. */
export const AVATAR_SIZES = Object.freeze([40, 100, 140, 640])
export const DEFAULT_AVATAR_SIZE = 640

const QQ_PATTERN = /^[1-9]\d{4,11}$/
const SENDER_PATTERN = /<qq-message\b[^>]*\bsender_id="([^"]+)"[^>]*>/g

/** @param {string} code @param {string} message */
function avatarError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * Validate and normalize a QQ account number. Accepts a string, a safe integer,
 * an optional leading "@" or "qq:" spelling, and strips surrounding whitespace.
 * @param {unknown} value
 * @param {string} [label]
 */
export function normalizeAvatarQQ(value, label = 'qq') {
  let text
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${label} must be a valid QQ number`)
    text = String(value)
  } else if (typeof value === 'string') {
    text = value.trim().replace(/^(?:qq:|@)/i, '')
  } else {
    throw new Error(`${label} must be a QQ number`)
  }
  if (!QQ_PATTERN.test(text)) throw new Error(`${label} must be a 5–12 digit QQ number`)
  return text
}

/** @param {unknown} value */
export function normalizeAvatarSize(value) {
  const numeric = value === undefined || value === null || value === '' ? DEFAULT_AVATAR_SIZE : Number(value)
  if (!Number.isSafeInteger(numeric) || !AVATAR_SIZES.includes(numeric)) {
    throw new Error(`size must be one of ${AVATAR_SIZES.join(', ')}`)
  }
  return numeric
}

/** @param {string} qq @param {number} size */
export function avatarUrl(qq, size = DEFAULT_AVATAR_SIZE) {
  const target = normalizeAvatarQQ(qq)
  const numericSize = normalizeAvatarSize(size)
  return `https://q1.qlogo.cn/g?b=qq&nk=${encodeURIComponent(target)}&s=${numericSize}`
}

/**
 * Extract distinct sender ids from plugin-authored QQ envelopes. Message text
 * inside an envelope is XML-escaped, so literal tag-like text from QQ cannot
 * masquerade as another sender.
 * @param {unknown} text
 * @returns {string[]}
 */
export function avatarSenderIds(text) {
  if (typeof text !== 'string' || text.length === 0) return []
  const seen = new Set()
  for (const match of text.matchAll(SENDER_PATTERN)) {
    const sender = String(match[1] ?? '').trim()
    if (QQ_PATTERN.test(sender)) seen.add(sender)
  }
  return [...seen]
}

/**
 * Resolve the avatar target and enforce the current-request permission rule.
 *
 * - Omitted target: the bot's currently signed-in QQ account (public).
 * - The bot's own avatar is always allowed.
 * - The owner may inspect any QQ only when every sender in the current
 *   delivered QQ envelope is the owner.
 * - Any other QQ user may inspect only their own account (and only when the
 *   current envelope identifies them as the sole sender).
 * - A multi-sender digest or a non-QQ prompt cannot authorize arbitrary
 *   lookups; those are rejected conservatively.
 *
 * @param {{ requested?: unknown, selfId?: string | undefined, requestText?: string | undefined }} input
 * @returns {{ qq: string, selection: 'self' | 'requested', authorizedBy: 'self' | 'owner' | 'requester-self' }}
 */
export function resolveAvatarTarget(input) {
  let selfQQ
  if (typeof input?.selfId === 'string' && input.selfId.trim().length > 0) {
    try { selfQQ = normalizeAvatarQQ(input.selfId, 'signed-in QQ') } catch { selfQQ = undefined }
  }
  if (input?.requested === undefined || input?.requested === null) {
    if (selfQQ === undefined) throw new Error('OneBot is not logged in, so the current QQ account is unknown; pass qq explicitly')
    return { qq: selfQQ, selection: 'self', authorizedBy: 'self' }
  }
  const qq = normalizeAvatarQQ(input.requested)
  if (selfQQ !== undefined && qq === selfQQ) return { qq, selection: 'requested', authorizedBy: 'self' }

  const senders = avatarSenderIds(input.requestText)
  if (senders.length > 0 && senders.every(sender => sender === OWNER_QQ)) {
    return { qq, selection: 'requested', authorizedBy: 'owner' }
  }
  if (senders.length === 1 && senders[0] === qq) {
    return { qq, selection: 'requested', authorizedBy: 'requester-self' }
  }
  throw avatarError(
    'AVATAR_FORBIDDEN',
    `permission denied: only the owner (QQ ${OWNER_QQ}) can inspect arbitrary QQ avatars; other QQ users may only inspect their own avatar or the bot's own avatar`,
  )
}
