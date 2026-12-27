/**
 * QQ message-reaction helpers. Reactions arrive in two different shapes:
 * get_msg returns an aggregate `emoji_likes_list` (ids, type, count) with no
 * actors, while NapCat's group reaction notice and the `get_emoji_likes`
 * extension identify actors. These helpers only normalize display data; they
 * never call OneBot.
 */

import { QQ_FACE_NAMES } from './qq-face-names.js'

/** @param {unknown} emojiId @param {unknown} emojiType */
export function normalizeReactionEmojiType(emojiId, emojiType) {
  const explicit = typeof emojiType === 'number' || typeof emojiType === 'string'
    ? String(emojiType).trim()
    : ''
  if (explicit.length > 0) return explicit
  const id = String(emojiId ?? '').trim()
  // NapCat's own set_msg_emoji_like rule: long ids are Unicode codepoints.
  return id.length > 3 ? '2' : '1'
}

/** @param {unknown} emojiId @param {unknown} emojiType */
export function reactionEmojiLabel(emojiId, emojiType) {
  const id = String(emojiId ?? '').trim()
  const type = normalizeReactionEmojiType(id, emojiType)
  if (type === '1') {
    return QQ_FACE_NAMES[id] ?? `QQ表情 ${id}`
  }
  if (type === '2') {
    const codePoint = Number(id)
    if (Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff) {
      try {
        return String.fromCodePoint(codePoint)
      } catch { /* fall through to the numeric label */ }
    }
    return `Unicode表情 ${id}`
  }
  return `表情 ${id}`
}

/** @param {unknown} value */
function positiveCount(value) {
  const count = Number(value)
  return Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0
}

/**
 * Normalize a NapCat get_msg `emoji_likes_list`.
 * @param {unknown} list
 */
export function normalizeReactionSnapshot(list) {
  const rows = new Map()
  for (const entry of Array.isArray(list) ? list : []) {
    if (entry === null || typeof entry !== 'object') continue
    const emojiId = String(entry.emoji_id ?? entry.emojiId ?? '').trim()
    const count = positiveCount(entry.likes_cnt ?? entry.likesCnt ?? entry.count)
    if (emojiId.length === 0 || count === 0) continue
    const emojiType = normalizeReactionEmojiType(emojiId, entry.emoji_type ?? entry.emojiType)
    const key = `${emojiType}:${emojiId}`
    const existing = rows.get(key)
    rows.set(key, {
      emojiId,
      emojiType,
      emoji: reactionEmojiLabel(emojiId, emojiType),
      count: Math.max(existing?.count ?? 0, count),
      users: existing?.users ?? [],
    })
  }
  return [...rows.values()]
    .map(row => normalizeReaction(row))
    .sort(compareReactions)
}

/** @param {unknown} list */
export function normalizeReactionUsers(list) {
  const rows = new Map()
  for (const entry of Array.isArray(list) ? list : []) {
    if (entry === null || typeof entry !== 'object') continue
    const userId = String(entry.user_id ?? entry.userId ?? entry.uin ?? entry.tinyId ?? '').trim()
    if (!/^[1-9]\d*$/.test(userId)) continue
    const rawName = entry.nick_name ?? entry.nickName ?? entry.nickname ?? entry.name ?? ''
    const name = typeof rawName === 'string' ? rawName.trim() : ''
    const previous = rows.get(userId)
    rows.set(userId, {
      userId,
      ...(name.length > 0 ? { name } : previous?.name !== undefined ? { name: previous.name } : {}),
    })
  }
  return [...rows.values()].sort((a, b) => a.userId.localeCompare(b.userId))
}

/** @param {any} reaction */
function normalizeReaction(reaction) {
  const emojiId = String(reaction?.emojiId ?? reaction?.emoji_id ?? '').trim()
  const emojiType = normalizeReactionEmojiType(emojiId, reaction?.emojiType ?? reaction?.emoji_type)
  const count = positiveCount(reaction?.count ?? reaction?.likes_cnt)
  const users = normalizeReactionUsers(reaction?.users).slice(0, count)
  return {
    emojiId,
    emojiType,
    emoji: reactionEmojiLabel(emojiId, emojiType),
    count,
    ...(users.length > 0 ? { users } : {}),
  }
}

