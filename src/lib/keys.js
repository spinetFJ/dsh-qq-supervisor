/**
 * Chat keys used by the QQ supervisor. A key is the only address the model may
 * use when it sends a QQ message: `private:<uin>` or `group:<gid>`.
 */

/** @typedef {'private' | 'group'} ChatKind */
/** @typedef {{ kind: ChatKind, id: string }} ChatAddress */

/**
 * @param {ChatKind} kind
 * @param {string | number} id
 */
export function chatKey(kind, id) {
  if (kind !== 'private' && kind !== 'group') throw new TypeError(`unsupported chat kind: ${String(kind)}`)
  const value = String(id)
  if (!/^\d+$/.test(value)) throw new TypeError(`invalid QQ id: ${value}`)
  return `${kind}:${value}`
}

/**
 * @param {unknown} key
 * @returns {ChatAddress}
 */
export function parseChatKey(key) {
  if (typeof key !== 'string') throw new TypeError('chat key must be a string')
  const separator = key.indexOf(':')
  if (separator < 0) throw new TypeError(`invalid chat key: ${key}`)
  const kind = key.slice(0, separator)
  const id = key.slice(separator + 1)
  if (kind !== 'private' && kind !== 'group') throw new TypeError(`invalid chat key kind: ${kind}`)
  if (!/^\d+$/.test(id)) throw new TypeError(`invalid QQ id in chat key: ${key}`)
  return { kind, id }
}

/**
 * Derive the chat key of a OneBot 11 message event.
 * @param {{ message_type?: string, user_id?: string | number, group_id?: string | number }} event
 */
export function chatKeyOfEvent(event) {
  if (event.message_type === 'group') return chatKey('group', String(event.group_id))
  if (event.message_type === 'private') return chatKey('private', String(event.user_id))
  throw new TypeError(`unsupported message_type: ${String(event.message_type)}`)
}

/** @param {string} key */
export function isGroupChatKey(key) {
  return key.startsWith('group:')
}
