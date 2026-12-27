/**
 * Reactions service: emoji-reaction sending (set_msg_emoji_like), group
 * reaction notices, wake-time snapshot sync and pending/delivered envelope
 * bookkeeping, extracted verbatim from QQSupervisorRuntime. All shared state
 * stays on the runtime and is read dynamically through this.rt (client/
 * historyStore/config/currentInboundText are replaced during the lifecycle;
 * never snapshot them). The in-flight refresh map and the per-chat backfill
 * set are exclusive to this subsystem and live here. Cross-subsystem calls go
 * through public runtime methods only.
 */

import {
  mergeKnownReactionUsers,
  normalizeReactionSnapshot,
  normalizeReactionUsers,
  normalizeStoredReactions,
  resolveReactionEmoji,
} from '../reactions.js'
import { parseChatKey } from '../lib/keys.js'
import { recallMessageId } from '../lib/qq-ids.js'
import { clipUtf8 } from '../lib/text.js'
import { authorizeHistoryChat, resolveHistoryScope } from '../history.js'

export class ReactionsService {
  /** @param {any} runtime */
  constructor(runtime) {
    this.rt = runtime
    this.reactionRefreshes = new Map()
    this.reactionBackfillDone = new Set()
  }

  /**
   * Add or remove an emoji reaction on one message (NapCat set_msg_emoji_like).
   * Permission follows the qq_chat chat-scope model: the owner envelope may act
   * in any chat; a non-owner only in their own private chat or the group of the
   * current message. The target message must be proven to belong to that chat
   * (archive first, get_msg fallback) so a reaction cannot land in another chat.
   * Reactions are idempotent, so no durable send receipt is kept.
   *
   * @param {{ chat: string, messageId: string|number, emoji: string, set?: boolean }} input
   */
  async reactToMessage(input = {}) {
    if (this.rt.client === undefined) throw new Error('OneBot client is not configured (check transport/wsUrl)')
    const chat = parseChatKey(input.chat)
    const chatKey = `${chat.kind}:${chat.id}`
    const scope = resolveHistoryScope(this.rt.currentInboundText)
    authorizeHistoryChat(scope, chatKey)
    const messageId = recallMessageId(input.messageId)
    if (!/^\d+$/.test(messageId)) throw new Error('react message_id must be a numeric QQ message id')
    const { emojiId, emojiType, emoji } = resolveReactionEmoji(input.emoji)
    if (input.set !== undefined && typeof input.set !== 'boolean') throw new Error('set must be a boolean (true adds, false removes)')
    const set = input.set !== false

    const info = await this.rt.recallMessageInfo({ kind: chat.kind, id: chat.id }, chatKey, messageId)
    if (info.lookup !== undefined) {
      return {
        status: 'uncertain',
        chat: chatKey,
        message_id: messageId,
        emoji,
        emoji_id: emojiId,
        emoji_type: emojiType,
        set,
        error: 'could not verify the message belongs to this chat; set_msg_emoji_like was not called',
      }
    }
    if (!info.belongs) {
      throw new Error(`message_id ${messageId} was not verified to belong to ${chatKey}; set_msg_emoji_like was not called`)
    }

    try {
      await this.rt.client.call('set_msg_emoji_like', { message_id: messageId, emoji_id: emojiId, set }, { timeoutMs: 10_000 })
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : ''
      if (code === 'ONEBOT_TIMEOUT' || code === 'ONEBOT_DISCONNECTED') {
        return {
          status: 'uncertain',
          chat: chatKey,
          message_id: messageId,
          emoji,
          emoji_id: emojiId,
          emoji_type: emojiType,
          set,
          error: clipUtf8(String(error?.message ?? error), 800),
        }
      }
      throw new Error(`set_msg_emoji_like failed: ${String(error?.message ?? error)}`)
    }
    return {
      status: 'confirmed',
      chat: chatKey,
      message_id: messageId,
      emoji,
      emoji_id: emojiId,
      emoji_type: emojiType,
      set,
    }
  }

