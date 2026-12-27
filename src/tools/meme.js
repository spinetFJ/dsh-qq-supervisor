/** qq_meme: search the current chat's independent QQ meme gallery. */

import { defineRuntimeTool, intArg, stringArg } from './common.js'

/**
 * @param {any} runtime
 */
export function buildMemeTool(runtime) {
  return defineRuntimeTool({
    runtime,
    name: 'qq_meme',
    description: [
      'Search the local QQ meme gallery for images previously seen in the current chat and their old chat context. This is a read-only reference lookup: it never sends images, stickers or messages and never changes the gallery.',
      'The gallery is populated automatically from allowed QQ image messages (private and group). It is independent of qq_sticker and has its own image vector index; images may be viewed with read_image.',
      'Search by natural-language meaning (query) and/or by a local image (image_path or attachment_id from the current chat). Results include the local image path, similarity, sender, time, caption, message_id, seen count, and bounded context before/after the occurrence.',
      'Scope is strict: results only come from the current chat envelope. A private chat image or context never appears in a group search, and the tool refuses cross-chat/digest scopes. Use qq_chat send only when you decide to send something; qq_meme itself never sends.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['search', 'status'], description: 'search (default intent) or status for the current chat gallery.' },
        query: { type: 'string', description: 'Natural-language meme/image description, e.g. 戴墨镜的猫, 比耶, 主人发的那个梗图.' },
        image_path: { type: 'string', description: 'Local image to search by (absolute, or relative to the current working directory). JPEG/PNG/GIF/WebP.' },
        attachment_id: { type: 'string', description: 'Current-chat QQ image attachment id to search by; it must belong to the current chat.' },
        limit: { type: 'integer', description: 'Maximum distinct images returned (1-10, default 5).' },
        min_similarity: { type: 'number', description: 'Optional cosine floor in 0..1 for manual search (default 0; results are ranked candidates, inspect them with read_image).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async handler(args) {
      const action = stringArg(args.action, 'action')
      if (action === 'status') return await runtime.memeGalleryStatus()
      if (action !== 'search') throw new Error(`unknown qq_meme action: ${action}`)
      const rawQuery = args.query === undefined || args.query === null ? undefined : stringArg(args.query, 'query', { nonEmpty: false })
      const query = rawQuery === undefined ? '' : rawQuery.trim()
      const rawImagePath = args.image_path === undefined || args.image_path === null
        ? undefined
        : stringArg(args.image_path, 'image_path', { nonEmpty: false })
      const imagePath = rawImagePath === undefined ? '' : rawImagePath.trim()
      const rawAttachmentId = args.attachment_id === undefined || args.attachment_id === null
        ? undefined
        : stringArg(args.attachment_id, 'attachment_id', { nonEmpty: false })
      const attachmentId = rawAttachmentId === undefined ? '' : rawAttachmentId.trim()
      if (query.length === 0 && imagePath.length === 0 && attachmentId.length === 0) {
        throw new Error('qq_meme search requires query, image_path or attachment_id')
      }
      if (imagePath.length > 0 && attachmentId.length > 0) {
        throw new Error('qq_meme search accepts either image_path or attachment_id, not both')
      }
      const limit = args.limit === undefined || args.limit === null
        ? 5
        : intArg(args.limit, 'limit', { min: 1, max: 10, default: 5 })
      let minSimilarity
      if (args.min_similarity !== undefined && args.min_similarity !== null) {
        const parsed = Number(args.min_similarity)
        if (!Number.isFinite(parsed)) throw new Error('min_similarity must be a number between 0 and 1')
        minSimilarity = Math.max(0, Math.min(1, parsed))
      }
      return await runtime.memeSearch({
        ...(query.length > 0 ? { query } : {}),
        ...(imagePath.length > 0 ? { imagePath } : {}),
        ...(attachmentId.length > 0 ? { attachmentId } : {}),
        limit,
        ...(minSimilarity === undefined ? {} : { minSimilarity }),
      })
    },
  })
}
