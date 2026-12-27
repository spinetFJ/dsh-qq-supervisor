/**
 * OneBot 11 message-segment normalization.
 *
 * A message may arrive as a segment array (the modern format) or as a CQ-code
 * string. Both normalize to `{ type, data }[]`. Rendering never throws on an
 * unknown segment: unknown content becomes a visible placeholder. Image and
 * file segments also yield attachment descriptors; the runtime downloads or
 * caches those separately and adds local paths to the model envelope.
 */

const CQ_CODE = /\[CQ:([A-Za-z0-9_.-]+)((?:,[^[\]]*)?)\]/g

const SIMPLE_PLACEHOLDERS = {
  face: '[表情]',
  record: '[语音]',
  video: '[视频]',
  forward: '[合并转发]',
  node: '[合并转发]',
  json: '[卡片]',
  xml: '[卡片]',
  markdown: '[Markdown消息]',
  dice: '[骰子]',
  rps: '[猜拳]',
  poke: '[戳一戳]',
  share: '[链接]',
  music: '[音乐]',
  contact: '[名片]',
  location: '[位置]',
  redbag: '[红包]',
  gift: '[礼物]',
  shake: '[窗口抖动]',
}

function nonEmptyText(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function basenameOf(value) {
  const text = nonEmptyText(value)
  if (text === undefined) return undefined
  const withoutQuery = text.split(/[?#]/, 1)[0]
  const base = withoutQuery.split(/[\\/]/).filter(Boolean).pop()
  return base !== undefined && base.length > 0 ? base : undefined
}

function sizeOf(...values) {
  for (const value of values) {
    if (value === undefined || value === null || value === '') continue
    const numeric = Number(value)
    if (Number.isFinite(numeric) && numeric >= 0) return Math.trunc(numeric)
  }
  return undefined
}

/**
 * Build the download metadata kept for an image or file segment. The raw
 * fields stay in the media table; only public fields reach the model.
 *
 * @param {'image'|'file'} kind
 * @param {Record<string, any>} data
 */
function attachmentOf(kind, data) {
  const file = nonEmptyText(data.file)
  const fileId = nonEmptyText(data.file_id) ?? nonEmptyText(data.fileId)
  const url = nonEmptyText(data.url)
  const size = sizeOf(data.file_size, data.size)
  const busid = nonEmptyText(data.busid ?? data.bus_id)
  const name = kind === 'file'
    ? nonEmptyText(data.name) ?? nonEmptyText(data.file_name) ?? basenameOf(file) ?? nonEmptyText(fileId)
    : nonEmptyText(data.summary) ?? nonEmptyText(data.name) ?? basenameOf(file) ?? nonEmptyText(fileId)
  if (file === undefined && fileId === undefined && url === undefined) return undefined
  return {
    kind,
    ...(name === undefined ? {} : { name }),
    ...(file === undefined ? {} : { file }),
    ...(fileId === undefined ? {} : { fileId }),
    ...(url === undefined ? {} : { url }),
    ...(size === undefined ? {} : { size }),
    ...(busid === undefined ? {} : { busid }),
  }
}

/**
 * Decode OneBot CQ escapes in text or in a CQ parameter value.
 * `&amp;` must be decoded last so `&amp;#91;` becomes the literal `&#91;`.
 * @param {string} value
 */
export function unescapeCq(value) {
  return String(value)
    .replace(/&#91;/g, '[')
    .replace(/&#93;/g, ']')
    .replace(/&#44;/g, ',')
    .replace(/&amp;/g, '&')
}

/**
 * @param {string} input
 * @returns {{ type: string, data: Record<string, string> }[]}
 */
export function parseCqString(input) {
  const source = String(input)
  /** @type {{ type: string, data: Record<string, string> }[]} */
  const segments = []
  let last = 0
  let match
  CQ_CODE.lastIndex = 0
  while ((match = CQ_CODE.exec(source)) !== null) {
    if (match.index > last) {
      const text = unescapeCq(source.slice(last, match.index))
      if (text.length > 0) segments.push({ type: 'text', data: { text } })
    }
    /** @type {Record<string, string>} */
    const data = {}
    const rest = match[2] ?? ''
    for (const part of rest.length > 0 ? rest.slice(1).split(',') : []) {
      if (part.length === 0) continue
      const equals = part.indexOf('=')
      if (equals < 0) {
        data[part] = ''
      } else {
        data[part.slice(0, equals)] = unescapeCq(part.slice(equals + 1))
      }
    }
    segments.push({ type: match[1], data })
    last = CQ_CODE.lastIndex
  }
  if (last < source.length) {
    const text = unescapeCq(source.slice(last))
    if (text.length > 0) segments.push({ type: 'text', data: { text } })
  }
  return segments
}

/**
 * Normalize either OneBot message representation to a segment array.
 * @param {unknown} message
 * @returns {{ type: string, data: Record<string, any> }[]}
 */
export function normalizeSegments(message) {
  if (typeof message === 'string') return parseCqString(message)
  if (!Array.isArray(message)) return []
  /** @type {{ type: string, data: Record<string, any> }[]} */
  const out = []
  for (const item of message) {
    if (typeof item === 'string') {
      for (const segment of parseCqString(item)) out.push(segment)
      continue
    }
    if (item === null || typeof item !== 'object') continue
    const type = typeof item.type === 'string' ? item.type : ''
    if (type.length === 0) continue
    const data = item.data !== null && typeof item.data === 'object' ? item.data : {}
    out.push({ type, data })
  }
  return out
}

/**
 * Render OneBot segments as model-readable text plus addressing metadata.
 *
 * @param {unknown} message
 * @param {{ selfId?: string | number | null }} [options]
 * @returns {{
 *   text: string,
 *   addressed: boolean,
 *   mentions: { qq: string, name?: string }[],
 *   replyTo?: string,
 *   attachments: {
 *     kind: 'image'|'file', name?: string, file?: string, fileId?: string,
 *     url?: string, size?: number, busid?: string,
 *   }[],
 * }}
 */
export function renderOneBotMessage(message, options = {}) {
  const selfId = options.selfId === undefined || options.selfId === null ? null : String(options.selfId)
  const segments = normalizeSegments(message)
  /** @type {{ qq: string, name?: string }[]} */
  const mentions = []
  /** @type {ReturnType<typeof attachmentOf>[]} */
  const attachments = []
  let addressed = false
  let replyTo
  let text = ''

  const endsWithSpace = () => text.length === 0 || /\s$/.test(text)
  /** @param {string} token */
  const appendToken = (token) => {
    if (token.length === 0) return
    if (!endsWithSpace()) text += ' '
    text += token
  }

  for (const segment of segments) {
    const data = segment.data ?? {}
    switch (segment.type) {
      case 'text': {
        if (typeof data.text === 'string') text += data.text
        break
      }
      case 'at': {
        const qq = data.qq === undefined || data.qq === null ? '' : String(data.qq)
        if (qq.length === 0) break
        const name = typeof data.name === 'string' && data.name.length > 0 ? data.name : undefined
        if (qq === 'all') {
          mentions.push({ qq, name: name ?? '全体成员' })
          appendToken('@全体成员')
        } else {
          mentions.push({ qq, ...(name === undefined ? {} : { name }) })
          appendToken(`@${name ?? qq}`)
          if (selfId !== null && qq === selfId) addressed = true
        }
        break
      }
      case 'reply': {
        const id = data.id ?? data.message_id
        if (id !== undefined && id !== null) replyTo = String(id)
        break
      }
      case 'image': {
        const label = typeof data.summary === 'string' && data.summary.length > 0 ? data.summary : '图片'
        appendToken(`[${label}]`)
        const attachment = attachmentOf('image', data)
        if (attachment !== undefined) attachments.push(attachment)
        break
      }
      case 'file': {
        const name = typeof data.name === 'string' && data.name.length > 0 ? data.name : typeof data.file === 'string' ? data.file : ''
        appendToken(name.length > 0 ? `[文件: ${name}]` : '[文件]')
        const attachment = attachmentOf('file', data)
        if (attachment !== undefined) attachments.push(attachment)
        break
      }
      case 'forward': {
        const candidate = [data.id, data.forward_id, data.forwardId, data.resid, data.res_id]
          .find(value => (typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(value.trim()))
            || (typeof value === 'number' && Number.isFinite(value)))
        appendToken(candidate === undefined ? '[合并转发]' : `[合并转发 id=${String(candidate).trim()}]`)
        break
      }
      default: {
        const placeholder = SIMPLE_PLACEHOLDERS[segment.type]
        appendToken(placeholder ?? `[${segment.type}]`)
        break
      }
    }
  }

  return {
    text: text.trim(),
    addressed,
    mentions,
    ...(replyTo === undefined ? {} : { replyTo }),
    attachments,
  }
}
