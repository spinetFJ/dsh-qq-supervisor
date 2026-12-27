/** qq_avatar: fetch a permission-checked QQ avatar into the media cache. */

import { defineRuntimeTool, intArg, stringArg } from './common.js'
import { AVATAR_SIZES } from '../avatars.js'

/**
 * @param {any} runtime
 */
export function buildAvatarTool(runtime) {
  return defineRuntimeTool({
    runtime,
    name: 'qq_avatar',
    description: [
      'Download a QQ avatar and return its local path in the plugin media cache plus the actual image format, so read_image can open it directly without guessing or renaming extensions.',
      'Target: pass qq (a QQ number) or name (friend nickname/remark, or a group member card/nickname when group is also passed). Omit both to fetch the currently signed-in QQ account\'s own avatar. One target per call; name lookups use the same friend/group data as qq_contacts.',
      'size accepts 40, 100, 140 or 640 (default 640). The returned path comes from the real bytes; qlogo usually returns JPEG, so the path ends with .jpg while mime/ext report the actual format. The file is stored under .qq-media (media cache).',
      'The public image is always accessible for the bot\'s own account. Permission is enforced for every call from the current delivered QQ message: only when all senders in that message are the owner may any QQ be inspected; a non-owner may inspect only their own QQ (their sender id) or the bot\'s own avatar. Multi-sender digests and non-QQ prompts are conservative and cannot authorize arbitrary lookups. Never enumerate QQ numbers or batch-scan avatars; do not use pwsh or other download paths to bypass this rule.',
      'For a friend or group member whose QQ is unknown, pass name (and optionally group), or call qq_contacts first. The result includes qq, size, path, mime, ext, bytes, cached, sourceUrl, resolvedBy, and matchedName/group when resolved by name.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        qq: {
          anyOf: [{ type: 'string' }, { type: 'integer' }],
          description: 'Target QQ number. Omit (with name) to fetch the bot account\'s own avatar. Digits only (an optional leading @ or qq: is accepted).',
        },
        name: {
          type: 'string',
          description: 'Friend nickname/remark, or group member card/nickname when group is provided. Used only when qq is omitted. Ambiguous names return candidates.',
        },
        group: {
          anyOf: [{ type: 'string' }, { type: 'integer' }],
          description: 'For name lookup of a group member: group number, group:<id>, or group name (same forms as qq_contacts group_members).',
        },
        size: {
          type: 'integer',
          enum: [40, 100, 140, 640],
          default: 640,
          description: 'Requested avatar size (default 640).',
        },
      },
      additionalProperties: false,
    },
    async handler(args, exec) {
      const qq = args.qq === undefined || args.qq === null ? undefined : args.qq
      const name = args.name === undefined || args.name === null ? undefined : stringArg(args.name, 'name')
      const group = args.group === undefined || args.group === null
        ? undefined
        : (typeof args.group === 'number' ? String(args.group) : stringArg(args.group, 'group'))
      const size = intArg(args.size, 'size', { default: 640 })
      if (!AVATAR_SIZES.includes(size)) throw new Error(`size must be one of ${AVATAR_SIZES.join(', ')}`)
      return await runtime.fetchQQAvatar({ qq, name, group, size }, exec.signal)
    },
  })
}
