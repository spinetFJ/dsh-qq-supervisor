/**
 * The only shape in which QQ content reaches the supervisor model. Trusted
 * event metadata becomes attributes; untrusted message content is escaped so
 * it cannot forge tags or close the envelope early.
 */

import { escapeXmlAttr, escapeXmlText, formatLocalIso } from './text.js'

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
 *     id: string, kind: 'image'|'file', name?: string, size?: number,
 *     path?: string, status?: string, error?: string,
 *   }[],
 * }} InboundRecord
 */

/**
 * Render the public attachment metadata as XML child elements inside the
 * qq-message envelope. Raw download URLs never reach the model; only the id,
 * kind, display name, optional local path and status do.
 *
 * @param {InboundRecord['attachments']} attachments
 */
function buildAttachmentXml(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return ''
  const rows = attachments.map(attachment => {
    const attrs = [
      ['id', attachment.id],
      ['kind', attachment.kind],
      ['name', attachment.name],
      ['size', attachment.size],
      ['path', attachment.path],
      ['status', attachment.status],
      ['error', attachment.error],
    ]
      .filter(([, value]) => value !== undefined && value !== null && String(value).length > 0)
      .map(([name, value]) => ` ${name}="${escapeXmlAttr(String(value).replace(/[\r\n]+/g, ' '))}"`)
      .join('')
    return `  <qq-attachment${attrs}/>`
  })
  return `\n<qq-attachments>\n${rows.join('\n')}\n</qq-attachments>`
}

/**
 * Render reaction rows that are relevant to this envelope. Targets may be the
 * current message or earlier messages in the same chat whose reaction snapshot
 * changed; the caller only passes messages that have not been shown yet.
 *
 * @param {any[]} [entries]
 */
export function buildReactionsXml(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return ''
  const rows = []
  for (const entry of entries) {
    const target = entry?.target
    if (target === null || typeof target !== 'object') continue
    const reactions = Array.isArray(entry?.reactions) ? entry.reactions : []
    if (reactions.length === 0) continue
    const excerpt = Array.from(String(target.text ?? '').replace(/\s+/g, ' ').trim()).slice(0, 120).join('')
    for (const reaction of reactions) {
      const users = Array.isArray(reaction?.users) ? reaction.users : []
      const attrs = [
        ['target_chat', target.chatKey],
        ['target_message_id', target.messageId],
        ['target_sender', target.senderName],
        ['target_is_self', target.isSelf ? 'true' : 'false'],
        ['target_time', target.timeMs === undefined ? undefined : formatLocalIso(target.timeMs)],
        ['target_excerpt', excerpt],
        ['emoji', reaction?.emoji],
        ['emoji_id', reaction?.emojiId],
        ['emoji_type', reaction?.emojiType],
        ['count', reaction?.count],
        ['known_users', users.length],
      ]
        .filter(([, value]) => value !== undefined && value !== null && String(value).length > 0)
        .map(([name, value]) => ` ${name}="${escapeXmlAttr(String(value))}"`)
        .join('')
      if (users.length === 0) {
        rows.push(`  <qq-reaction${attrs}/>`)
        continue
      }
      const userRows = users.map(user => {
        const userAttrs = [
          ['user_id', user?.userId],
          ['name', user?.name],
        ]
          .filter(([, value]) => value !== undefined && value !== null && String(value).length > 0)
          .map(([name, value]) => ` ${name}="${escapeXmlAttr(String(value))}"`)
          .join('')
        return `    <qq-reaction-user${userAttrs}/>`
      })
      rows.push(`  <qq-reaction${attrs}>`, ...userRows, '  </qq-reaction>')
    }
  }
  if (rows.length === 0) return ''
  return `\n<qq-reactions>\n${rows.join('\n')}\n</qq-reactions>`
}

/**
 * @param {InboundRecord} record
 * @param {{ relatedReactions?: any[] }} [options]
 */
export function buildMessageEnvelope(record, options = {}) {
  const attrs = [
    ['chat', record.chatKey],
    ['chat_name', record.chatName],
    ['sender_id', record.senderId],
    ['sender_name', record.senderName],
    ['message_id', record.messageId],
    ['time', formatLocalIso(record.timeMs)],
    ['addressed', record.addressed ? 'true' : 'false'],
    ['reply_to', record.replyTo],
    ['reply_excerpt', record.replyExcerpt],
  ]
  const attributeText = attrs
    .filter(([, value]) => value !== undefined && value !== null && String(value).length > 0)
    .map(([name, value]) => ` ${name}="${escapeXmlAttr(value)}"`)
    .join('')
  return `<qq-message${attributeText}>\n${escapeXmlText(record.text)}${buildAttachmentXml(record.attachments)}${buildReactionsXml(options.relatedReactions)}\n</qq-message>`
}

