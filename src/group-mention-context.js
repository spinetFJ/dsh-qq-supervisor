/**
 * Recent same-group context for an @ mention wake.
 *
 * Group messages that did not mention the bot wait in the digest buffer. When
 * an @ arrives, the most recent few of those same-group messages are folded
 * into that wake in the owner's requested chat-like format:
 *
 *   有人@你
 *   小明：前一条
 *   小红：再一条
 *   @铃：这次 @ 的内容
 *
 * 群戳一戳复用同一未读折叠，正文用 poke 措辞（标题"有人戳了戳你"，当前行
 * 原样保留 [戳一戳] 文本，前文行与 @ 相同）。
 *
 * Only messages still waiting in the buffer are eligible. A message already
 * sent in a digest, an earlier mention, or another wake is no longer in the
 * buffer, so it is never shown twice. Selected messages are removed from the
 * buffer so the next digest does not repeat them either.
 */

/** Maximum preceding messages added to one group mention wake. */
export const GROUP_MENTION_CONTEXT_LIMIT = 5

/** Only messages this recent relative to the mention are included. */
export const GROUP_MENTION_CONTEXT_MAX_AGE_MS = 10 * 60_000

/**
 * Pick the newest un-delivered messages from one group for a mention wake.
 * The input array is not mutated; the caller replaces its buffer with
 * `remaining`.
 *
 * @param {any[]} items
 * @param {{ chatKey: string, referenceMs: number, limit?: number, maxAgeMs?: number,
 *   excludeMessageId?: string }} options
 * @returns {{ preceding: any[], remaining: any[] }}
 */
export function takeGroupMentionContext(items, options = {}) {
  const source = Array.isArray(items) ? items : []
  const limit = Number.isInteger(options.limit) && options.limit > 0
    ? Math.min(options.limit, 20)
    : GROUP_MENTION_CONTEXT_LIMIT
  const maxAgeMs = Number.isFinite(options.maxAgeMs) && options.maxAgeMs >= 0
    ? options.maxAgeMs
    : GROUP_MENTION_CONTEXT_MAX_AGE_MS
  const chatKey = typeof options.chatKey === 'string' ? options.chatKey : ''
  const referenceMs = Number.isFinite(options.referenceMs) ? options.referenceMs : Date.now()
  const pickedIndices = new Set()
  const pickedIds = new Set()
  const picked = []
  if (chatKey.length > 0) {
    for (let index = source.length - 1; index >= 0 && picked.length < limit; index -= 1) {
      const item = source[index]
      if (item === null || typeof item !== 'object') continue
      if (item.chatKey !== chatKey) continue
      if (item.addressed === true) continue
      if (options.excludeMessageId !== undefined && String(item.messageId ?? '') === String(options.excludeMessageId)) continue
      const id = item.messageId === undefined || item.messageId === null ? undefined : String(item.messageId)
      if (id !== undefined && pickedIds.has(id)) continue
      const timeMs = Number(item.timeMs)
      if (!Number.isFinite(timeMs) || referenceMs - timeMs > maxAgeMs) continue
      picked.push(item)
      pickedIndices.add(index)
      if (id !== undefined) pickedIds.add(id)
    }
  }
  const preceding = []
  for (let index = 0; index < source.length; index += 1) {
    if (pickedIndices.has(index)) preceding.push(source[index])
  }
  return {
    preceding,
    remaining: source.filter((_, index) => !pickedIndices.has(index)),
  }
}

/** @param {any} record */
function senderLabel(record) {
  const name = record?.senderName
  if (typeof name === 'string' && name.trim().length > 0) return name.replace(/\s+/g, ' ').trim()
  return String(record?.senderId ?? '未知')
}

/** @param {string} text @param {string} selfId @param {string} selfName */
function stripLeadingSelfMention(text, selfId, selfName) {
  let value = String(text ?? '').trim()
  const tokens = []
  if (selfId.length > 0) tokens.push(`@${selfId}`)
  if (selfName.length > 0) tokens.push(`@${selfName}`)
  for (const token of tokens) {
    if (value === token) return ''
    if (value.startsWith(token)) {
      value = value.slice(token.length).replace(/^[\s:：]+/, '').trim()
      return value
    }
  }
  return value
}

/**
 * Build the raw, still-untrusted body text for a group mention or poke wake.
 * `buildMessageEnvelope` escapes the returned body as one text block.
 *
 * `options.trigger` selects the wording: `'mention'` (default) keeps the
 * `有人@你` / `@铃：…` format and strips a leading self mention; `'poke'`
 * uses the `有人戳了戳你` header, keeps the current `record.text` (the
 * `[戳一戳] …` placeholder or custom action wording) verbatim without
 * stripping or adding an `@` prefix. Preceding lines are identical in both
 * modes.
 *
 * @param {any} record current addressed message
 * @param {any[]} preceding previous un-delivered same-group messages
 * @param {{ selfId?: string | number, selfName?: string, trigger?: 'mention' | 'poke' }} [options]
 * @returns {string}
 */
export function buildGroupMentionBody(record, preceding = [], options = {}) {
  const selfId = options.selfId === undefined || options.selfId === null ? '' : String(options.selfId).trim()
  const selfName = typeof options.selfName === 'string' ? options.selfName.trim() : ''
  const selfLabel = selfName || selfId || '你'
  const isPoke = options.trigger === 'poke'
  const lines = [isPoke ? '有人戳了戳你' : '有人@你']
  for (const item of Array.isArray(preceding) ? preceding : []) {
    lines.push(`${senderLabel(item)}：${String(item?.text ?? '')}`)
  }
  const raw = String(record?.text ?? '')
  if (isPoke) {
    lines.push(raw)
  } else {
    const current = stripLeadingSelfMention(raw, selfId, selfName)
    lines.push(`@${selfLabel}：${current.length > 0 ? current : raw}`)
  }
  return lines.join('\n')
}
