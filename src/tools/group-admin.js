/** qq_group_admin: owner-only QQ group moderation and administration. */

import { defineRuntimeTool, intArg, stringArg } from './common.js'
import { OWNER_QQ } from '../owner.js'

/**
 * @param {any} runtime
 */
export function buildGroupAdminTool(runtime) {
  return defineRuntimeTool({
    runtime,
    name: 'qq_group_admin',
    description: [
      `Manage a QQ group through the connected NapCat OneBot API. Owner-only: every action requires the current QQ message to be a direct owner private chat or an owner-addressed <qq-message> (QQ ${OWNER_QQ}). Non-owner messages, group digests (even owner-only digests) and non-QQ notices are rejected with GROUP_ADMIN_FORBIDDEN. All read and write actions take group_id.`,
      'Read-only actions:',
      '- status: show group info, the bot\'s own role/level/title, canManage and get_group_at_all_remain.',
      '- member_info: get one member (user_id) with role, level, card, title and mute timestamp. Use qq_contacts group_members for the full member list.',
      '- shut_list: list currently muted members (get_group_shut_list).',
      '- notices: list group announcements (_get_group_notice).',
      'State-changing actions: mute, kick, whole_ban, announce, set_card and set_title require the bot to be owner/admin in the group, checked live before every call. recall of another member message also requires owner/admin; recall of the bot own message does not require admin, but QQ still enforces its recall time window. Group and private recall now share qq_chat action="recall" (chat + message_id); the recall action here is kept as a compatibility alias for group chats and delegates to the same implementation.',
      '- mute: set_group_ban. Required user_id and duration in seconds; duration 0 unmutes. Range 0–2592000 seconds. Readback checks get_group_shut_list.',
      '- kick: set_group_kick. Required user_id. Optionally reject_add_request=true. DESTRUCTIVE: requires confirm=true; without it returns status confirmation_required and does nothing. Ask the owner explicitly first.',
      '- whole_ban: set_group_whole_ban. Required enable (boolean). Enabling is DESTRUCTIVE and requires confirm=true; disabling does not. Without confirm returns confirmation_required and does nothing.',
      '- recall: compatibility alias for qq_chat action="recall" on group_id. Required group_id and message_id; group_id is used to verify the message belongs to that group (local archive or get_msg) before deletion. The bot may recall its own message as an ordinary member within QQ time limits; another member message requires owner/admin. Failures keep recall_window_expired / other_message_requires_admin / recall_uncertain / recall_failed classification and the real NapCat error/code/wording. Prefer qq_chat recall for new calls, including private chats.',
      '- announce: _send_group_notice. Required non-empty content (max 5000 characters); optional pinned=true. Text announcements only (no image upload).',
      '- set_card: set_group_card. Required user_id and card (empty string clears the card).',
      '- set_title: set_group_special_title. Required user_id and title (empty string clears). NapCat returns success without checking whether QQ applied the title; the tool reads the member back with no_cache=true and returns status "unverified" with applied:false if it did not take effect.',
      'Successful mutations return status confirmed (or unverified when readback cannot confirm the effect); API failures return status failed/uncertain with the real NapCat error, errorCode, onebotAction and retcode/wording when available. Every state-changing call (including confirmation_required and failures) is appended to group-admin-audit.jsonl next to historyFile.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'member_info', 'shut_list', 'notices', 'mute', 'kick', 'recall', 'announce', 'set_card', 'set_title', 'whole_ban'],
          description: 'The group-admin action.',
        },
        group_id: { anyOf: [{ type: 'string' }, { type: 'integer' }], description: 'Target QQ group number.' },
        user_id: { anyOf: [{ type: 'string' }, { type: 'integer' }], description: 'Target member QQ number for member_info, mute, kick, set_card or set_title.' },
        duration: { type: 'integer', description: 'For mute: seconds, 0 unmutes, maximum 2592000 (30 days).' },
        message_id: { anyOf: [{ type: 'string' }, { type: 'integer' }], description: 'For recall: the message id to retract.' },
        content: { type: 'string', description: 'For announce: announcement text (max 5000 characters).' },
        pinned: { type: 'boolean', description: 'For announce: pin the announcement.' },
        card: { type: 'string', description: 'For set_card: new group card; empty string clears it.' },
        title: { type: 'string', description: 'For set_title: new special title; empty string clears it.' },
        reject_add_request: { type: 'boolean', description: 'For kick: also reject future join requests from this member.' },
        enable: { type: 'boolean', description: 'For whole_ban: true enables, false disables whole-group mute.' },
        confirm: { type: 'boolean', description: 'For destructive kick and whole_ban enable=true: must be true after the owner explicitly confirms; otherwise the action returns confirmation_required and does nothing.' },
      },
      required: ['action', 'group_id'],
      additionalProperties: false,
    },
    async handler(args) {
      const action = stringArg(args.action, 'action')
      const groupId = typeof args.group_id === 'number' ? args.group_id : stringArg(args.group_id, 'group_id')
      const idValue = (value, label) => typeof value === 'number' ? value : stringArg(value, label)
      const input = { action, groupId }
      if (args.user_id !== undefined && args.user_id !== null) input.userId = idValue(args.user_id, 'user_id')
      if (args.message_id !== undefined && args.message_id !== null) input.messageId = idValue(args.message_id, 'message_id')
      if (args.duration !== undefined) input.duration = intArg(args.duration, 'duration', { min: 0, max: 2_592_000 })
      if (args.content !== undefined) input.content = stringArg(args.content, 'content')
      if (args.card !== undefined) input.card = stringArg(args.card, 'card', { nonEmpty: false })
      if (args.title !== undefined) input.title = stringArg(args.title, 'title', { nonEmpty: false })
      for (const key of ['pinned', 'reject_add_request', 'enable', 'confirm']) {
        if (args[key] === undefined || args[key] === null) continue
        if (typeof args[key] !== 'boolean') throw new Error(`${key} must be a boolean`)
      }
      if (args.pinned !== undefined) input.pinned = args.pinned
      if (args.reject_add_request !== undefined) input.rejectAddRequest = args.reject_add_request
      if (args.enable !== undefined) input.enable = args.enable
      if (args.confirm !== undefined) input.confirm = args.confirm
      return await runtime.groupAdmin(input)
    },
  })
}