  /**
   * NapCat's group reaction push identifies the actor. It is a notice, not a
   * chat message: store the refreshed snapshot and let the next envelope carry
   * it, rather than waking the supervisor for every reaction.
   * @param {any} event
   */
  async handleGroupReactionNotice(event) {
    if (this.rt.client?.ready !== true || typeof this.rt.client.call !== 'function' || this.rt.historyStore === undefined) return
    const groupId = /^[1-9]\d*$/.test(String(event.group_id ?? '').trim()) ? String(event.group_id).trim() : ''
    const messageId = String(event.message_id ?? '').trim()
    if (groupId.length === 0 || !/^\d+$/.test(messageId) || messageId === '0') return
    const actorId = /^[1-9]\d*$/.test(String(event.user_id ?? '').trim()) ? String(event.user_id).trim() : ''
    const seeds = []
    if (actorId.length > 0) {
      const likes = Array.isArray(event.likes) ? event.likes : []
      for (const like of likes) {
        const emojiId = String(like?.emoji_id ?? like?.emojiId ?? '').trim()
        if (emojiId.length > 0) seeds.push({ emojiId, userId: actorId, add: event.is_add !== false })
      }
    }
    try {
      await this.#refreshMessageReactions(`group:${groupId}`, messageId, seeds)
    } catch (error) {
      this.rt.log('warn', `emoji reaction notice refresh failed for group:${groupId}/${messageId}: ${clipUtf8(String(error?.message ?? error), 300)}`)
    }
  }

  /**
   * Poll a small, bounded set of recent messages when a wake arrives. Group
   * reaction notices are the primary source; this catches reactions on the
   * arriving message, private reactions, and missed notices without scanning
   * the whole archive or polling on a timer.
   * @param {any} record
   */
  async syncRecentReactionsForInbound(record) {
    if (this.rt.client?.ready !== true || typeof this.rt.client.call !== 'function' || this.rt.historyStore === undefined) return
    if (this.rt.config.reactionSyncEnabled === false) return
    try {
      const firstSync = !this.reactionBackfillDone.has(record.chatKey)
      const recent = this.rt.historyStore.search({
        chat: record.chatKey,
        limit: firstSync ? 10 : 3,
        after: Date.now() - 24 * 60 * 60 * 1000,
      }).messages
      const ids = []
      for (const row of recent) {
        if (/^\d+$/.test(row.messageId) && row.messageId !== '0' && !ids.includes(row.messageId)) ids.push(row.messageId)
      }
      if (typeof record.replyTo === 'string' && /^\d+$/.test(record.replyTo)
        && record.replyTo !== '0' && !ids.includes(record.replyTo)) {
        ids.push(record.replyTo)
      }
      for (const id of ids.slice(0, firstSync ? 10 : 4)) {
        await this.#refreshMessageReactions(record.chatKey, id, [])
      }
      this.reactionBackfillDone.add(record.chatKey)
    } catch (error) {
      this.rt.log('warn', `emoji reaction sync failed for ${record.chatKey}: ${clipUtf8(String(error?.message ?? error), 300)}`)
    }
  }

