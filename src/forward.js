/**
 * Pure OneBot merged-forward expansion helpers. NapCat embeds nested forward
 * nodes in a forward segment's `data.content`; those nodes must be walked
 * locally instead of calling get_forward_msg for an inner id (NapCat rejects
 * that with "内层消息，无法获取"). The runtime supplies fetch/image helpers;
 * this module only interprets untrusted message data and never executes it.
 */

import { normalizeSegments, renderOneBotMessage } from './onebot/segments.js'
import { clipUtf8, epochMs } from './lib/text.js'

const MAX_NODE_TEXT_BYTES = 4_000
const DEFAULT_MAX_DEPTH = 8
const DEFAULT_MAX_NODES = 2_000

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function scalar(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  return undefined
}

function firstScalar(values) {
  for (const value of values) {
    const found = scalar(value)
    if (found !== undefined) return found
  }
  return undefined
}

/** @param {unknown} value */
function segmentsOf(value) {
  if (typeof value === 'string' || Array.isArray(value)) return normalizeSegments(value)
  if (isObject(value) && typeof value.type === 'string') {
    return [{ type: value.type, data: isObject(value.data) ? value.data : {} }]
  }
  return []
}

/** @param {Record<string, any> | undefined} data */
export function forwardIdOfSegment(segment) {
  if (!isObject(segment)) return undefined
  const data = isObject(segment.data) ? segment.data : segment
  return firstScalar([data.id, data.forward_id, data.forwardId, data.resid, data.res_id])
}

/** @param {unknown} messageData */
export function forwardSegmentsFromMessage(messageData) {
  if (!isObject(messageData)) return []
  const content = messageData.message ?? messageData.raw_message ?? messageData.content ?? messageData.data?.message ?? messageData.data?.content
  return segmentsOf(content).filter(segment => segment.type === 'forward')
}

/**
 * Normalize the response from get_forward_msg into an array of node objects.
 * NapCat returns `messages`, while a few OneBot implementations return an
 * array or a `message` array directly.
 *
 * @param {unknown} data
 */
export function extractForwardMessages(data) {
  if (Array.isArray(data)) return data
  if (!isObject(data)) return []
  if (Array.isArray(data.messages)) return data.messages
  if (Array.isArray(data.message)) return data.message
  if (Array.isArray(data.content)) return data.content
  if (isObject(data.data)) return extractForwardMessages(data.data)
  return []
}

/** @param {Record<string, any> | undefined} data */
function embeddedNodes(data) {
  if (!isObject(data)) return []
  for (const candidate of [data.content, data.message, data.messages]) {
    if (Array.isArray(candidate)) return candidate
    if (isObject(candidate)) {
      if (Array.isArray(candidate.messages)) return candidate.messages
      if (Array.isArray(candidate.content)) return candidate.content
    }
  }
  return []
}

function normalizeNode(raw, now) {
  if (typeof raw === 'string') {
    return { senderId: '', senderName: '未知发送者', timeMs: undefined, segments: normalizeSegments(raw) }
  }
  if (!isObject(raw)) return undefined
  const data = isObject(raw.data) ? raw.data : {}
  const sender = isObject(raw.sender) ? raw.sender : {}
  const senderId = firstScalar([
    sender.user_id, sender.userId, sender.uin,
    raw.user_id, raw.userId, raw.uin,
    data.user_id, data.userId, data.uin, data.qq, data.uid,
  ])
  const senderName = firstScalar([
    sender.card, sender.nickname,
    raw.card, raw.nickname, raw.name,
    data.card, data.nickname, data.name,
  ]) ?? senderId ?? '未知发送者'
  const timeValue = raw.time ?? raw.timestamp ?? data.time ?? data.timestamp
  let timeMs
  if (timeValue !== undefined && timeValue !== null && String(timeValue).trim().length > 0) {
    const numeric = Number(timeValue)
    if (Number.isFinite(numeric) && numeric > 0) timeMs = epochMs(numeric, now)
    else if (typeof timeValue === 'string') {
      const parsed = Date.parse(timeValue)
      if (Number.isFinite(parsed)) timeMs = parsed
    }
  }
  let segments = []
  for (const candidate of [raw.message, raw.content, raw.raw_message, data.content, data.message, data.raw_message]) {
    const parsed = segmentsOf(candidate)
    if (parsed.length > 0) {
      segments = parsed
      break
    }
  }
  return {
    senderId: senderId ?? '',
    senderName,
    ...(timeMs === undefined ? {} : { timeMs }),
    segments,
  }
}

function isEmojiSegment(segment) {
  return segment.type === 'mface' || segment.type === 'marketface' || segment.type === 'market_face'
}

function emojiSummary(data) {
  return firstScalar([data.summary, data.name, data.text, data.tips]) ?? '表情'
}

/**
 * Expand forward nodes depth-first. The outer nodes have depth 1 and paths
 * `1`, `2`, ...; nested nodes of node 1 have depth 2 and paths `1.1`, `1.2`,
 * ... . Embedded `data.content` is always preferred and the optional
 * `loadNested` callback is only used for a forward segment that has an id but
 * no embedded content. A missing/failed nested fetch is reported on the parent
 * node's nestedForwards entry rather than aborting the whole read.
 *
 * Returned `images` still contain raw OneBot download fields. The runtime must
 * download them and strip private URLs before returning results to the model.
 *
 * @param {unknown[]} messages
 * @param {{
 *   selfId?: string | number | null,
 *   now?: number,
 *   maxDepth?: number,
 *   maxNodes?: number,
 *   ancestors?: Set<string>,
 *   loadNested?: (forwardId: string) => Promise<unknown[]>,
 * }} [options]
 */
