/** qq_contacts: read-only QQ friend/group/group-member lookup via OneBot. */

import { defineRuntimeTool, intArg, stringArg } from './common.js'

/**
 * @param {any} runtime
 */
export function buildContactsTool(runtime) {
  return defineRuntimeTool({
    runtime,
    name: 'qq_contacts',
    description: [
      'Look up the bot QQ account\'s contacts from the connected OneBot implementation (NapCat is known to support these read-only actions).',
      'Actions:',
      '- friends: list QQ friends (userId, nickname, remark). Optional query filters by nickname, remark or QQ id.',
      '- groups: list joined QQ groups (groupId, groupName, groupRemark, memberCount, maxMemberCount). Optional query filters by group name, remark or id.',
      '- group_members: list one group\'s members (userId, nickname, card, role, title). Required: group (group number, group:<id>, or exact/unique group name). Optional query filters by nickname, card, role, title or QQ id.',
      'All actions accept limit (default 100, max 500) and offset (default 0) and report total, offset, limit and hasMore. Results are fetched live and contain only identifying fields; sensitive friend profile fields such as phone/email/birthday are never returned.',
      'Use qq_chat chats for chats the plugin has seen; use this tool to discover friends, groups or group members it has not seen yet. Looking up contacts is read-only.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['friends', 'groups', 'group_members'],
          description: 'friends | groups | group_members',
        },
        group: {
          type: 'string',
          description: 'For group_members: group number, group:<id>, or exact/unique group name.',
        },
        query: {
          type: 'string',
          description: 'Optional case-insensitive substring filter over names/remarks/cards/ids (depends on action).',
        },
        limit: {
          type: 'integer',
          description: 'Maximum rows to return (default 100, max 500).',
        },
        offset: {
          type: 'integer',
          description: 'Rows to skip for pagination (default 0).',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async handler(args) {
      const action = stringArg(args.action, 'action')
      if (action !== 'friends' && action !== 'groups' && action !== 'group_members') {
        throw new Error(`unknown qq_contacts action: ${action}`)
      }
      const rawQuery = args.query === undefined || args.query === null
        ? ''
        : stringArg(args.query, 'query', { nonEmpty: false })
      const limit = intArg(args.limit, 'limit', { min: 1, max: 500, default: 100 })
      const offset = intArg(args.offset, 'offset', { min: 0, max: 1_000_000, default: 0 })
      if (action === 'group_members') {
        const group = typeof args.group === 'number' ? String(args.group) : stringArg(args.group, 'group')
        return await runtime.fetchContacts(action, { group, query: rawQuery, limit, offset })
      }
      return await runtime.fetchContacts(action, { query: rawQuery, limit, offset })
    },
  })
}