  /**
   * Refresh one archived message's reaction snapshot from get_msg, resolving
   * actors when a notice seed or the detail API supplies them. Calls are
   * coalesced per message and bounded by a short timeout.
   * @param {string} chatKey
   * @param {string} messageId
   * @param {{ emojiId?: string, userId: string, add: boolean }[]} [seeds]
   */
  async #refreshMessageReactions(chatKey, messageId, seeds = []) {
    if (this.rt.client?.ready !== true || typeof this.rt.client.call !== 'function' || this.rt.historyStore === undefined) return false
    if (!/^\d+$/.test(messageId) || messageId === '0') return false
    const key = `${chatKey}\u0000${messageId}`
    const previousPromise = this.reactionRefreshes.get(key)
    if (previousPromise !== undefined) return await previousPromise
    const task = (async () => {
      const previous = this.rt.historyStore.findMessage(chatKey, messageId)
      if (previous === undefined) return false
      const data = await this.rt.client.call('get_msg', { message_id: messageId }, { timeoutMs: 5_000 })
      const base = normalizeReactionSnapshot(data?.emoji_likes_list)
      const next = []
      for (const reaction of base) {
        const prior = (previous.reactions ?? []).find(item =>
          item.emojiId === reaction.emojiId && item.emojiType === reaction.emojiType)
        let users = normalizeReactionUsers(prior?.users ?? [])
        for (const seed of seeds) {
          if (seed.emojiId !== undefined && seed.emojiId !== reaction.emojiId) continue
          if (seed.add) {
            const current = users.find(user => user.userId === seed.userId)
            if (current === undefined) users.push({ userId: seed.userId })
          } else {
            users = users.filter(user => user.userId !== seed.userId)
          }
        }
        if (users.length < reaction.count) {
          try {
            const details = await this.rt.client.call('get_emoji_likes', {
              message_id: messageId,
              emoji_id: reaction.emojiId,
              emoji_type: reaction.emojiType,
              count: 50,
            }, { timeoutMs: 5_000 })
            const fromApi = normalizeReactionUsers(details?.emoji_like_list ?? details?.emojiLikesList)
            const merged = new Map(users.map(user => [user.userId, user]))
            for (const user of fromApi) {
              const priorUser = merged.get(user.userId)
              merged.set(user.userId, { ...priorUser, ...user })
            }
            users = [...merged.values()]
          } catch (error) {
            this.rt.log('warn', `get_emoji_likes failed for ${chatKey}/${messageId}/${reaction.emojiId}: ${clipUtf8(String(error?.message ?? error), 200)}`)
          }
        }
        users = users.slice(0, reaction.count)
        for (const user of users) {
          if (user.name === undefined) {
            const name = await this.#reactionActorName(chatKey, user.userId)
            if (name !== undefined) user.name = name
          }
        }
        next.push({
          ...reaction,
          ...(users.length > 0 ? { users } : {}),
        })
      }
      const snapshot = normalizeStoredReactions(mergeKnownReactionUsers(previous.reactions ?? [], next))
      const changed = this.rt.historyStore.setMessageReactions(chatKey, messageId, snapshot)
      if (changed) {
        this.rt.log('info', `emoji reactions updated for ${chatKey}/${messageId}: ${snapshot.map(item => `${item.emoji}x${item.count}`).join(', ') || 'none'}`)
      }
      return changed
    })()
    const wrapped = task.finally(() => {
      if (this.reactionRefreshes.get(key) === wrapped) this.reactionRefreshes.delete(key)
    })
    this.reactionRefreshes.set(key, wrapped)
    return await wrapped
  }

  /** @param {string} chatKey @param {string} userId */
  async #reactionActorName(chatKey, userId) {
    if (this.rt.historyStore === undefined || !/^[1-9]\d*$/.test(userId)) return undefined
    try {
      const local = this.rt.historyStore.search({ chat: chatKey, sender: userId, limit: 1 }).messages[0]
      if (local !== undefined && typeof local.senderName === 'string' && local.senderName.trim().length > 0) {
        return local.senderName.trim()
      }
      const anyChat = this.rt.historyStore.search({ sender: userId, limit: 1 }).messages[0]
      if (anyChat !== undefined && typeof anyChat.senderName === 'string' && anyChat.senderName.trim().length > 0) {
        return anyChat.senderName.trim()
      }
    } catch { /* the numeric user id still identifies the actor */ }
    return undefined
  }

  /**
   * Read and shape unreported reaction snapshots for the listed chats.
   * @param {string[]} chatKeys
   */
  async pendingReactionsForChats(chatKeys) {
    if (this.rt.historyStore === undefined) return []
    const rows = []
    for (const chatKey of [...new Set(chatKeys)]) {
      if (typeof chatKey !== 'string' || chatKey.length === 0) continue
      try {
        for (const row of this.rt.historyStore.pendingReactionMessages(chatKey, 10)) {
          if (!Array.isArray(row.reactions) || row.reactions.length === 0) continue
          rows.push({
            chatKey,
            messageId: row.messageId,
            shownReactions: row.reactions,
            target: {
              chatKey,
              messageId: row.messageId,
              senderId: row.senderId,
              senderName: row.senderName,
              isSelf: row.isSelf === true,
              timeMs: row.timeMs,
              text: row.text,
            },
            reactions: row.reactions,
          })
        }
      } catch (error) {
        this.rt.log('warn', `could not read pending emoji reactions for ${chatKey}: ${clipUtf8(String(error?.message ?? error), 300)}`)
      }
    }
    rows.sort((a, b) => (a.target.timeMs ?? 0) - (b.target.timeMs ?? 0)
      || a.messageId.localeCompare(b.messageId))
    return rows.slice(0, 20)
  }

  /** @param {any[]} rows */
  async markReactionRowsDelivered(rows) {
    if (!Array.isArray(rows) || rows.length === 0 || this.rt.historyStore === undefined) return
    for (const row of rows) {
      try {
        this.rt.historyStore.markReactionsDelivered(row.chatKey, row.messageId, row.shownReactions)
      } catch (error) {
        this.rt.log('warn', `could not mark emoji reactions delivered for ${row.chatKey}/${row.messageId}: ${clipUtf8(String(error?.message ?? error), 200)}`)
      }
    }
  }
}