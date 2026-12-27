/**
 * Parse QQ group-invite JSON/XML cards and describe automatic acceptance.
 *
 * A qun.invite card carries the OneBot set_group_add_request flag in its
 * mqqapi jump URL as `msgseq`; the target group is `groupcode`. The parser is
 * deliberately limited to structured card segments, never plain user text,
 * so a text message that merely contains an invite-looking URL is not treated
 * as a card.
 */

import { avatarSenderIds } from './avatars.js'
import { normalizeSegments } from './onebot/segments.js'
import { OWNER_QQ } from './owner.js'

const MAX_SCAN_DEPTH = 12
const MAX_CARD_TEXT = 2_000_000

function nonEmpty(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text.length > 0 ? text : undefined
}

function decodeCardText(value) {
  return value
    .replace(/\\\//g, '/')
    .replace(/\\u0026/gi, '&')
    .replace(/&amp;/g, '&')
}

/** @param {string} text */
function inviteUrlsIn(text) {
  const normalized = decodeCardText(text)
  const urls = []
  for (const match of normalized.matchAll(/mqqapi:\/\/[^\s"'<>\\]+/gi)) {
    const url = match[0].replace(/[)\],;.]+$/, '')
    if (/group\/invite_join/i.test(url)) urls.push(url)
  }
  return urls
}

/**
 * @param {string} raw
 * @returns {{ groupId: string, flag: string, groupName?: string, jumpUrl: string } | null}
 */
export function parseGroupInviteUrl(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) return null
  const jumpUrl = decodeCardText(raw.trim())
  let parsed
  try {
    parsed = new URL(jumpUrl)
  } catch {
    return null
  }
  if (parsed.protocol !== 'mqqapi:' || !/^\/invite_join\/?$/i.test(parsed.pathname)) return null
  if (parsed.hostname.toLowerCase() !== 'group') return null
  const params = parsed.searchParams
  const groupId = nonEmpty(params.get('groupcode') ?? params.get('groupCode') ?? params.get('group_code'))
  const flag = nonEmpty(params.get('msgseq') ?? params.get('msg_seq') ?? params.get('msgSeq') ?? params.get('flag'))
  if (groupId === undefined || !/^[1-9]\d*$/.test(groupId)) return null
  if (flag === undefined || flag.length > 1024 || /[\u0000-\u001f\u007f]/.test(flag)) return null
  const groupName = nonEmpty(params.get('groupname') ?? params.get('groupName') ?? params.get('group_name'))
  return {
    groupId,
    flag,
    ...(groupName === undefined ? {} : { groupName }),
    jumpUrl,
  }
}

function scanCardValue(value, state, depth, seen) {
  if (depth > MAX_SCAN_DEPTH) return
  if (typeof value === 'string') {
    if (value.length > MAX_CARD_TEXT) return
    for (const url of inviteUrlsIn(value)) state.urls.push(url)
    const trimmed = value.trim()
    if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && trimmed.length <= MAX_CARD_TEXT) {
      try {
        scanCardValue(JSON.parse(trimmed), state, depth + 1, seen)
      } catch { /* not nested JSON; the string scan above is enough */ }
    }
    return
  }
  if (value === null || typeof value !== 'object') return
  if (seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) scanCardValue(item, state, depth + 1, seen)
    return
  }
  for (const child of Object.values(value)) scanCardValue(child, state, depth + 1, seen)
}

/**
 * Extract a group-invite target from structured OneBot json/xml (or ark)
 * message segments. Ordinary text segments are intentionally ignored.
 *
 * @param {any} event
 * @returns {{ groupId: string, flag: string, groupName?: string, jumpUrl: string } | null}
 */
export function parseGroupInviteCard(event) {
  if (event === null || typeof event !== 'object' || event.post_type !== 'message') return null
  const segments = normalizeSegments(event.message)
  const state = { urls: [] }
  const seen = new WeakSet()
  for (const segment of segments) {
    if (segment.type !== 'json' && segment.type !== 'xml' && segment.type !== 'ark') continue
    const data = segment.data !== null && typeof segment.data === 'object' ? segment.data : {}
    let raw
    if (segment.type === 'json') raw = data.data ?? data.content ?? data.json ?? data
    else if (segment.type === 'xml') raw = data.data ?? data.xml ?? data.content
    else raw = data
    scanCardValue(raw, state, 0, seen)
  }
  for (const url of state.urls) {
    const parsed = parseGroupInviteUrl(url)
    if (parsed !== null) return parsed
  }
  return null
}

/**
 * True only for a direct QQ envelope from the owner: owner private or an
 * owner-only addressed message. A buffered owner-only group digest and any
 * non-QQ notice do not authorize a state-changing invitation acceptance.
 * @param {unknown} requestText
 */
export function isOwnerDirectQqRequest(requestText) {
  if (typeof requestText !== 'string') return false
  const senders = avatarSenderIds(requestText)
  if (!(senders.length > 0 && senders.every(sender => sender === OWNER_QQ))) return false
  if (/<qq-digest\b/i.test(requestText)) return false
  return /<qq-message\b[^>]*\baddressed="true"[^>]*>/i.test(requestText)
}

function groupLabel(invite, result) {
  const rawName = result?.group?.groupName ?? invite?.groupName
  const name = typeof rawName === 'string' ? rawName.replace(/\s+/g, ' ').trim().slice(0, 80) : ''
  const id = result?.group?.groupId ?? invite?.groupId
  if (name.length > 0 && id !== undefined) return `「${name}」(${id})`
  if (name.length > 0) return `「${name}」`
  return id === undefined ? '' : `(${id})`
}

/** Short, escaped-at-envelope metadata for a parsed invite card. */
export function describeGroupInviteCard(invite) {
  return `[群邀请卡片] 群${groupLabel(invite)}；msgseq/flag=${String(invite?.flag ?? '')}。`
}

/**
 * Text appended to the owner's card message so the supervisor can report the
 * automatic result to the owner without another wakeup.
 * @param {any} invite
 * @param {any} result
 */
export function describeGroupInviteAutoResult(invite, result) {
  const label = groupLabel(invite, result)
  if (result?.status === 'confirmed') {
    if (result.alreadyMember === true) return `[群邀请自动处理] 已经在群${label}中，无需再次接受邀请。`
    if (result.joined === true) return `[群邀请自动处理] 已自动接受群${label}的邀请并加入该群。`
    return `[群邀请自动处理] 已调用接受邀请接口处理群${label}，但暂时无法确认该群已在群列表中；请用 qq_contacts groups 核实。`
  }
  if (result?.status === 'uncertain') {
    return `[群邀请自动处理] 已尝试接受群${label}的邀请，但结果不确定；请先用 qq_contacts groups 核实，不要盲目重试。`
  }
  return `[群邀请自动处理] 自动接受群${label}的邀请失败：${String(result?.error ?? 'unknown error')}`
}
