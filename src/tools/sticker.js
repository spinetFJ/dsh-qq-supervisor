/** qq_sticker: manage the supervisor's cache of sendable QQ stickers. */

import { defineRuntimeTool, intArg, stringArg } from './common.js'

/**
 * @param {any} runtime
 */
export function buildStickerTool(runtime) {
  return defineRuntimeTool({
    runtime,
    name: 'qq_sticker',
    description: [
      'Manage the QQ sticker cache. A sticker is a PNG/JPEG/WebP/GIF image file in the configured sticker directory; cached files are what you can send as QQ stickers.',
      'Actions:',
      '- list: list cached stickers (optional query substring, limit default 100/max 200). Returns name, file, absolute path, bytes and mime; use read_image on a path to preview it.',
      '- search: find cached stickers by meaning or pictured content (natural-language query, e.g. "比耶", "竖中指", "抱抱", "看起来在得意"). Uses a local multimodal image-text embedding model (Qwen3-VL-Embedding-2B on the E drive); never uses the network, never sends, and never changes the cache. Returns top candidates with score (visual cosine plus a small sticker-name match bonus), raw similarity and frames; scores are relative ranking signals, not a promise that a sticker matches. Preview candidates with read_image before sending. Optional limit default 8/max 30 and min_score 0..1. The first search after adding/changing images may spend a few seconds encoding them into the E-drive vector cache.',
      '- save: add an image to the cache. Provide attachment_id (from a qq-attachment entry or history result) or path (absolute, or relative to the current working directory), plus optional name without extension. Before writing, the SHA-256 of the image bytes is compared with every valid cached sticker; if any has identical content (even under a different name or the same name), save is refused with code STICKER_DUPLICATE and an error naming the existing sticker and its path, and no new file is written. The returned/error info names every duplicate; use qq_sticker list or send the existing name instead. Different content gets the chosen name or a numeric suffix rather than overwriting; the extension comes from the actual image bytes.',
      '- remove: delete one cached sticker by sticker or file name (e.g. when the cache is full).',
      'To send a sticker, call qq_chat send with chat and sticker (the name/file from list); text is optional and becomes a caption. Only files in the sticker cache can be sent this way.',
      'When a QQ message contains a funny sticker or image, view it with read_image; if it is worth keeping, save it here with a short descriptive name so you can send it later.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'search', 'save', 'remove'] },
        query: { type: 'string', description: 'For list: optional name substring filter. For search: natural-language visual/meaning query (e.g. 比耶, 竖中指, 抱抱, 睡觉).' },
        limit: { type: 'integer', description: 'Maximum stickers returned by list (default 100, max 200) or search (default 8, max 30).' },
        min_score: { type: 'number', description: 'For search: optional ranking-score floor in 0..1. Default 0; raise it to shorten the candidate list. The score is visual cosine plus a small name-match bonus (raw cosine is returned as similarity); scores are relative, so inspect candidates with read_image.' },
        attachment_id: { type: 'string', description: 'For save: QQ attachment id to copy into the sticker cache.' },
        path: { type: 'string', description: 'For save: local image path (absolute, or relative to the current working directory).' },
        name: { type: 'string', description: 'For save: sticker display name without extension.' },
        sticker: { type: 'string', description: 'For remove: cached sticker name or full file name.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async handler(args, exec) {
      const action = stringArg(args.action, 'action')
      if (action === 'list') {
        const limit = intArg(args.limit, 'limit', { min: 1, max: 200, default: 100 })
        const rawQuery = args.query === undefined || args.query === null ? undefined : stringArg(args.query, 'query', { nonEmpty: false })
        const query = rawQuery === undefined ? '' : rawQuery.trim()
        return runtime.stickerList({ limit, ...(query.length === 0 ? {} : { query }) })
      }
      if (action === 'search') {
        const query = stringArg(args.query, 'query').trim()
        const limit = intArg(args.limit, 'limit', { min: 1, max: 30, default: 8 })
        let minScore
        if (args.min_score !== undefined && args.min_score !== null) {
          const parsed = Number(args.min_score)
          if (!Number.isFinite(parsed)) throw new Error('min_score must be a number between 0 and 1')
          minScore = Math.max(0, Math.min(1, parsed))
        }
        return runtime.stickerSearch({
          query,
          limit,
          ...(minScore === undefined ? {} : { minScore }),
          signal: exec.signal,
        })
      }
      if (action === 'save') {
        const attachmentId = args.attachment_id === undefined || args.attachment_id === null
          ? undefined
          : stringArg(args.attachment_id, 'attachment_id')
        const sourcePath = args.path === undefined || args.path === null ? undefined : stringArg(args.path, 'path')
        if (attachmentId === undefined && sourcePath === undefined) {
          throw new Error('save requires attachment_id or path')
        }
        const name = args.name === undefined || args.name === null ? undefined : stringArg(args.name, 'name')
        return runtime.stickerSave({
          ...(attachmentId === undefined ? {} : { attachmentId }),
          ...(sourcePath === undefined ? {} : { path: sourcePath }),
          ...(name === undefined ? {} : { name }),
          agent: exec.agent,
          signal: exec.signal,
        })
      }
      if (action === 'remove') {
        const sticker = stringArg(args.sticker, 'sticker')
        return runtime.stickerRemove(sticker)
      }
      throw new Error(`unknown qq_sticker action: ${action}`)
    },
  })
}
