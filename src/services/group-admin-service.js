/**
 * Group-admin service: owner-only QQ group administration, group-invite
 * acceptance and message recall (group + private), extracted verbatim from
 * QQSupervisorRuntime. All shared state stays on the runtime and is read
 * dynamically through this.rt (client/config/historyStore/sessionId/
 * currentInboundText are replaced during the lifecycle; never snapshot them).
 * Cross-subsystem calls go through public runtime methods only.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { normalizeGroups } from '../contacts.js'
import {
  groupAdminError,
  groupRoleCanManage,
  normalizeAdminMember,
  normalizeAtAllRemain,
  normalizeGroupAdminInfo,
  normalizeGroupNotices,
  normalizeGroupShutList,
} from '../group-admin.js'
import { isOwnerDirectQqRequest } from '../group-invite.js'
import { parseChatKey } from '../lib/keys.js'
import { groupInviteFlag, positiveNumericId, recallMessageId } from '../lib/qq-ids.js'
import { clipUtf8, formatLocalIso } from '../lib/text.js'
import { OWNER_QQ } from '../owner.js'

export class GroupAdminService {
  /** @param {any} runtime */
  constructor(runtime) {
    this.rt = runtime
  }

  /**
   * Accept a pending QQ group invitation through set_group_add_request. This
   * changes group membership, so the current QQ envelope must be entirely from
   * the owner (owner private chat or owner-only @); a non-owner, mixed digest
   * or non-QQ notice is rejected before any OneBot action is called.
   *
  * @param {{ flag?: string | number, groupId?: string | number, groupName?: string }} input
   */
  async acceptGroupInvite(input = {}) {
    if (!isOwnerDirectQqRequest(this.rt.currentInboundText)) {
      const error = new Error(
        `permission denied: accept_group_invite is allowed only when the current QQ message is entirely from the owner (QQ ${OWNER_QQ}), `
        + 'and is a direct owner private chat or owner-addressed message; non-owner messages, group digests and non-QQ notices are rejected',
      )
      error.code = 'GROUP_INVITE_FORBIDDEN'
      throw error
    }
    return await this.acceptGroupInviteNow(input)
  }

  /** @param {{ flag?: string | number, groupId?: string | number, groupName?: string }} input */
  async acceptGroupInviteNow(input = {}) {
    if (this.rt.client === undefined) throw new Error('OneBot client is not configured (check transport/wsUrl)')
    const flag = groupInviteFlag(input.flag)
    let groupId
    if (input.groupId !== undefined && input.groupId !== null && String(input.groupId).trim().length > 0) {
      groupId = positiveNumericId(input.groupId)
      if (groupId === undefined) throw new Error('group_id must be a QQ group number')
    }
    const rawGroupName = typeof input.groupName === 'string' ? input.groupName.replace(/\s+/g, ' ').trim() : ''
    const groupName = rawGroupName.length > 0 ? rawGroupName.slice(0, 120) : undefined

    const before = await this.#groupListBestEffort()
    if (groupId !== undefined && before !== undefined) {
      const existing = before.find(group => group.groupId === groupId)
      if (existing !== undefined) {
        return { status: 'confirmed', accepted: false, alreadyMember: true, joined: true, group: existing }
      }
    }

    let data
    let accepted = false
    try {
      data = await this.rt.client.call(
        'set_group_add_request',
        { flag, sub_type: 'invite', approve: true },
        { timeoutMs: Math.max(Number(this.rt.config.actionTimeoutMs) || 15_000, 15_000) },
      )
      accepted = true
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : ''
      const errorText = clipUtf8(String(error?.message ?? error), 800)
      if (code === 'ONEBOT_TIMEOUT' || code === 'ONEBOT_DISCONNECTED') {
        const after = await this.#groupListBestEffort()
        const verified = this.#resolveJoinedGroup(after, before, groupId, groupName)
        if (verified.joined === true) {
          return {
            status: 'confirmed',
            accepted: true,
            alreadyMember: false,
            joined: true,
            ...(verified.group === undefined ? {} : { group: verified.group }),
            note: 'set_group_add_request did not return a definitive response, but get_group_list now shows the joined group',
          }
        }
        return {
          status: 'uncertain',
          ...(verified.group === undefined ? {} : { group: verified.group }),
          ...(verified.joined === undefined ? {} : { joined: verified.joined }),
          ...(verified.note === undefined ? {} : { note: verified.note }),
          error: errorText,
        }
      }
      return {
        status: 'failed',
        accepted: false,
        alreadyMember: false,
        ...(groupId === undefined ? {} : { group: { groupId, ...(groupName === undefined ? {} : { groupName }) } }),
        error: errorText,
      }
    }

    if (groupId === undefined) {
      groupId = positiveNumericId(data?.group_id ?? data?.groupId ?? data?.group?.group_id ?? data?.group?.groupId)
    }
    const after = await this.#groupListBestEffort()
    const verified = this.#resolveJoinedGroup(after, before, groupId, groupName)
    const group = verified.group
      ?? (groupId === undefined ? undefined : { groupId, ...(groupName === undefined ? {} : { groupName }) })
    return {
      status: 'confirmed',
      accepted: true,
      alreadyMember: false,
      ...(verified.joined === undefined ? {} : { joined: verified.joined }),
      ...(group === undefined ? {} : { group }),
      ...(verified.note === undefined ? {} : { note: verified.note }),
    }
  }

  /** Best-effort membership verification; a failed read never invalidates an accept. */
  async #groupListBestEffort() {
    if (this.rt.client === undefined || this.rt.client.ready !== true) return undefined
    try {
      const data = await this.rt.client.call('get_group_list', {}, {
        timeoutMs: Math.max(Number(this.rt.config.actionTimeoutMs) || 15_000, 30_000),
      })
      if (!Array.isArray(data)) {
        this.rt.log('warn', 'get_group_list returned an unexpected response while verifying a group invitation')
        return undefined
      }
      return normalizeGroups(data)
    } catch (error) {
      this.rt.log('warn', `could not verify a group invitation with get_group_list: ${String(error?.message ?? error)}`)
      return undefined
    }
  }

  /**
   * Resolve the group that was joined after a successful accept. A supplied
   * group_id is preferred; a before/after diff catches a mismatched group id
   * and lets flag-only calls still identify the newly joined group.
   * @param {any[] | undefined} after
   * @param {any[] | undefined} before
   * @param {string | undefined} groupId
   * @param {string | undefined} fallbackName
   */
  #resolveJoinedGroup(after, before, groupId, fallbackName) {
    const prior = new Set(Array.isArray(before) ? before.map(group => group.groupId) : [])
    const added = Array.isArray(after) && Array.isArray(before)
      ? after.filter(group => !prior.has(group.groupId))
      : []
    let group
    let joined
    let note
    if (Array.isArray(after)) {
      if (groupId !== undefined) {
        group = after.find(candidate => candidate.groupId === groupId)
        if (group === undefined && added.length > 0) {
          group = added[0]
          note = `accepted invitation, but the newly joined group (${group.groupId}) does not match supplied group_id (${groupId})`
        }
        joined = group !== undefined
        if (!joined) note = 'set_group_add_request succeeded, but get_group_list does not show the group yet'
      } else if (Array.isArray(before)) {
        if (added.length > 0) {
          group = added[0]
          joined = true
          if (added.length > 1) note = `accepted invitation, but ${added.length} groups newly appeared in get_group_list; inspect qq_contacts groups`
        } else {
          joined = false
        }
      } else {
        note = 'set_group_add_request succeeded, but membership could not be verified without a previous get_group_list'
      }
    } else {
      note = 'set_group_add_request succeeded, but get_group_list is unavailable'
    }
    if (group === undefined && groupId !== undefined) {
      group = { groupId, ...(fallbackName === undefined ? {} : { groupName: fallbackName }) }
    }
    return { group, joined, note }
  }

  /**
   * Owner-only QQ group administration. Every action is checked against the
   * current direct QQ envelope at call time; mutating calls additionally
   * verify the logged-in bot is owner/admin in the target group.
   *
   * @param {{ action: string, groupId?: string | number, userId?: string | number, duration?: number,
   *   messageId?: string | number, content?: string, pinned?: boolean, card?: string, title?: string,
   *   rejectAddRequest?: boolean, enable?: boolean, confirm?: boolean }} input
   */
  async groupAdmin(input = {}) {
    if (!isOwnerDirectQqRequest(this.rt.currentInboundText)) {
      const error = new Error(
        `permission denied: qq_group_admin is allowed only for a direct owner private chat or owner-addressed QQ message (owner QQ ${OWNER_QQ}); `
        + 'non-owner requests, group digests (even owner-only digests) and non-QQ notifications are rejected',
      )
      error.code = 'GROUP_ADMIN_FORBIDDEN'
      throw error
    }
    if (this.rt.client === undefined) throw new Error('OneBot client is not configured (check transport/wsUrl)')
    const action = typeof input.action === 'string' ? input.action.trim() : ''
    const groupId = positiveNumericId(input.groupId)
    if (groupId === undefined) throw new Error('group_id must be a QQ group number')

    switch (action) {
      case 'status': return await this.#groupAdminStatus(groupId)
      case 'member_info': return await this.#groupAdminMemberInfo(groupId, input)
      case 'shut_list': return await this.#groupAdminShutList(groupId)
      case 'notices': return await this.#groupAdminNotices(groupId)
      case 'mute': return await this.#groupAdminMute(groupId, input)
      case 'kick': return await this.#groupAdminKick(groupId, input)
      case 'recall': return await this.#groupAdminRecall(groupId, input)
      case 'announce': return await this.#groupAdminAnnounce(groupId, input)
      case 'set_card': return await this.#groupAdminSetCard(groupId, input)
      case 'set_title': return await this.#groupAdminSetTitle(groupId, input)
      case 'whole_ban': return await this.#groupAdminWholeBan(groupId, input)
      default: throw new Error(`unknown qq_group_admin action: ${action}`)
    }
  }

  #groupAdminTimeoutMs() {
    return Math.max(Number(this.rt.config.actionTimeoutMs) || 15_000, 30_000)
  }

  async #groupAdminCall(action, params) {
    return await this.rt.client.call(action, params, { timeoutMs: this.#groupAdminTimeoutMs() })
  }

  async #getGroupAdminMember(groupId, userId, noCache = true) {
    const data = await this.#groupAdminCall('get_group_member_info', {
      group_id: Number(groupId),
      user_id: Number(userId),
      no_cache: noCache,
    })
    return normalizeAdminMember(data)
  }

  async #requireGroupAdmin(groupId, context) {
    const selfId = positiveNumericId(this.rt.client?.selfId)
    if (selfId === undefined) throw new Error('the logged-in QQ account is unknown; cannot verify group administrator permission')
    const member = await this.#getGroupAdminMember(groupId, selfId, true)
    if (!groupRoleCanManage(member.role)) {
      const recall = context?.action === 'recall'
      const error = new Error(recall
        ? `permission denied: the bot is not an administrator in group ${groupId} (role=${member.role || 'unknown'}, level=${member.level ?? 'unknown'}); `
          + `recalling another member's message (or a message not verified as its own) requires owner/admin. `
          + 'Recalling the bot\'s own message does not require admin; this message was not proven to be its own and delete_msg was not sent'
        : `the bot is not an administrator in group ${groupId} (role=${member.role || 'unknown'}, level=${member.level ?? 'unknown'}); no admin action was sent`)
      error.code = 'GROUP_ADMIN_REQUIRED'
      if (recall) {
        error.details = {
          reason: 'other_message_requires_admin',
          groupId,
          messageId: context.messageId,
          role: member.role || 'unknown',
          level: member.level ?? 'unknown',
        }
      }
      throw error
    }
    return member
  }

  async #groupAdminOperation(action, params) {
    try {
      const data = await this.#groupAdminCall(action, params)
      return { ok: true, data }
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : ''
      return {
        ok: false,
        uncertain: code === 'ONEBOT_TIMEOUT' || code === 'ONEBOT_DISCONNECTED',
        ...groupAdminError(error, action),
      }
    }
  }

  /** @param {Record<string, any>} entry */
  async #auditGroupAdmin(entry) {
    const now = Date.now()
    const dir = path.dirname(this.rt.config.historyFile)
    const file = path.join(dir, 'group-admin-audit.jsonl')
    const record = {
      time: now,
      timeIso: formatLocalIso(now),
      actorSessionId: this.rt.sessionId,
      ...entry,
    }
    try {
      await fs.mkdir(dir, { recursive: true })
      await fs.appendFile(file, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 })
    } catch (error) {
      this.rt.log('warn', `could not append group-admin audit record: ${String(error?.message ?? error)}`)
    }
  }

  /** @param {string} groupId @param {any} input */
  #groupAdminUserId(input) {
    const userId = positiveNumericId(input.userId)
    if (userId === undefined) throw new Error('user_id must be a QQ number')
    return userId
  }

  async #groupAdminStatus(groupId) {
    const selfId = positiveNumericId(this.rt.client?.selfId)
    if (selfId === undefined) throw new Error('the logged-in QQ account is unknown')
    const bot = await this.#getGroupAdminMember(groupId, selfId, true)
    let group
    let groupError
    try {
      group = normalizeGroupAdminInfo(await this.#groupAdminCall('get_group_info', { group_id: Number(groupId) }))
    } catch (error) {
      groupError = String(error?.message ?? error)
    }
    let atAllRemain
    let atAllRemainError
    try {
      atAllRemain = normalizeAtAllRemain(await this.#groupAdminCall('get_group_at_all_remain', { group_id: Number(groupId) }))
    } catch (error) {
      atAllRemainError = String(error?.message ?? error)
    }
    return {
      ok: true,
      action: 'status',
      groupId,
      ...(group === undefined ? {} : { group }),
      bot,
      canManage: groupRoleCanManage(bot.role),
      ...(atAllRemain === undefined ? {} : { atAllRemain }),
      ...(groupError === undefined ? {} : { groupError }),
      ...(atAllRemainError === undefined ? {} : { atAllRemainError }),
    }
  }

  async #groupAdminMemberInfo(groupId, input) {
    const userId = this.#groupAdminUserId(input)
    const member = await this.#getGroupAdminMember(groupId, userId, true)
    return { ok: true, action: 'member_info', groupId, userId, member }
  }

  async #groupAdminShutList(groupId) {
    const data = await this.#groupAdminCall('get_group_shut_list', { group_id: Number(groupId) })
    return { ok: true, action: 'shut_list', groupId, members: normalizeGroupShutList(data) }
  }

  async #groupAdminNotices(groupId) {
    const data = await this.#groupAdminCall('_get_group_notice', { group_id: Number(groupId) })
    return { ok: true, action: 'notices', groupId, notices: normalizeGroupNotices(data) }
  }

  /** @param {any} call @param {Record<string, any>} meta */
  async #groupAdminApiFailure(call, meta) {
    const { ok: _ok, uncertain, ...errorInfo } = call
    const result = {
      ok: false,
      status: uncertain ? 'uncertain' : 'failed',
      ...meta,
      ...errorInfo,
    }
    await this.#auditGroupAdmin({ ...meta, status: result.status, error: result.error })
    return result
  }

  async #groupAdminMute(groupId, input) {
    const userId = this.#groupAdminUserId(input)
    const duration = Number(input.duration)
    if (!Number.isInteger(duration) || duration < 0 || duration > 2_592_000) {
      throw new Error('duration must be an integer number of seconds from 0 (unmute) to 2592000 (30 days)')
    }
    await this.#requireGroupAdmin(groupId)
    const call = await this.#groupAdminOperation('set_group_ban', {
      group_id: Number(groupId),
      user_id: Number(userId),
      duration,
    })
    if (!call.ok) return await this.#groupAdminApiFailure(call, { action: 'mute', groupId, userId, duration })

    let verified
    let verificationError
    try {
      const members = normalizeGroupShutList(await this.#groupAdminCall('get_group_shut_list', { group_id: Number(groupId) }))
      const present = members.some(member => member.userId === userId)
      verified = duration === 0 ? !present : present
    } catch (error) {
      verificationError = String(error?.message ?? error)
    }
    const result = {
      ok: true,
      status: verified === false ? 'unverified' : 'confirmed',
      action: 'mute',
      groupId,
      userId,
      duration,
      ...(verified === undefined ? {} : { verified }),
      ...(verified === false ? { note: 'set_group_ban returned success but get_group_shut_list does not reflect the requested change yet' } : {}),
      ...(verificationError === undefined ? {} : { verificationError }),
    }
    await this.#auditGroupAdmin({
      action: 'mute', groupId, userId, duration, status: result.status, ...(verified === undefined ? {} : { verified }),
    })
    return result
  }

  async #groupAdminKick(groupId, input) {
    const userId = this.#groupAdminUserId(input)
    const rejectAddRequest = input.rejectAddRequest === true
    if (input.confirm !== true) {
      const result = {
        ok: false,
        status: 'confirmation_required',
        action: 'kick',
        groupId,
        userId,
        rejectAddRequest,
        message: 'Kicking a member is destructive. Ask the owner for explicit confirmation before retrying with confirm:true; nothing was sent.',
      }
      await this.#auditGroupAdmin({ action: 'kick', groupId, userId, rejectAddRequest, status: 'confirmation_required' })
      return result
    }
    await this.#requireGroupAdmin(groupId)
    const params = {
      group_id: Number(groupId),
      user_id: Number(userId),
      ...(rejectAddRequest ? { reject_add_request: true } : {}),
    }
    const call = await this.#groupAdminOperation('set_group_kick', params)
    if (!call.ok) return await this.#groupAdminApiFailure(call, { action: 'kick', groupId, userId, rejectAddRequest })
    const result = { ok: true, status: 'confirmed', action: 'kick', groupId, userId, rejectAddRequest }
    await this.#auditGroupAdmin({ action: 'kick', groupId, userId, rejectAddRequest, status: 'confirmed' })
    return result
  }

  async #groupAdminWholeBan(groupId, input) {
    if (typeof input.enable !== 'boolean') throw new Error('enable must be true or false')
    const enable = input.enable
    if (enable && input.confirm !== true) {
      const result = {
        ok: false,
        status: 'confirmation_required',
        action: 'whole_ban',
        groupId,
        enable,
        message: 'Enabling whole-group mute affects everyone. Ask the owner for explicit confirmation before retrying with confirm:true; nothing was sent.',
      }
      await this.#auditGroupAdmin({ action: 'whole_ban', groupId, enable, status: 'confirmation_required' })
      return result
    }
    await this.#requireGroupAdmin(groupId)
    const call = await this.#groupAdminOperation('set_group_whole_ban', { group_id: Number(groupId), enable })
    if (!call.ok) return await this.#groupAdminApiFailure(call, { action: 'whole_ban', groupId, enable })

    let verified
    let verificationError
    try {
      const group = normalizeGroupAdminInfo(await this.#groupAdminCall('get_group_info', { group_id: Number(groupId) }))
      if (typeof group.wholeBan === 'boolean') verified = group.wholeBan === enable
    } catch (error) {
      verificationError = String(error?.message ?? error)
    }
    const result = {
      ok: true,
      status: verified === false ? 'unverified' : 'confirmed',
      action: 'whole_ban',
      groupId,
      enable,
      ...(verified === undefined ? {} : { verified }),
      ...(verified === false ? { note: 'set_group_whole_ban returned success but get_group_info does not reflect the requested whole-ban state yet' } : {}),
      ...(verificationError === undefined ? {} : { verificationError }),
    }
    await this.#auditGroupAdmin({
      action: 'whole_ban', groupId, enable, status: result.status, ...(verified === undefined ? {} : { verified }),
    })
    return result
  }

  /**
   * Owner-only QQ recall shared by qq_chat action="recall" and the legacy
   * qq_group_admin recall action. The chat key selects a group or private
   * chat; the archive/get_msg lookup proves the message belongs there and
   * whether the bot sent it. Own messages need no admin; another member's
   * group message still requires the bot to be owner/admin. Private chats
   * only allow recalling the bot's own messages.
   *
   * @param {{ chat?: string, messageId?: string | number }} input
   */
  async recallMessage(input = {}) {
    if (!isOwnerDirectQqRequest(this.rt.currentInboundText)) {
      const error = new Error(
        `permission denied: recall is allowed only when the current QQ message is entirely from the owner (QQ ${OWNER_QQ}), `
        + 'and is a direct owner private chat or owner-addressed message; non-owner messages, group digests and non-QQ notices are rejected',
      )
      error.code = 'RECALL_FORBIDDEN'
      throw error
    }
    if (this.rt.client === undefined) throw new Error('OneBot client is not configured (check transport/wsUrl)')
    const rawChat = typeof input.chat === 'string' ? input.chat.trim() : ''
    let parsed
    try { parsed = parseChatKey(rawChat) } catch { parsed = undefined }
    const peerId = parsed === undefined ? undefined : positiveNumericId(parsed.id)
    if (parsed === undefined || peerId === undefined) {
      throw new Error('chat must be private:<QQ number> or group:<group number> for recall')
    }
    const address = { kind: parsed.kind, id: peerId }
    const chat = `${address.kind}:${address.id}`
    const messageId = recallMessageId(input.messageId)
    const groupFields = address.kind === 'group' ? { groupId: address.id } : {}
    const message = await this.recallMessageInfo(address, chat, messageId)
    if (message.lookup !== undefined) {
      return await this.#groupAdminApiFailure(message.lookup, {
        action: 'recall',
        chat,
        ...groupFields,
        messageId,
        note: address.kind === 'group'
          ? 'could not verify the message belongs to this group; delete_msg was not called'
          : 'could not verify the message belongs to this private chat; delete_msg was not called',
      })
    }
    if (!message.belongs) {
      throw new Error(`message_id ${messageId} was not verified to belong to ${address.kind === 'group' ? `group ${address.id}` : chat}; delete_msg was not called`)
    }
    if (!message.isSelf) {
      if (address.kind === 'group') {
        await this.#requireGroupAdmin(address.id, { action: 'recall', messageId })
      } else {
        const error = new Error('permission denied: in a private chat only the bot\'s own messages can be recalled; this message was not verified as its own. delete_msg was not sent')
        error.code = 'RECALL_FORBIDDEN'
        error.details = { reason: 'private_message_not_self', chat, messageId }
        throw error
      }
    }

    const call = await this.#groupAdminOperation('delete_msg', { message_id: messageId })
    if (!call.ok) {
      const meta = { action: 'recall', chat, ...groupFields, messageId }
      const ageMs = message.timeMs === undefined ? undefined : Math.max(0, Date.now() - message.timeMs)
      if (message.timeMs !== undefined) meta.messageTimeMs = message.timeMs
      if (ageMs !== undefined) meta.ageSec = Math.round(ageMs / 1000)
      if (call.uncertain === true) {
        meta.reason = 'recall_uncertain'
        meta.message = 'NapCat did not confirm whether the recall succeeded (timeout or disconnected); the message may or may not have been removed'
      } else if (message.isSelf && ageMs !== undefined && ageMs > 120_000) {
        meta.reason = 'recall_window_expired'
        meta.message = `the bot's own message is ${meta.ageSec} seconds old, outside the normal 2-minute self-recall window; QQ refused delete_msg. This is not an administrator-permission error`
      } else if (message.isSelf) {
        meta.reason = 'recall_failed'
        meta.message = 'delete_msg failed for the bot own message inside the normal 2-minute window; this is not an administrator-permission error; the upstream wording is preserved below'
      } else {
        meta.reason = 'recall_failed'
        meta.message = 'delete_msg failed after verifying owner/admin permission; the upstream wording is preserved below'
      }
      return await this.#groupAdminApiFailure(call, meta)
    }
    const result = {
      ok: true,
      status: 'confirmed',
      action: 'recall',
      chat,
      ...groupFields,
      messageId,
      self: message.isSelf,
    }
    await this.#auditGroupAdmin({
      action: 'recall', chat, ...groupFields, messageId, status: 'confirmed', self: message.isSelf,
    })
    const stickerCombo = await this.rt.advanceStickerComboMiss(chat, 'recall')
    if (stickerCombo !== undefined) result.stickerCombo = stickerCombo
    return result
  }

  async recallMessageInfo(address, chat, messageId) {
    const selfId = positiveNumericId(this.rt.client?.selfId)
    const archived = this.rt.historyStore?.findMessage(chat, messageId)
    if (archived !== undefined) {
      const senderId = String(archived.senderId ?? '').trim()
      const timeMs = Number(archived.timeMs)
      return {
        belongs: true,
        source: 'archive',
        senderId,
        isSelf: archived.isSelf === true || (selfId !== undefined && senderId === selfId),
        ...(Number.isFinite(timeMs) && timeMs > 0 ? { timeMs } : {}),
      }
    }

    const lookup = await this.#groupAdminOperation('get_msg', { message_id: messageId })
    if (!lookup.ok) return { lookup }
    const message = lookup.data
    let senderId = ''
    let isSelf = false
    if (address.kind === 'group') {
      const messageGroupId = message?.group_id ?? message?.groupId
      if (messageGroupId === undefined || String(messageGroupId) !== address.id) {
        return { belongs: false, source: 'get_msg' }
      }
      const rawSender = message?.sender?.user_id ?? message?.sender?.userId
        ?? message?.sender_id ?? message?.senderId
        ?? message?.user_id ?? message?.userId
      senderId = rawSender === undefined || rawSender === null ? '' : String(rawSender).trim()
      isSelf = message?.is_self === true
        || message?.isSelf === true
        || message?.post_type === 'message_sent'
        || message?.message_sent_type === 'self'
        || (selfId !== undefined && senderId === selfId)
    } else {
      const messageType = message?.message_type ?? message?.messageType
      if (messageType !== undefined && messageType !== 'private') return { belongs: false, source: 'get_msg' }
      if (message?.group_id !== undefined || message?.groupId !== undefined) return { belongs: false, source: 'get_msg' }
      const privateInfo = this.#recallPrivateMessageInfo(message, selfId)
      if (privateInfo.peerId === undefined || privateInfo.peerId !== address.id) {
        return { belongs: false, source: 'get_msg' }
      }
      senderId = privateInfo.senderId === undefined ? '' : String(privateInfo.senderId)
      isSelf = privateInfo.isSelf
    }
    const seconds = Number(message?.time)
    const timeMs = Number.isFinite(seconds) && seconds > 0 ? Math.trunc(seconds * 1000) : undefined
    return {
      belongs: true,
      source: 'get_msg',
      senderId,
      isSelf,
      ...(timeMs === undefined ? {} : { timeMs }),
    }
  }

  /** Resolve the peer and self-authorship of a private get_msg result. */
  #recallPrivateMessageInfo(message, selfId) {
    const sender = message?.sender !== null && typeof message?.sender === 'object' ? message.sender : {}
    const senderId = positiveNumericId(sender.user_id ?? sender.userId ?? message?.sender_id ?? message?.senderId)
    const explicitPeer = positiveNumericId(
      message?.peer_id ?? message?.peerId ?? message?.target_id ?? message?.targetId
        ?? message?.target_uin ?? message?.targetUin ?? message?.friend_id ?? message?.friendId,
    )
    const topUserId = positiveNumericId(message?.user_id ?? message?.userId)
    const flagsSelf = message?.is_self === true
      || message?.isSelf === true
      || message?.post_type === 'message_sent'
      || message?.message_sent_type === 'self'
    const isSelf = flagsSelf || (selfId !== undefined && senderId === selfId)
    let peerId = explicitPeer === selfId ? undefined : explicitPeer
    if (peerId === undefined) {
      if (isSelf) {
        if (topUserId !== undefined && topUserId !== selfId) peerId = topUserId
      } else if (senderId !== undefined) {
        peerId = senderId
      } else if (topUserId !== undefined && topUserId !== selfId) {
        peerId = topUserId
      }
    }
    return { peerId, senderId, isSelf }
  }

  async #groupAdminRecall(groupId, input) {
    return await this.recallMessage({ chat: `group:${groupId}`, messageId: input.messageId })
  }

  async #groupAdminAnnounce(groupId, input) {
    const content = typeof input.content === 'string' ? input.content.trim() : ''
    if (content.length === 0) throw new Error('content is required for announce')
    if (Array.from(content).length > 5_000) throw new Error('announcement content is longer than 5000 characters')
    const pinned = input.pinned === true
    await this.#requireGroupAdmin(groupId)
    const call = await this.#groupAdminOperation('_send_group_notice', {
      group_id: Number(groupId),
      content,
      pinned: pinned ? 1 : 0,
      type: 1,
      confirm_required: 1,
      is_show_edit_card: 0,
      tip_window_type: 0,
    })
    if (!call.ok) {
      const { ok: _ok, uncertain, ...errorInfo } = call
      const result = { ok: false, status: uncertain ? 'uncertain' : 'failed', action: 'announce', groupId, pinned, ...errorInfo }
      await this.#auditGroupAdmin({
        action: 'announce', groupId, pinned, contentChars: Array.from(content).length, status: result.status, error: result.error,
      })
      return result
    }
    const result = { ok: true, status: 'confirmed', action: 'announce', groupId, pinned, contentChars: Array.from(content).length }
    await this.#auditGroupAdmin({
      action: 'announce',
      groupId,
      pinned,
      contentChars: Array.from(content).length,
      contentPreview: content.replace(/\s+/g, ' ').slice(0, 120),
      status: 'confirmed',
    })
    return result
  }

  async #groupAdminSetCard(groupId, input) {
    const userId = this.#groupAdminUserId(input)
    if (typeof input.card !== 'string') throw new Error('card must be a string (use an empty string to clear it)')
    const card = input.card
    await this.#requireGroupAdmin(groupId)
    const call = await this.#groupAdminOperation('set_group_card', {
      group_id: Number(groupId),
      user_id: Number(userId),
      card,
    })
    if (!call.ok) return await this.#groupAdminApiFailure(call, { action: 'set_card', groupId, userId, card })

    let verified
    let verificationError
    let observedCard
    try {
      const member = await this.#getGroupAdminMember(groupId, userId, true)
      observedCard = member.card ?? ''
      verified = observedCard === card
    } catch (error) {
      verificationError = String(error?.message ?? error)
    }
    const result = {
      ok: true,
      status: verified === false ? 'unverified' : 'confirmed',
      action: 'set_card',
      groupId,
      userId,
      card,
      ...(verified === undefined ? {} : { verified }),
      ...(observedCard === undefined ? {} : { observedCard }),
      ...(verified === false ? { note: 'set_group_card returned success but get_group_member_info with no_cache=true still shows a different card' } : {}),
      ...(verificationError === undefined ? {} : { verificationError }),
    }
    await this.#auditGroupAdmin({
      action: 'set_card', groupId, userId, card, status: result.status, ...(verified === undefined ? {} : { verified }),
    })
    return result
  }

  async #groupAdminSetTitle(groupId, input) {
    const userId = this.#groupAdminUserId(input)
    if (typeof input.title !== 'string') throw new Error('title must be a string (use an empty string to clear it)')
    const title = input.title.trim()
    await this.#requireGroupAdmin(groupId)
    let titleBefore
    try {
      titleBefore = (await this.#getGroupAdminMember(groupId, userId, true)).title
    } catch { /* the set call below will report a missing member or other real error */ }
    const call = await this.#groupAdminOperation('set_group_special_title', {
      group_id: Number(groupId),
      user_id: Number(userId),
      special_title: title,
    })
    if (!call.ok) {
      const failure = await this.#groupAdminApiFailure(call, { action: 'set_title', groupId, userId, title })
      return { ...failure, ...(titleBefore === undefined ? {} : { titleBefore }) }
    }

    let titleAfter
    let verified = false
    let attempts = 0
    for (let attempt = 0; attempt < 3; attempt++) {
      attempts = attempt + 1
      try {
        titleAfter = (await this.#getGroupAdminMember(groupId, userId, true)).title
        if (titleAfter === title) {
          verified = true
          break
        }
      } catch { /* verification is best effort; the RPC itself already succeeded */ }
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 300))
    }
    const result = {
      ok: true,
      status: verified ? 'confirmed' : 'unverified',
      action: 'set_title',
      groupId,
      userId,
      title,
      applied: verified,
      verified,
      attempts,
      ...(titleBefore === undefined ? {} : { titleBefore }),
      ...(titleAfter === undefined ? {} : { titleAfter }),
      ...(verified ? {} : {
        note: 'NapCat returned success for set_group_special_title, but get_group_member_info with no_cache=true did not show the requested title after retries. NapCat returns after sending the OIDB request without checking whether QQ applied it; this indicates the change was not applied rather than only a plugin cache hit. Possible causes include insufficient permission or the server ignoring a self/admin target, but it is not proof of a QQNT-version limitation.',
      }),
    }
    await this.#auditGroupAdmin({
      action: 'set_title', groupId, userId, title, status: result.status, applied: verified, attempts,
    })
    return result
  }
}