/** @param {any[]} a @param {any[]} b */
function compareReactions(a, b) {
  return a.emojiType.localeCompare(b.emojiType)
    || a.emojiId.localeCompare(b.emojiId, undefined, { numeric: true })
}

/**
 * Return a canonical snapshot array. Unknown/invalid rows are dropped.
 * @param {unknown} list
 */
export function normalizeStoredReactions(list) {
  const byKey = new Map()
  for (const entry of Array.isArray(list) ? list : []) {
    if (entry === null || typeof entry !== 'object') continue
    const normalized = normalizeReaction(entry)
    if (normalized.emojiId.length === 0 || normalized.count === 0) continue
    byKey.set(`${normalized.emojiType}:${normalized.emojiId}`, normalized)
  }
  return [...byKey.values()].sort(compareReactions)
}

/** @param {unknown} list */
export function sameReactionSnapshot(list, other) {
  return JSON.stringify(normalizeStoredReactions(list)) === JSON.stringify(normalizeStoredReactions(other))
}

/**
 * Carry previously-known actors forward when a fresh aggregate count arrives
 * without a complete actor list. A count decrease trims the unknown tail.
 * @param {any[]} previous
 * @param {any[]} incoming
 */
export function mergeKnownReactionUsers(previous, incoming) {
  const prior = new Map(normalizeStoredReactions(previous).map(row => [`${row.emojiType}:${row.emojiId}`, row]))
  return normalizeStoredReactions(incoming).map(row => {
    const oldUsers = prior.get(`${row.emojiType}:${row.emojiId}`)?.users ?? []
    const seen = new Set()
    const users = []
    for (const user of [...(row.users ?? []), ...oldUsers]) {
      if (seen.has(user.userId) || users.length >= row.count) continue
      seen.add(user.userId)
      users.push(user)
    }
    return {
      ...row,
      ...(users.length > 0 ? { users } : {}),
    }
  })
}

/**
 * Reverse QQ face map: display name -> id. A few names exist both as a classic
 * face and a newer animated variant (微笑=14/452 etc.); prefer the lowest id,
 * which is the classic face people mean. Callers can pass an explicit numeric
 * emoji_id to pick a variant.
 */
export const QQ_FACE_NAME_TO_ID = Object.freeze((() => {
  const map = {}
  for (const [id, name] of Object.entries(QQ_FACE_NAMES)) {
    if (map[name] === undefined || Number(id) < Number(map[name])) map[name] = id
  }
  return map
})())

/**
 * Resolve a react `emoji` argument into a concrete emoji id/type/label. Accepts
 * a QQ face name (爱心/赞/微笑, optional leading "/"), a numeric emoji_id
 * (66/76/128514), or a single Unicode emoji character (😂/👍). Throws a helpful
 * error for anything else so the supervisor never has to guess an id.
 *
 * @param {unknown} input
 * @returns {{ emojiId: string, emojiType: string, emoji: string }}
 */
export function resolveReactionEmoji(input) {
  const raw = typeof input === 'string'
    ? input.trim()
    : typeof input === 'number' && Number.isFinite(input) ? String(input) : ''
  if (raw.length === 0) {
    throw new Error('emoji is required: a QQ face name (爱心/赞/微笑), a numeric emoji_id (66/76), or a Unicode emoji (😂)')
  }
  const name = raw.replace(/^\//, '')
  if (QQ_FACE_NAME_TO_ID[name] !== undefined) {
    return { emojiId: QQ_FACE_NAME_TO_ID[name], emojiType: '1', emoji: name }
  }
  if (/^\d+$/.test(raw)) {
    const emojiType = raw.length > 3 ? '2' : '1'
    return { emojiId: raw, emojiType, emoji: reactionEmojiLabel(raw, emojiType) }
  }
  const first = Array.from(raw)[0]
  const cp = first.codePointAt(0)
  const isCjk = (cp >= 0x4e00 && cp <= 0x9fff)
    || (cp >= 0x3000 && cp <= 0x303f)
    || (cp >= 0xff00 && cp <= 0xffef)
  if (cp >= 0x2000 && !isCjk) {
    return { emojiId: String(cp), emojiType: '2', emoji: first }
  }
  throw new Error(`unknown emoji "${raw}": use a QQ face name (爱心/赞/微笑/OK/握手), a numeric emoji_id (66=爱心, 76=赞), or a Unicode emoji (😂/👍)`)
}
