/**
 * Normalize a OneBot 11 message (or a group-upload / notify-poke notice) into
 * the supervisor's inbound record. This module is pure and deliberately
 * ignores malformed or unrelated events. Image/file segments become
 * attachment descriptors with stable ids; the runtime persists their raw
 * download metadata separately.
 */

import { createHash } from 'node:crypto'
import { renderOneBotMessage } from './segments.js'
import { chatKeyOfEvent } from '../lib/keys.js'
import { epochMs } from '../lib/text.js'

/**
 * @typedef {{
 *   chatKey: string,
 *   chatName?: string,
 *   senderId: string,
 *   senderName: string,
 *   messageId: string,
 *   timeMs: number,
 *   text: string,
 *   addressed: boolean,
 *   replyTo?: string,
 *   replyExcerpt?: string,
 *   attachments?: {
 *     id: string, kind: 'image'|'file', name?: string, file?: string,
 *     fileId?: string, url?: string, size?: number, busid?: string,
 *   }[],
 * }} InboundRecord
 */

/**
 * Convert NapCat's group_upload notice into a synthetic group message event
 * with a file segment. The rest of the normalizer can then treat uploads like
 * file messages: they get a stable id, enter the group buffer and expose the
 * attachment for later download.
 *
 * @param {any} event
 * @returns {Record<string, any> | null}
 */
function uploadNoticeAsMessage(event) {
  if (event.notice_type !== 'group_upload' || event.group_id === undefined || event.group_id === null) return null
  const file = event.file !== null && typeof event.file === 'object' ? event.file : null
  if (file === null) return null
  const fileId = file.id ?? file.file_id ?? file.fileId
  const name = file.name ?? file.file_name
  const fileIdText = fileId === undefined || fileId === null || String(fileId).length === 0 ? undefined : String(fileId)
  const nameText = typeof name === 'string' && name.trim().length > 0 ? name.trim() : undefined
  if (fileIdText === undefined && nameText === undefined) return null
  const uploadKey = fileIdText ?? `${nameText ?? 'file'}:${file.size ?? ''}`
  return {
    post_type: 'message',
    message_type: 'group',
    group_id: event.group_id,
    ...(event.group_name === undefined ? {} : { group_name: event.group_name }),
    user_id: event.user_id,
    message_id: `upload-${uploadKey}`,
    time: event.time,
    message: [{
      type: 'file',
      data: {
        file: fileIdText ?? nameText,
        ...(nameText === undefined ? {} : { name: nameText }),
        ...(fileIdText === undefined ? {} : { file_id: fileIdText }),
        ...(file.size === undefined || file.size === null ? {} : { file_size: file.size }),
        ...(file.busid === undefined || file.busid === null ? {} : { busid: file.busid }),
      },
    }],
    sender: event.sender !== null && typeof event.sender === 'object' ? event.sender : {},
  }
}

/** @param {unknown} value */
function noticeId(value) {
  const text = typeof value === 'number'
    ? Number.isSafeInteger(value) && value > 0 ? String(value) : ''
    : typeof value === 'string' ? value.trim() : ''
  return /^[1-9]\d*$/.test(text) ? text : ''
}

/** @param {any} event @param {string} senderId */
function pokeSenderName(event, senderId) {
  const sender = event.sender !== null && typeof event.sender === 'object' ? event.sender : {}
  for (const candidate of [sender.card, sender.nickname, event.card, event.nickname]) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim()
  }
  return senderId
}

const POKE_ACTION_MAX_CHARS = 120
const POKE_DEFAULT_TEXTS = new Set([
  '戳了戳', '戳了戳你', '戳了戳我', '戳一戳', '戳一戳你', '戳一戳我',
  '拍了拍', '拍了拍你', '拍了拍我', '拍一拍', '拍一拍你', '拍一拍我',
])

/**
 * Pull the custom QQ poke wording out of NapCat's raw_info items. QQ sends
 * the gray-tip items as an array like
 *   [{type:'qq', uid}, {type:'img'}, {type:'nor', txt:'揉了揉'},
 *    {type:'qq', uid}, {type:'nor', txt:'的尾巴'}]
 * The second `qq` item is the target placeholder: NapCat normally leaves its
 * `nm` empty, so the picture text otherwise loses the target nickname ("揉了揉
 * 的尾巴"). Insert `selfName` there (or the item's own non-empty `nm`), but
 * ignore a leading actor placeholder. Some versions put `action` / `suffix`
 * fields there, and a protocol bridge may pass raw_info as a JSON string. Only
 * the short display text is extracted; the original uid/image URLs are not
 * retained or returned to the model.
 *
 * @param {unknown} rawInfo
 * @param {{ selfName?: string }} [options]
 * @returns {string | undefined}
 */
