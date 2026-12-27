/** qq_chat and qq_memory: the supervisor's QQ-facing tools. */

import { defineRuntimeTool, intArg, stringArg } from './common.js'

/**
 * @param {any} runtime
 */
export function buildQqTools(runtime) {
  const qqChat = defineRuntimeTool({
    runtime,
    name: 'qq_chat',
    description: [
      'Talk to QQ chats and inspect the QQ message ledger. This is the ONLY way your words reach QQ; your ordinary final answer stays in this DSH session.',
      'Actions:',
      '- chats: list known QQ chats with their chat key (private:<uin> or group:<gid>), kind, name and last activity.',
      '- send: send text and/or one cached sticker to one chat. Required: chat, plus text or sticker. Optional: sticker (a name or file name from the qq_sticker cache; sent as a real QQ image/sticker segment), reply_to (a recorded message_id of the same chat, quoted), at (QQ user ids to really mention in a group; only group chats), allow_long (boolean; legacy compatibility only, can be omitted). STYLE HARD GATE IS OFF BY DEFAULT: ordinary text has no per-message length cap and no consecutive-text cap; text sends are never rejected for style. The optional volatile setting styleGateEnabled can restore the old gate; only while it is true do styleMaxChars (default 40) and styleMaxConsecutiveText (default 3) apply, and allow_long waive the length cap only. Confirmed text sends are archived as before. Long text may still be split into OneBot parts by the existing transport limit. The returned status is confirmed, partial, failed or uncertain; uncertain means the send may or may not have happened, so verify before resending. Successful sends (confirmed/partial) return a signed stickerCombo. For sticker sends, consecutive pure sends of the same image (matched by image bytes, not sticker name) count 1, 2, 3...; a different image or a caption with a sticker starts at 1. A successful text-only send, send_file, send_poke or recall is a miss: the first miss after a positive streak sets it to 0, then consecutive misses in that chat go -1, -2, -3... (a chat with no record starts at 0 on its first miss); any later sticker send restarts positive at 1. stickerCombo is informational only and never blocks sending; the signed count is persisted per chat across restarts. Failed/uncertain actions do not change it, and replaying a cached receipt does not advance it again.',
      '- send THOUGHT-SIDE PASSIVE RECALL (text-bearing sends only): before a qq_chat send tool call is admitted, the plugin automatically searches the existing MEMORY.md and group-slang indexes using this step\'s reasoning as the query (focused chunks when the reasoning is long, memory<=3 and slang<=1 returned). If that step has no reasoning, the outgoing text is used with the same calibrated thresholds. On a hit, the affected qq_chat send tool calls are withheld from the assistant response before they reach you as tool results: the response commits with reasoning/text only, nothing is sent, and no send receipt exists. The matched entries (title/term, meaning snippet, source file, line, similarity, exactTermMatch, querySource) are injected as a separate user-role <qq-send-memory-recall> message before your next step; read it, then resend only the withheld call(s) listed in that recall (same arguments or corrected). Earlier confirmed/partial sends are unaffected and must not be resent. At most one recall per turn/chat: after a hit, further qq_chat send calls for that chat in the same turn go straight out without another recall (even if new reasoning matches); a new turn re-enables it. Once a send for that chat has passed through in a turn, later sends without reasoning skip the text fallback (deliberate reasoning hits still apply), avoiding unrelated matches on short follow-ups. No hit, timeout, search error or skipped fallback passes the original model stream and tool call through unchanged; the send receipt stays clean. Pure sticker sends, send_file and send_poke are not checked. This recall is automatic; do not call qq_memory as a substitute.',
      'Interruption semantics (qq_chat send/send_file/send_poke): if a new incoming QQ message cancels this turn after the tool call started, DSH may still flag the call ABORTED/isError. The model-visible content is then replaced from the durable receipt with JSON status:"interrupted", delivery:"confirmed"|"partial"|"uncertain"|"not_confirmed"|"unknown", messageIds/parts, retryAdvice and a notice. delivery:"confirmed" means OneBot already confirmed delivery: DO NOT resend. "partial" means only the listed parts were confirmed: do not resend the whole message. "uncertain"/"unknown"/"not_confirmed" mean check qq_chat search (chat + isSelf=true recent messages) before retrying. A turn interruption is a normal wakeup, not proof of a send failure; only an error with no delivery confirmation should be investigated by checking the archive.',
      '- send_file: send a local regular file as a QQ private file or group file (NapCat upload_private_file / upload_group_file). Required: chat and file (local path; relative paths resolve against the current working directory). Optional: name (display filename; defaults to the file basename and must not contain path separators). Private chats send directly to the peer; group chats upload into group files. A file is allowed only when the current QQ envelope is entirely from the owner, or when the target is the owner\'s private chat; non-owner envelopes, mixed digests and non-QQ notifications cannot send local files elsewhere. The returned status is confirmed, failed or uncertain; only confirmed uploads are archived with isSelf. Timeouts may still have uploaded, and this action has no automatic retry. If interrupted after start, the same interrupted/delivery receipt content described under send is returned; a confirmed interrupted upload must not be repeated.',
      '- send_poke: send a poke instead of a message (NapCat extension action send_poke). Required: chat; for a group, also user_id (the QQ to poke). In a private chat the target is the chat peer and user_id may be omitted. Poke only when it is a fitting response, such as poking back someone who poked you; do not start a poke loop or poke yourself. The result is confirmed or uncertain, and the call is not idempotent: a timeout may already have poked, so do not blindly retry.',
      '- react: add or remove an emoji reaction on one message (NapCat set_msg_emoji_like), so you never call OneBot directly. Required: chat, message_id (the message to react to, in that same chat) and emoji. emoji accepts a QQ face name (爱心/赞/微笑/OK/握手, optional leading /), a numeric emoji_id (66=爱心, 76=赞), or a single Unicode emoji (😂/👍); names resolve through a built-in map, do not guess ids. Optional set (boolean, default true): true adds the reaction, false removes it. The message is verified to belong to the chat before reacting. Permission follows qq_chat history/search scope: the owner envelope may react in any chat; a non-owner only in their own private chat or the group of the current message. Reactions are idempotent. Returns status confirmed (with chat/message_id/emoji/emoji_id/emoji_type/set) or uncertain on timeout/disconnect; it does not send a message, archive a row, or change stickerCombo.',
      '- accept_group_invite: accept a pending QQ group invitation through set_group_add_request (sub_type="invite", approve=true). This changes group membership and is owner-only: the current QQ message must be a direct owner private chat or an owner-addressed <qq-message>; non-owner messages, group digests (even owner-only ones) and non-QQ notices are rejected. Pass flag (the invite msgseq/flag from a qun.invite card URL) and optionally group_id to verify the target and avoid re-accepting when already a member. When the owner forwards a qun.invite card in a private chat or an owner-only @, the plugin auto-accepts it and puts the result in that incoming message, so do not call this again for that card. Returns confirmed/failed/uncertain; membership is checked with get_group_list.',
      '- recall: retract one QQ message in a group or private chat through delete_msg. Required: chat (group:<群号> or private:<QQ号>) and message_id. Owner-only: the current QQ message must be a direct owner private chat or an owner-addressed <qq-message>; non-owner messages, group digests (even owner-only ones) and non-QQ notices are rejected with RECALL_FORBIDDEN. The plugin first proves the message belongs to that chat and whether the bot sent it, using the local archive or get_msg. Recalling the bot\'s own message needs no group-admin lookup; recalling another member\'s group message still requires the bot to be owner/admin (GROUP_ADMIN_REQUIRED, details.reason=other_message_requires_admin). A private chat only allows recalling the bot\'s own messages. delete_msg still meets QQ\'s ~2-minute self-recall window; failures classify recall_window_expired, recall_uncertain or recall_failed and preserve the real NapCat error/retcode/wording. qq_group_admin recall remains as a compatibility alias and delegates to this same implementation.',
      '- history: read recent messages of one chat (limit, default 20, max 100). By default reads the bounded plugin ledger, which includes attachment ids and local paths. Set source to "remote" to ask the connected OneBot implementation for server-side QQ history (latest messages; pass message_seq from a returned item to page older). Remote messages include self-authored messages and attachment metadata that can be passed to qq_media.',
      '- search: search the persistent message archive (all accepted group/private inbound messages plus successfully sent supervisor messages, not just the recent ledger). Default mode="keyword": query is a case-insensitive literal substring of message text. Optional filters: chat, sender (QQ id), after and before (half-open time range; ISO date/time or epoch milliseconds). Returns newest first with time, timeIso, sender, text, isSelf (true for messages sent by the supervisor), reply relation and attachment metadata. Paginate with limit (default 20, max 100) and offset; total/hasMore/nextOffset are returned. Use this for old messages beyond the ledger or remote cache. Only the owner may search all chats; a non-owner must pass their own private chat or the chat of their current message and cannot search other private chats. Search is read-only.',
      '- search with mode="semantic": local BGE semantic search over the same full archive across all archived chats (owner scope; non-owner keeps the allowed-chat restriction). query is a natural-language question or phrase, not a literal substring; optional min_similarity (0-1, default 0.45), the same chat/sender/after/before filters, and limit/offset (offset+limit <=100). Each result keeps the normal message shape plus similarity, keywordScore, score, and (for long messages) chunkIndex/chunkCount. The local index is built/updated in the background; a newly archived message may take a few moments to become searchable. Other sessions cannot call this tool.',
      'Use exact chat keys from incoming <qq-message>/<qq-digest> envelopes or from chats; never guess or reuse a key for a different chat.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['chats', 'send', 'recall', 'react', 'send_file', 'send_poke', 'accept_group_invite', 'history', 'search'], description: 'chats | send | recall | react | send_file | send_poke | accept_group_invite | history | search' },
        chat: { type: 'string', description: 'Target chat key such as group:123456 or private:10001. Required for send/recall/react/send_file/history and for non-owner search; optional owner search filter.' },
        text: { type: 'string', description: 'Message text for send. Plain text; Markdown is not rendered by QQ. Optional when sticker is provided.' },
        allow_long: { type: 'boolean', description: 'Legacy compatibility only; can be omitted. Style hard gate is off by default so it has no effect. If the owner explicitly enables styleGateEnabled, true waives only the styleMaxChars length cap, never the styleMaxConsecutiveText consecutive-text cap.' },
        sticker: { type: 'string', description: 'Optional cached sticker name or file name from qq_sticker list. Sent as an image segment with sub_type=1.' },
        file: { type: 'string', description: 'For send_file only: local path of a regular file to upload. Relative paths resolve against the supervisor session\'s current working directory.' },
        name: { type: 'string', description: 'For send_file only: optional display filename; defaults to the file basename. It must be a name, not a path.' },
        user_id: { anyOf: [{ type: 'string' }, { type: 'integer' }], description: 'For send_poke only: target QQ user id. Required for a group poke; optional for a private poke (must be the chat peer if given).' },
        flag: { anyOf: [{ type: 'string' }, { type: 'integer' }], description: 'For accept_group_invite: the pending-invite flag, which for a qun.invite card is the msgseq query parameter in its jumpUrl.' },
        group_id: { anyOf: [{ type: 'string' }, { type: 'integer' }], description: 'For accept_group_invite: optional expected group number (the groupcode from the card URL). Used to verify the joined group and skip an already-accepted invite.' },
        reply_to: { type: 'string', description: 'Optional message_id in the same chat to quote.' },
        message_id: { anyOf: [{ type: 'string' }, { type: 'integer' }], description: 'For recall: the message id to retract. For react: the message id to add/remove an emoji reaction on (must belong to chat). Pass large QQ ids as strings.' },
        emoji: { type: 'string', description: 'For react: the reaction emoji. A QQ face name (爱心/赞/微笑/OK/握手, optional leading /), a numeric emoji_id (66=爱心, 76=赞), or a single Unicode emoji (😂/👍). Names use a built-in map; do not guess ids.' },
        set: { type: 'boolean', description: 'For react: true (default) adds the reaction, false removes it.' },
        at: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional QQ user ids to mention as real @ in a group send.',
        },
        limit: { type: 'integer', description: 'Maximum chats (chats, default 100) or messages (history/search, default 20, max 100).' },
        offset: { type: 'integer', description: 'For search: number of matching messages to skip for pagination (default 0).' },
        sender: {
          anyOf: [{ type: 'string' }, { type: 'integer' }],
          description: 'For search: exact sender QQ id filter.',
        },
        query: {
          type: 'string',
          description: 'For search: in mode="keyword" (default), case-insensitive literal substring of the archived message text (whitespace only means no keyword filter); in mode="semantic", a required natural-language question/phrase.',
        },
        mode: {
          type: 'string',
          enum: ['keyword', 'semantic'],
          description: 'For search: keyword (default, existing exact substring/pagination behavior) or semantic (local BGE recall over the full archive).',
        },
        min_similarity: {
          type: 'number',
          description: 'For search mode="semantic": optional cosine floor between 0 and 1 (default 0.45).',
        },
        after: {
          anyOf: [{ type: 'string' }, { type: 'integer' }],
          description: 'For search: inclusive lower time bound as epoch milliseconds or ISO/date-time string; bare YYYY-MM-DD is local midnight.',
        },
        before: {
          anyOf: [{ type: 'string' }, { type: 'integer' }],
          description: 'For search: exclusive upper time bound as epoch milliseconds or ISO/date-time string; bare YYYY-MM-DD is local midnight.',
        },
        source: {
          type: 'string',
          enum: ['ledger', 'remote'],
          description: 'For history: ledger (default, bounded plugin-local recent records) or remote (OneBot server history).',
        },
        message_seq: {
          type: 'string',
          description: 'For history source=remote: start at this message_seq (shown on returned remote messages) to page older messages.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async handler(args, exec) {
      const action = stringArg(args.action, 'action')
      if (action === 'chats') {
        const limit = intArg(args.limit, 'limit', { min: 1, max: 200, default: 100 })
        return { chats: runtime.listChats(limit) }
      }
      if (action === 'history') {
        const chat = stringArg(args.chat, 'chat')
        const limit = intArg(args.limit, 'limit', { min: 1, max: 100, default: 20 })
        const source = args.source === undefined || args.source === null ? 'ledger' : stringArg(args.source, 'source')
        if (source === 'remote') {
          const messageSeq = args.message_seq === undefined || args.message_seq === null
            ? undefined
            : String(args.message_seq)
          if (messageSeq !== undefined && messageSeq.trim().length === 0) {
            throw new Error('message_seq must not be empty')
          }
          return {
            chat,
            source: 'remote',
            messages: await runtime.fetchRemoteHistory(chat, {
              limit,
              ...(messageSeq === undefined ? {} : { messageSeq: messageSeq.trim() }),
            }),
          }
        }
        if (source !== 'ledger') throw new Error('source must be "ledger" or "remote"')
        return { chat, source: 'ledger', messages: runtime.getHistory(chat, limit) }
      }
      if (action === 'search') {
        const chat = args.chat === undefined || args.chat === null ? undefined : stringArg(args.chat, 'chat')
        const query = args.query === undefined || args.query === null
          ? undefined
          : stringArg(args.query, 'query', { nonEmpty: false })
        const limit = intArg(args.limit, 'limit', { min: 1, max: 100, default: 20 })
        const offset = intArg(args.offset, 'offset', { min: 0, max: 1_000_000, default: 0 })
        const mode = args.mode === undefined || args.mode === null ? 'keyword' : stringArg(args.mode, 'mode')
        if (mode !== 'keyword' && mode !== 'semantic') throw new Error('mode must be "keyword" or "semantic"')
        let minSimilarity
        if (args.min_similarity !== undefined && args.min_similarity !== null) {
          if (typeof args.min_similarity !== 'number' || !Number.isFinite(args.min_similarity)
            || args.min_similarity < 0 || args.min_similarity > 1) {
            throw new Error('min_similarity must be a number between 0 and 1')
          }
          minSimilarity = args.min_similarity
        }
        return runtime.searchHistory({
          ...(chat === undefined ? {} : { chat }),
          ...(query === undefined ? {} : { query }),
          ...(mode === 'keyword' ? {} : { mode }),
          ...(minSimilarity === undefined ? {} : { min_similarity: minSimilarity }),
          ...(args.sender === undefined || args.sender === null ? {} : { sender: args.sender }),
          ...(args.after === undefined || args.after === null ? {} : { after: args.after }),
          ...(args.before === undefined || args.before === null ? {} : { before: args.before }),
          limit,
          offset,
        })
      }
      if (action === 'send_file') {
        const chat = stringArg(args.chat, 'chat')
        const file = stringArg(args.file, 'file')
        const name = args.name === undefined || args.name === null ? undefined : stringArg(args.name, 'name')
        return runtime.sendFile({
          chat,
          file,
          ...(name === undefined ? {} : { name }),
          agent: exec.agent,
          callId: exec.callId,
        })
      }
      if (action === 'send_poke') {
        const chat = stringArg(args.chat, 'chat')
        return runtime.sendPoke({
          chat,
          ...(args.user_id === undefined || args.user_id === null ? {} : { userId: args.user_id }),
        })
      }
      if (action === 'recall') {
        const chat = stringArg(args.chat, 'chat')
        const messageId = typeof args.message_id === 'number'
          ? args.message_id
          : stringArg(args.message_id, 'message_id')
        return await runtime.recallMessage({ chat, messageId })
      }
      if (action === 'react') {
        const chat = stringArg(args.chat, 'chat')
        const messageId = typeof args.message_id === 'number'
          ? args.message_id
          : stringArg(args.message_id, 'message_id')
        const emoji = stringArg(args.emoji, 'emoji')
        if (args.set !== undefined && args.set !== null && typeof args.set !== 'boolean') {
          throw new Error('set must be a boolean (true adds, false removes)')
        }
        return runtime.reactToMessage({
          chat,
          messageId,
          emoji,
          ...(args.set === undefined || args.set === null ? {} : { set: args.set }),
        })
      }
      if (action === 'accept_group_invite') {
        return runtime.acceptGroupInvite({
          ...(args.flag === undefined || args.flag === null ? {} : { flag: args.flag }),
          ...(args.group_id === undefined || args.group_id === null ? {} : { groupId: args.group_id }),
        })
      }
      if (action === 'send') {
        const chat = stringArg(args.chat, 'chat')
        const text = args.text === undefined || args.text === null ? '' : stringArg(args.text, 'text', { nonEmpty: false })
        const sticker = args.sticker === undefined || args.sticker === null ? undefined : stringArg(args.sticker, 'sticker')
        if (text.trim().length === 0 && sticker === undefined) throw new Error('send requires text or sticker')
        const replyTo = args.reply_to === undefined ? undefined : stringArg(args.reply_to, 'reply_to')
        if (args.at !== undefined && !Array.isArray(args.at)) throw new Error('at must be an array of QQ ids')
        const sendInput = {
          chat,
          text,
          allowLong: args.allow_long === true,
          ...(sticker === undefined ? {} : { sticker }),
          ...(replyTo === undefined ? {} : { replyTo }),
          ...(args.at === undefined ? {} : { at: args.at }),
          callId: exec.callId,
          signal: exec.signal,
        }
        return runtime.sendQQ(sendInput)
      }
      throw new Error(`unknown qq_chat action: ${action}`)
    },
  })

  const qqMemory = defineRuntimeTool({
    runtime,
    name: 'qq_memory',
    description: [
      'Read, edit, or semantically search your curated long-term memory (MEMORY.md in your workspace). The current file is also included in your system prompt, bounded in size; the file remains the truth source.',
      '记录约定：新梗一律用 slang_append 写群梗摘录.md（梗表），不要写进 MEMORY.md；MEMORY 只记人、偏好、约定、待办。',
      'Actions: read (return the whole memory); append (append text to MEMORY.md only, at the end); slang_append (append Markdown table row(s) to 群梗摘录.md and refresh the slang index); search (local semantic recall over MEMORY.md and the separate group-slang table); reindex (force-refresh the derived source index without editing either source); status (show per-source index/model paths, freshness, chunk counts). The replace action has been removed; to change existing entries use edit or apply_patch on the file (or the workspace editor), never rewrite MEMORY.md with append.',
      'slang_append: required text is the complete Markdown table row(s) to append to 群梗摘录.md. It writes only that file, does not touch MEMORY.md, then automatically refreshes the slang semantic index. It returns ok, action:"slang_append", source:"slang", file, added, bytes, chunks, fresh, rebuilt, newChunks and reusedChunks; if the write succeeded but index refresh failed, ok stays true, fresh is false and indexError explains. The slang file must already exist with a Markdown table header (词条/含义). read/append never modify the slang table.',
      'MEMORY.md and the separate group-slang Markdown table are independent sources with separate index files. search defaults to source="all" and returns per-hit source labels; use source="memory" or source="slang" to filter. reindex accepts source="all" (default), "memory", or "slang". read/append continue to edit MEMORY.md only; use slang_append for 群梗摘录.md. replace is removed.',
      'search is read-only and runs locally on CPU with a small Chinese embedding model (ONNX, no cloud embedding or API). It embeds the query once and returns up to top_k relevant chunks merged from the selected source(s). MEMORY.md ranks with 0.85*semantic + 0.15*keywordScore; slang ranks with 0.65*semantic + 0.35*lexical, where a complete slang term/alias match earns full lexical. Each hit includes source, title/term, headingPath, lineStart/lineEnd (1-based), optional dateHint/timeHint/statusHint or slang section, the complete chunk text, and similarity, keywordScore and score. Defaults: source=all, top_k=5, min_similarity=0.45, mode=hybrid. min_similarity filters semantic similarity; hybrid adds a keyword contribution to ordering, while mode=semantic uses pure semantic ordering. Source indexes are derived and automatically refreshed when their own file changes; nothing is removed from either source file. Automatic recall uses separate slang thresholds and a bounded slang quota (see autoMemoryRecallSlang* settings).',
      'Keep durable facts about people, preferences, agreements and open threads; never store tokens, passwords or other credentials. No memory text or query is sent to any remote service by this search. The local model only runs when search/reindex needs embeddings; status does not load it.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['read', 'append', 'slang_append', 'search', 'reindex', 'status'] },
        text: { type: 'string', description: 'Text for append (MEMORY.md only, added at the end) or slang_append (complete Markdown table row(s) for 群梗摘录.md).' },
        query: { type: 'string', description: 'Natural-language query for search (required for search).' },
        top_k: { type: 'integer', description: 'Number of semantic search hits to return, 1–20 (default 5).' },
        min_similarity: { type: 'number', description: 'Minimum semantic cosine similarity in [0,1] for a hit (default 0.45).' },
        mode: { type: 'string', enum: ['hybrid', 'semantic'], description: 'Ranking mode for search: hybrid (semantic + light keyword boost) or semantic only. Default hybrid.' },
        source: { type: 'string', enum: ['all', 'memory', 'slang'], description: 'For search/reindex only: both sources (default all), MEMORY.md only, or the separate group-slang table only. read/append remain MEMORY.md-only; replace has been removed; slang_append always writes 群梗摘录.md (source may be omitted or slang).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async handler(args) {
      const action = stringArg(args.action, 'action')
      if (!['read', 'append', 'slang_append', 'search', 'reindex', 'status'].includes(action)) {
        throw new Error(`unknown qq_memory action: ${action}`)
      }
      const source = args.source === undefined || args.source === null ? 'all' : stringArg(args.source, 'source')
      if (!['all', 'memory', 'slang'].includes(source)) throw new Error('source must be all, memory, or slang')
      if (source !== 'all' && action !== 'search' && action !== 'reindex' && !(action === 'slang_append' && source === 'slang')) {
        throw new Error('source filter applies only to search/reindex; read/append edit MEMORY.md only, and slang_append writes only the slang table')
      }
      if (action === 'read') return runtime.memoryRead()
      if (action === 'append') {
        const text = stringArg(args.text, 'text')
        return runtime.memoryAppend(text)
      }
      if (action === 'slang_append') {
        const text = stringArg(args.text, 'text')
        return await runtime.memorySlangAppend(text)
      }
      if (action === 'search') {
        const query = stringArg(args.query, 'query')
        const topK = intArg(args.top_k, 'top_k', { min: 1, max: 20, default: 5 })
        let minSimilarity = 0.45
        if (args.min_similarity !== undefined && args.min_similarity !== null) {
          if (typeof args.min_similarity !== 'number' || !Number.isFinite(args.min_similarity) || args.min_similarity < 0 || args.min_similarity > 1) {
            throw new Error('min_similarity must be a number between 0 and 1')
          }
          minSimilarity = args.min_similarity
        }
        const mode = args.mode === undefined || args.mode === null ? 'hybrid' : stringArg(args.mode, 'mode')
        if (mode !== 'hybrid' && mode !== 'semantic') throw new Error('mode must be hybrid or semantic')
        return runtime.memorySearch({ query: query.trim(), topK, minSimilarity, mode, source })
      }
      if (action === 'reindex') {
        return runtime.memoryReindex({ source })
      }
      if (action === 'status') return runtime.memorySearchStatus()
      throw new Error(`unknown qq_memory action: ${action}`)
    },
  })

  // DSH's pipeline cannot return isError:false after caller cancellation; a
  // last-mile content finalizer can still replace the canonical abort text
  // with the receipt's actual delivery state for started QQ actions.
  qqChat.finalizeContent = (exec, result) => runtime.finalizeQqChatToolContent(exec, result)

  return [qqChat, qqMemory]
}