/**
 * @param {InboundRecord[]} records
 * @param {number} windowStartMs
 * @param {number} windowEndMs
 * @param {{ relatedReactions?: any[] }} [options]
 */
export function buildDigestEnvelope(records, windowStartMs, windowEndMs, options = {}) {
  if (records.length === 0) return ''
  const start = formatLocalIso(windowStartMs)
  const end = formatLocalIso(windowEndMs)
  return [
    `<qq-digest window_start="${escapeXmlAttr(start)}" window_end="${escapeXmlAttr(end)}" count="${records.length}">`,
    ...records.map(buildMessageEnvelope),
    ...(buildReactionsXml(options.relatedReactions).length > 0 ? [buildReactionsXml(options.relatedReactions).trimStart()] : []),
    '</qq-digest>',
  ].join('\n')
}

/**
 * Choose the longest prefix of `records` whose digest fits in `maxBytes`.
 * The first record is always included even if it alone is over the limit, so
 * a long message cannot wedge the queue forever.
 *
 * @param {InboundRecord[]} records
 * @param {number} maxBytes
 * @param {number} windowStartMs
 * @param {number} windowEndMs
 */
export function selectDigestPrefix(records, maxBytes, windowStartMs, windowEndMs) {
  /** @type {InboundRecord[]} */
  const included = []
  let bytes = 0
  for (const record of records) {
    const candidate = [...included, record]
    const text = buildDigestEnvelope(candidate, windowStartMs, windowEndMs)
    const candidateBytes = Buffer.byteLength(text, 'utf8')
    if (included.length > 0 && candidateBytes > maxBytes) break
    included.push(record)
    bytes = candidateBytes
  }
  return {
    included,
    remaining: records.slice(included.length),
    text: buildDigestEnvelope(included, windowStartMs, windowEndMs),
    bytes,
  }
}

/**
 * Reverse of buildDigestEnvelope for the jev wake gate: recover the message
 * records from a `<qq-digest>` (or single `<qq-message>`) envelope so they can
 * be sent to the decision service as structured state. Mirrors the attributes
 * buildMessageEnvelope writes (chat, chat_name, sender_id, sender_name, time,
 * addressed by omission) and unescapes the body text. Attachment and reaction
 * child blocks are dropped; malformed input yields an empty list, never a
 * throw.
 *
 * @param {string} text
 * @returns {{chat: string, chat_name: string, sender: string, sender_id: string, time: string, text: string}[]}
 */
export function parseDigestMessages(text) {
  try {
    const raw = String(text ?? '')
    const messages = []
    for (const match of raw.matchAll(/<qq-message\b([^>]*)>([\s\S]*?)<\/qq-message>/g)) {
      const attributes = match[1]
      // Each child block is written as `\n<qq-attachments>…</qq-attachments>`
      // inside the `\n{text}…\n` wrapper, so remove the block together with
      // its leading newline and only the wrapper newlines remain.
      const body = match[2]
        .replace(/\n?<qq-attachments>[\s\S]*?<\/qq-attachments>/g, '')
        .replace(/\n?<qq-reactions>[\s\S]*?<\/qq-reactions>/g, '')
      messages.push({
        chat: readXmlAttribute(attributes, 'chat'),
        chat_name: readXmlAttribute(attributes, 'chat_name'),
        sender: readXmlAttribute(attributes, 'sender_name'),
        sender_id: readXmlAttribute(attributes, 'sender_id'),
        time: readXmlAttribute(attributes, 'time'),
        text: unescapeXmlElement(stripStructuralNewlines(baseBodyText(body))),
      })
    }
    return messages
  } catch {
    return []
  }
}

/** @param {string} raw @param {string} name */
function readXmlAttribute(raw, name) {
  const match = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(raw)
  return match === null ? '' : unescapeXmlElement(match[1])
}

/**
 * No attachment block and no stray markup remain in the body text: strip
 * anything left between angle brackets so only the escaped message text is
 * decoded. Wrapped so a throw can only surface as the caller's empty result.
 * @param {string} body
 */
function baseBodyText(body) {
  return String(body ?? '').replace(/<[^>]*>/g, '')
}

/**
 * buildMessageEnvelope writes `<qq-message …>\n{text}\n</qq-message>` (and
 * appends attachment/reaction blocks after the closing newline). Remove the
 * one structural newline on each side so the recovered text is exactly the
 * message body, not the envelope layout.
 * @param {string} value
 */
function stripStructuralNewlines(value) {
  return String(value ?? '').replace(/^\n/, '').replace(/\n$/, '')
}

/** @param {string} value */
function unescapeXmlElement(value) {
  return String(value ?? '')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&')
}