export function extractPokeActionText(rawInfo, options = {}) {
  let value = rawInfo
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length === 0 || trimmed.startsWith('<')) return undefined
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        value = JSON.parse(trimmed)
      } catch {
        return undefined
      }
    } else {
      value = trimmed
    }
  }
  let items
  if (Array.isArray(value)) items = value
  else if (value !== null && typeof value === 'object') {
    items = Array.isArray(value.items) ? value.items : [value]
  } else if (typeof value === 'string') items = [value]
  else return undefined

  const selfName = typeof options?.selfName === 'string' && options.selfName.trim().length > 0
    ? options.selfName.trim()
    : '你'
  const rawPieces = []
  const displayPieces = []
  let seenText = false
  for (const item of items) {
    if (typeof item === 'string') {
      if (item.trim().length > 0) {
        rawPieces.push(item.trim())
        displayPieces.push(item.trim())
        seenText = true
      }
      continue
    }
    if (item === null || typeof item !== 'object') continue
    const textParts = []
    for (const field of ['txt', 'action', 'suffix']) {
      const part = item[field]
      if (typeof part === 'string' && part.trim().length > 0) textParts.push(part.trim())
    }
    if (textParts.length > 0) {
      rawPieces.push(...textParts)
      displayPieces.push(...textParts)
      seenText = true
      continue
    }
    // A leading qq item is the actor avatar; it is not printed in the action
    // sentence. A non-text qq item after the action is the target placeholder.
    if (!seenText) continue
    let placeholderName = ''
    for (const field of ['nm', 'name', 'nickname', 'nick']) {
      const candidate = item[field]
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        placeholderName = candidate.trim()
        break
      }
    }
    if (placeholderName.length > 0) displayPieces.push(placeholderName)
    else if (item.type === 'qq' || typeof item.uid === 'string') displayPieces.push(selfName)
  }
  const clean = value => value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const rawText = clean(rawPieces.join(''))
  if (rawText.length === 0 || POKE_DEFAULT_TEXTS.has(rawText)) return undefined
  const text = clean(displayPieces.join(''))
  const chars = Array.from(text)
  return chars.length <= POKE_ACTION_MAX_CHARS
    ? text
    : `${chars.slice(0, POKE_ACTION_MAX_CHARS).join('')}…`
}

/**
 * Convert a OneBot notify/poke notice into a synthetic, immediately addressed
 * QQ message. Pokes have no message id or message body, so the record gets a
 * deterministic id and a visible placeholder; the normal message envelope
 * then carries sender id/name, chat key, time and addressed=true.
 *
 * NapCat's private poke shape differs from group poke: for private chats
 * `user_id` is the conversation peer and `sender_id` is the actual poker
 * (some implementations omit sender_id). In groups `user_id` is the poker.
 * Only notices whose target_id is the logged-in account are accepted, so an
 * outgoing poke echo (target is the other person) never reaches the model.
 *
 * @param {unknown} event
 * @param {{ selfId: string | number, now?: number, selfName?: string }} options
 * @returns {InboundRecord | null}
 */