export async function expandForwardMessages(messages, options = {}) {
  const maxDepth = Number.isSafeInteger(options.maxDepth) && options.maxDepth > 0 ? options.maxDepth : DEFAULT_MAX_DEPTH
  const maxNodes = Number.isSafeInteger(options.maxNodes) && options.maxNodes > 0 ? options.maxNodes : DEFAULT_MAX_NODES
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const nodes = []
  let truncated = false
  let truncationReason
  let incompleteForwards = 0

  const markTruncated = reason => {
    truncated = true
    truncationReason = truncationReason ?? reason
  }

  const walkNode = async (raw, depth, path, ancestors) => {
    if (nodes.length >= maxNodes) {
      markTruncated('maxNodes')
      return false
    }
    const normalized = normalizeNode(raw, now)
    if (normalized === undefined) return true
    const nestedSegments = normalized.segments.filter(segment => segment.type === 'forward')
    const visible = []
    for (const segment of normalized.segments) {
      if (segment.type === 'forward') continue
      if (isEmojiSegment(segment)) {
        const data = segment.data ?? {}
        const label = `表情: ${emojiSummary(data)}`
        if (firstScalar([data.url, data.file, data.file_id, data.fileId]) !== undefined) {
          visible.push({ type: 'image', data: { ...data, summary: label } })
        } else {
          visible.push({ type: 'text', data: { text: `[${label}]` } })
        }
        continue
      }
      visible.push(segment)
    }
    const rendered = renderOneBotMessage(visible, { selfId: options.selfId ?? null })
    let text = rendered.text
    if (text.length === 0 && nestedSegments.length > 0) text = '[合并转发]'
    const clipped = clipUtf8(text, MAX_NODE_TEXT_BYTES, '…')
    const entry = {
      order: nodes.length + 1,
      path,
      depth,
      senderId: normalized.senderId,
      senderName: normalized.senderName,
      ...(normalized.timeMs === undefined ? {} : { timeMs: normalized.timeMs }),
      text: clipped,
      textTruncated: clipped !== text,
      mentions: Array.isArray(rendered.mentions) ? rendered.mentions : [],
    }
    if (rendered.replyTo !== undefined) entry.replyTo = rendered.replyTo
    const images = (Array.isArray(rendered.attachments) ? rendered.attachments : [])
      .filter(attachment => attachment.kind === 'image')
      .map(attachment => ({
        name: attachment.name ?? '图片',
        ...(attachment.file === undefined ? {} : { file: attachment.file }),
        ...(attachment.fileId === undefined ? {} : { fileId: attachment.fileId }),
        ...(attachment.url === undefined ? {} : { url: attachment.url }),
        ...(attachment.size === undefined ? {} : { size: attachment.size }),
      }))
    if (images.length > 0) entry.images = images
    nodes.push(entry)

    const nestedDescriptors = []
    let childCounter = 0
    for (const segment of nestedSegments) {
      const data = isObject(segment.data) ? segment.data : {}
      const nestedId = forwardIdOfSegment(segment)
      const descriptor = {
        ...(nestedId === undefined ? {} : { id: nestedId }),
        nodes: 0,
        expanded: false,
      }
      nestedDescriptors.push(descriptor)
      if (nestedId !== undefined && ancestors.has(nestedId)) {
        descriptor.reason = 'cycle'
        incompleteForwards += 1
        continue
      }
      let content = embeddedNodes(data)
      if (content.length === 0 && nestedId !== undefined && typeof options.loadNested === 'function') {
        try {
          content = await options.loadNested(nestedId)
          if (!Array.isArray(content)) content = []
          descriptor.loaded = true
        } catch (error) {
          descriptor.reason = 'fetch_failed'
          descriptor.error = clipUtf8(String(error?.message ?? error), 500)
          incompleteForwards += 1
          continue
        }
      }
      descriptor.nodes = content.length
      if (content.length === 0) {
        descriptor.reason = descriptor.reason ?? 'empty_or_missing_content'
        incompleteForwards += 1
        continue
      }
      if (depth >= maxDepth) {
        descriptor.reason = 'maxDepth'
        incompleteForwards += 1
        continue
      }
      descriptor.expanded = true
      const nextAncestors = new Set(ancestors)
      if (nestedId !== undefined) nextAncestors.add(nestedId)
      for (const child of content) {
        childCounter += 1
        const canContinue = await walkNode(child, depth + 1, `${path}.${childCounter}`, nextAncestors)
        if (!canContinue) break
      }
      if (truncated) break
    }
    if (nestedDescriptors.length > 0) entry.nestedForwards = nestedDescriptors
    return !truncated
  }

  const roots = Array.isArray(messages) ? messages : []
  const ancestors = options.ancestors instanceof Set ? options.ancestors : new Set()
  let rootIndex = 0
  for (const root of roots) {
    rootIndex += 1
    const canContinue = await walkNode(root, 1, String(rootIndex), ancestors)
    if (!canContinue) break
  }
  return {
    nodes,
    totalNodes: nodes.length,
    truncated,
    ...(truncationReason === undefined ? {} : { truncationReason }),
    incompleteForwards,
  }
}
