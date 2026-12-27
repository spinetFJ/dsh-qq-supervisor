/** qq_media: download QQ image/file attachments for local reading. */

import { defineRuntimeTool, stringArg } from './common.js'

/**
 * @param {any} runtime
 */
export function buildMediaTool(runtime) {
  return defineRuntimeTool({
    runtime,
    name: 'qq_media',
    description: [
      'Download image or file attachments that arrived from QQ into the plugin\'s local media cache.',
      'Attachment ids appear in <qq-attachment> entries of QQ message envelopes, in qq_chat history results, and in remote history results. Addressed messages usually already have a downloaded path; ambient group messages and remote-history messages stay pending until you download them here.',
      'Actions:',
      '- download: fetch one or more attachments by id. Provide id (one string) or ids (array, at most 20). Returns per-id ok, path, kind, name, bytes and error fields.',
      'After download, use read_image on image paths to actually see the picture, or read/grep/pwsh on file paths for other documents. Reusing an id whose cached file still exists returns the same path without downloading again.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['download'] },
        id: { type: 'string', description: 'One attachment id from a qq-attachment entry.' },
        ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Several attachment ids to download in one call (maximum 20).',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async handler(args, exec) {
      const action = stringArg(args.action, 'action')
      if (action !== 'download') throw new Error(`unknown qq_media action: ${action}`)
      const collected = []
      if (args.id !== undefined && args.id !== null) collected.push(stringArg(args.id, 'id'))
      if (args.ids !== undefined && args.ids !== null) {
        if (!Array.isArray(args.ids)) throw new Error('ids must be an array of attachment ids')
        if (args.ids.length > 20) throw new Error('ids accepts at most 20 attachment ids')
        for (const id of args.ids) collected.push(stringArg(id, 'ids entry'))
      }
      const ids = [...new Set(collected.map(value => value.trim()).filter(Boolean))]
      if (ids.length === 0) throw new Error('provide id or ids with at least one attachment id')
      return runtime.downloadAttachments(ids, exec.signal)
    },
  })
}