export function normalizePokeEvent(event, options) {
  if (event === null || typeof event !== 'object' || Array.isArray(event)) return null
  if (event.post_type !== 'notice' || event.notice_type !== 'notify' || event.sub_type !== 'poke') return null
  const selfId = noticeId(options?.selfId)
  const targetId = noticeId(event.target_id)
  if (selfId.length === 0 || targetId.length === 0 || targetId !== selfId) return null

  const groupId = noticeId(event.group_id)
  const userId = noticeId(event.user_id)
  const senderIdRaw = noticeId(event.sender_id)
  const isGroup = groupId.length > 0
  const senderId = isGroup ? (userId || senderIdRaw) : (senderIdRaw || userId)
  if (senderId.length === 0 || senderId === selfId) return null

  let chatKey
  try {
    // A private poke's user_id is the peer on NapCat; fall back to the poker
    // when an implementation omits user_id or repeats self_id there.
    chatKey = isGroup
      ? chatKeyOfEvent({ message_type: 'group', group_id: groupId })
      : chatKeyOfEvent({
          message_type: 'private',
          user_id: userId.length > 0 && userId !== selfId ? userId : senderId,
        })
  } catch {
    return null
  }

  const timeMs = epochMs(event.time, options.now)
  const messageId = `poke-${createHash('sha1')
    .update(`${chatKey}\u0000${senderId}\u0000${targetId}\u0000${timeMs}`)
    .digest('hex')
    .slice(0, 20)}`
  const groupName = typeof event.group_name === 'string' && event.group_name.trim().length > 0
    ? event.group_name.trim()
    : undefined
  const actionText = extractPokeActionText(event.raw_info, { selfName: options?.selfName })

  return {
    chatKey,
    ...(groupName === undefined ? {} : { chatName: groupName }),
    senderId,
    senderName: pokeSenderName(event, senderId),
    messageId,
    timeMs,
    text: actionText === undefined ? '[戳一戳] 对方戳了戳你' : `[戳一戳] ${actionText}`,
    addressed: true,
  }
}

/**
 * @param {unknown} event
 * @param {{ selfId: string | number, now?: number, includeSelf?: boolean }} options
 * @returns {InboundRecord | null}
 */
export function normalizeMessageEvent(event, options) {
  if (event === null || typeof event !== 'object' || Array.isArray(event)) return null
  if (event.post_type === 'notice') {
    if (event.notice_type === 'notify' && event.sub_type === 'poke') {
      return normalizePokeEvent(event, options)
    }
    if (event.notice_type !== 'group_upload') return null
    const converted = uploadNoticeAsMessage(event)
    return converted === null ? null : normalizeMessageEvent(converted, options)
  }
  if (event.post_type !== 'message') return null
  if (event.message_type !== 'private' && event.message_type !== 'group') return null
  const selfId = String(options.selfId)
  const senderId = event.user_id === undefined || event.user_id === null ? '' : String(event.user_id)
  if (senderId.length === 0 || (options.includeSelf !== true && senderId === selfId)) return null
  if (event.message_type === 'group' && (event.group_id === undefined || event.group_id === null)) return null

  let chatKey
  try {
    chatKey = chatKeyOfEvent(event)
  } catch {
    return null
  }

  const rendered = renderOneBotMessage(event.message, { selfId })
  const timeMs = epochMs(event.time, options.now)
  let messageId = event.message_id === undefined || event.message_id === null ? '' : String(event.message_id)
  if (messageId.length === 0) {
    messageId = `local-${createHash('sha1')
      .update(`${chatKey}\u0000${senderId}\u0000${timeMs}\u0000${JSON.stringify(event.message ?? '')}`)
      .digest('hex')
      .slice(0, 20)}`
  }

  const sender = event.sender !== null && typeof event.sender === 'object' ? event.sender : {}
  const card = typeof sender.card === 'string' ? sender.card.trim() : ''
  const nickname = typeof sender.nickname === 'string' ? sender.nickname.trim() : ''
  const senderName = card || nickname || senderId
  const groupName = typeof event.group_name === 'string' && event.group_name.trim().length > 0
    ? event.group_name.trim()
    : undefined
  const addressed = event.message_type === 'private' || rendered.addressed
  const rawAttachments = Array.isArray(rendered.attachments) ? rendered.attachments : []
  const attachments = rawAttachments.map((attachment, index) => ({
    ...attachment,
    id: `att-${createHash('sha1')
      .update(`${chatKey}\u0000${messageId}\u0000${index}`)
      .digest('hex')
      .slice(0, 16)}`,
  }))
  // Some protocol implementations emit empty message events, including echoes
  // after upload_private_file / upload_group_file. With neither visible text
  // nor an attachment there is nothing from a user to archive or wake for.
  // (Image/file-only posts already render a placeholder and keep attachments.)
  if (rendered.text.trim().length === 0 && attachments.length === 0) return null

  return {
    chatKey,
    ...(groupName === undefined ? {} : { chatName: groupName }),
    senderId,
    senderName,
    messageId,
    timeMs,
    text: rendered.text,
    addressed,
    ...(rendered.replyTo === undefined ? {} : { replyTo: rendered.replyTo }),
    ...(attachments.length === 0 ? {} : { attachments }),
  }
}
