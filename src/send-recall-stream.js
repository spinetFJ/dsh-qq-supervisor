/**
 * DSH plugin middleware for thought-side memory recall before qq_chat send.
 *
 * DSH commits one assistant/message containing both reasoning and tool calls,
 * so injecting context after that commit can never precede the qq_chat call in
 * the transcript. This middleware rather wraps the supervisor's `llm/stream`
 * waterfall: it accumulates the stream's reasoning, holds tool-call blocks
 * until the response is complete, and, on a recall hit, does not pass the
 * affected qq_chat send tool call to the agent. The assistant message then
 * commits with its reasoning/text only; we queue the recall as next-step
 * context after that commit. DSH starts another model step in the same turn,
 * the model sees the recall, and only then (re)issues qq_chat send.
 *
 * Only main supervisor agent-loop requests are touched (matching session,
 * declared purpose absent, and the qq_chat tool advertised). Other sessions
 * and extension LLM calls pass straight through. Nothing memory-related is
 * returned in a qq_chat send receipt.
 */

import { parseChatKey } from './lib/keys.js'
import { DSH_EVENTS, subscribe } from './dsh/events.js'

const TARGET_TOOL = 'qq_chat'
const STOP_REASON = Object.freeze({ kind: 'stop' })

function safeParseJson(text) {
  if (typeof text !== 'string' || text.trim().length === 0) return undefined
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function parseChatForRecall(value) {
  if (typeof value !== 'string') return undefined
  try {
    const chat = parseChatKey(value)
    return { raw: value, key: `${chat.kind}:${chat.id}` }
  } catch {
    return undefined
  }
}

/**
 * Keep provider replay metadata index-aligned after tool-call blocks are
 * removed from the assistant response. Unknown envelope shapes are dropped
 * rather than passed on with stale block positions.
 */
function filterReplayState(envelope, blockOrder, droppedIndices) {
  if (envelope === undefined || envelope === null || typeof envelope !== 'object') return undefined
  if (!Array.isArray(envelope.blocks)) return undefined
  if (envelope.blocks.length !== blockOrder.length) return undefined
  const blocks = envelope.blocks.filter((_, position) => !droppedIndices.has(blockOrder[position]))
  if (blocks.length === envelope.blocks.length) return envelope
  return { ...envelope, blocks }
}

export class SendRecallStream {
  /**
   * @param {{
   *   ctx: any,
   *   getSessionId: () => string | undefined,
   *   getCurrentTurn: () => number | undefined,
   *   getAgent?: (sessionId: string) => any,
   *   recall: { check: (input: any) => Promise<any>, release: (turn: number, chatKeys: Iterable<string>) => void, reset?: () => void },
   *   log?: (level: string, message: string) => void,
   * }} options
   */
  constructor(options) {
    this.ctx = options.ctx
    this.getSessionId = options.getSessionId
    this.getCurrentTurn = options.getCurrentTurn
    this.getAgent = typeof options.getAgent === 'function' ? options.getAgent : () => undefined
    this.recall = options.recall
    this.log = typeof options.log === 'function' ? options.log : () => {}
    this.pending = new Map()
    // Chats that already had a non-intercepted send pass through in a turn.
    // Used only to avoid low-confidence text-fallback recalls on follow-ups.
    this.sentChats = new Map()
    this.offStream = undefined
    this.offSessionEvent = undefined
    this.offTurnStopping = undefined
  }

  install() {
    if (this.offStream !== undefined) return
    this.offStream = subscribe(
      this.ctx,
      DSH_EVENTS.llmStream,
      (options, next) => this.onStream(options, next),
      { global: true, prepend: true },
    )
    this.offSessionEvent = subscribe(
      this.ctx,
      DSH_EVENTS.sessionEvent,
      (session, event) => this.onSessionEvent(session, event),
      { global: true },
    )
    this.offTurnStopping = subscribe(
      this.ctx,
      DSH_EVENTS.agentTurnStopping,
      payload => this.onTurnStopping(payload),
      { global: true },
    )
  }

  dispose() {
    try { this.offStream?.() } catch { /* ignore */ }
    try { this.offSessionEvent?.() } catch { /* ignore */ }
    try { this.offTurnStopping?.() } catch { /* ignore */ }
    this.offStream = undefined
    this.offSessionEvent = undefined
    this.offTurnStopping = undefined
    this.pending.clear()
    this.sentChats.clear()
    this.recall.reset?.()
  }

  #key(sessionId, turn) {
    return `${String(sessionId)}:${String(turn)}`
  }

  #markSent(sessionId, turn, chatKey) {
    const key = this.#key(sessionId, turn)
    let chats = this.sentChats.get(key)
    if (chats === undefined) {
      chats = new Set()
      this.sentChats.set(key, chats)
    }
    chats.add(chatKey)
  }

  #hasSent(sessionId, turn, chatKey) {
    return this.sentChats.get(this.#key(sessionId, turn))?.has(chatKey) === true
  }

  #isTargetRequest(options) {
    const sessionId = this.getSessionId()
    if (sessionId === undefined || sessionId === null || sessionId === '') return false
    if (String(options?.sessionId ?? '') !== String(sessionId)) return false
    // Main agent-loop requests carry no declared purpose; compaction, title and
    // other extension calls do. The supervisor's main request also advertises
    // qq_chat in its tool list.
    if (options?.purpose !== undefined) return false
    if (!Array.isArray(options?.tools) || !options.tools.some(tool => tool?.name === TARGET_TOOL)) return false
    return Number.isSafeInteger(this.getCurrentTurn())
  }

  onStream(options, next) {
    if (!this.#isTargetRequest(options)) return next()
    return this.#transform(next(), String(options.sessionId), this.getCurrentTurn())
  }

  #reasoningFromBlocks(blockOrder, blockTypes, reasoningByIndex) {
    return blockOrder
      .filter(index => blockTypes.get(index) === 'reasoning')
      .map(index => (reasoningByIndex.get(index) ?? '').trim())
      .filter(text => text.length > 0)
      .join('\n')
      .trim()
  }

  /**
   * @param {AsyncIterable<any>} source
   * @param {string} sessionId
   * @param {number} turn
   */
  async *#transform(source, sessionId, turn) {
    const blockOrder = []
    const blockTypes = new Map()
    const reasoningByIndex = new Map()
    const buffered = []
    let holding = false

    const noteBlock = (index, type) => {
      if (index === undefined || index === null) return
      if (!blockTypes.has(index)) {
        blockTypes.set(index, type)
        blockOrder.push(index)
      }
    }

    for await (const chunk of source) {
      if (chunk?.type === 'block-start') {
        noteBlock(chunk.index, chunk.blockType)
        if (!holding && chunk.blockType === 'tool-call') holding = true
      } else if (chunk?.type === 'block-end') {
        noteBlock(chunk.index, chunk.block?.type)
        if (chunk.block?.type === 'reasoning'
          && !reasoningByIndex.has(chunk.index)
          && typeof chunk.block.text === 'string') {
          reasoningByIndex.set(chunk.index, chunk.block.text)
        }
      } else if (chunk?.type === 'reasoning-delta') {
        noteBlock(chunk.index, 'reasoning')
        if (typeof chunk.text === 'string') {
          reasoningByIndex.set(chunk.index, (reasoningByIndex.get(chunk.index) ?? '') + chunk.text)
        }
      }
      if (holding) buffered.push(chunk)
      else yield chunk
    }

    if (!holding) return

    const finish = [...buffered].reverse().find(chunk => chunk?.type === 'finish')
    const finishKind = finish?.reason?.kind
    if (finish === undefined || finishKind === 'error' || finishKind === 'aborted' || finishKind === 'max-tokens') {
      yield* buffered
      return
    }

    const toolBlockIndices = blockOrder.filter(index => blockTypes.get(index) === 'tool-call')
    const toolEnds = buffered.filter(chunk => chunk?.type === 'block-end' && chunk.block?.type === 'tool-call')
    const completeToolIndices = new Set(toolEnds.map(chunk => chunk.index))
    // Only rewrite a response whose every tool call block is complete. A
    // malformed/partial stream passes through unchanged; blockers should not
    // guess about tool arguments.
    if (toolBlockIndices.some(index => !completeToolIndices.has(index))) {
      yield* buffered
      return
    }

    const candidates = []
    for (const end of toolEnds) {
      if (end.block?.name !== TARGET_TOOL) continue
      const args = safeParseJson(end.block.arguments)
      if (args?.action !== 'send') continue
      const chat = parseChatForRecall(args.chat)
      if (chat === undefined) continue
      candidates.push({
        index: end.index,
        chat: chat.raw,
        chatKey: chat.key,
        text: typeof args.text === 'string' ? args.text : '',
        rawArguments: typeof end.block.arguments === 'string'
          ? end.block.arguments
          : JSON.stringify(end.block.arguments ?? {}),
      })
    }
    if (candidates.length === 0) {
      yield* buffered
      return
    }

    const reasoning = this.#reasoningFromBlocks(blockOrder, blockTypes, reasoningByIndex)
    const hitChats = new Set()
    const messages = []
    const candidatesByChat = new Map()
    for (const candidate of candidates) {
      const list = candidatesByChat.get(candidate.chatKey) ?? []
      list.push(candidate)
      candidatesByChat.set(candidate.chatKey, list)
    }
    for (const candidate of candidates) {
      if (hitChats.has(candidate.chatKey)) continue
      if (candidate.text.trim().length === 0) continue
      // A no-reasoning send after this chat already had a send pass through in
      // the same turn is usually a short follow-up. Using only its text as a
      // semantic query produced unrelated hits (e.g. a price comparison for a
      // joke line); keep text fallback for the first send/Turn instead.
      if (reasoning.length === 0 && this.#hasSent(sessionId, turn, candidate.chatKey)) continue
      let result
      try {
        result = await this.recall.check({
          chat: candidate.chat,
          text: candidate.text,
          reasoning,
          turn,
          withheldCalls: (candidatesByChat.get(candidate.chatKey) ?? [candidate]).map(item => item.rawArguments),
        })
      } catch (error) {
        this.log('warn', `send-side memory recall check failed; original model stream continues: ${String(error?.message ?? error)}`)
        continue
      }
      if (result?.kind !== 'hit') continue
      hitChats.add(candidate.chatKey)
      if (result.message !== undefined) {
        messages.push({ chatKey: candidate.chatKey, message: result.message })
      }
    }
    if (messages.length === 0) {
      for (const candidate of candidates) this.#markSent(sessionId, turn, candidate.chatKey)
      yield* buffered
      return
    }

    // Once one qq_chat send in this response hits, hold every qq_chat send to
    // that chat in the same response, including a sticker/caption sibling or
    // a later duplicate, so none slips out before the model reads the recall.
    const dropIndices = new Set()
    for (const candidate of candidates) {
      if (hitChats.has(candidate.chatKey)) dropIndices.add(candidate.index)
    }
    for (const candidate of candidates) {
      if (!hitChats.has(candidate.chatKey)) this.#markSent(sessionId, turn, candidate.chatKey)
    }
    this.#queuePending(sessionId, turn, messages)
    const remainingToolCalls = toolBlockIndices.some(index => !dropIndices.has(index))

    for (const chunk of buffered) {
      if (chunk?.index !== undefined && dropIndices.has(chunk.index)) continue
      if (chunk?.type === 'finish') {
        const replayState = filterReplayState(chunk.replayState, blockOrder, dropIndices)
        const reason = remainingToolCalls ? chunk.reason : STOP_REASON
        yield {
          type: 'finish',
          reason,
          ...(replayState === undefined ? {} : { replayState }),
        }
      } else {
        yield chunk
      }
    }
  }

  #queuePending(sessionId, turn, items) {
    const key = this.#key(sessionId, turn)
    const previous = this.pending.get(key) ?? []
    this.pending.set(key, [...previous, ...items])
  }

  onSessionEvent(session, event) {
    const sessionId = this.getSessionId()
    if (sessionId === undefined || sessionId === null || sessionId === '') return
    if (String(session?.id ?? '') !== String(sessionId)) return
    const turn = event?.data?.turn
    if (!Number.isSafeInteger(turn)) return
    const key = this.#key(sessionId, turn)
    if (event?.type === 'turn/end') {
      this.sentChats.delete(key)
      const items = this.pending.get(key)
      if (items !== undefined) {
        this.pending.delete(key)
        this.recall.release(turn, items.map(item => item.chatKey))
      }
      return
    }
    if (event?.type !== 'assistant/message') return
    if (event?.data?.interrupted === true) return
    if (!this.pending.has(key)) return
    // session/event is emitted while Session.append is still on the stack and
    // reentrant appends are refused. Flush in a microtask right after this
    // append returns; it still runs before the agent loop's await on the step
    // resumes and before agent/turn-stopping can close the turn.
    queueMicrotask(() => {
      try {
        this.flushPending(sessionId, turn)
      } catch (error) {
        this.log('warn', `send-side memory recall injection failed: ${String(error?.message ?? error)}`)
      }
    })
  }

  onTurnStopping(payload) {
    const agent = payload?.agent
    const turn = payload?.turn
    if (agent === undefined || agent === null || !Number.isSafeInteger(turn)) return
    if (payload?.signal?.aborted === true) return
    const sessionId = this.getSessionId()
    if (sessionId === undefined || sessionId === null || String(agent.id) !== String(sessionId)) return
    try {
      this.flushPending(String(sessionId), turn, agent)
    } catch (error) {
      this.log('warn', `send-side memory recall fallback injection failed: ${String(error?.message ?? error)}`)
    }
  }

  /**
   * Inject queued recall messages into the next admitted step of this turn.
   * Synchronous and idempotent; called by the post-commit microtask first and
   * by agent/turn-stopping as a backstop.
   */
  flushPending(sessionId, turn, agentHint) {
    const key = this.#key(sessionId, turn)
    const items = this.pending.get(key)
    if (items === undefined || items.length === 0) return false
    let agent = agentHint
    if (agent === undefined || agent === null) {
      try { agent = this.getAgent(sessionId) } catch { agent = undefined }
    }
    if (agent === undefined || agent === null || typeof agent.inject !== 'function') return false
    this.pending.delete(key)
    let injected = 0
    try {
      for (; injected < items.length; injected += 1) {
        agent.inject(items[injected].message)
      }
      return true
    } catch (error) {
      const remaining = items.slice(injected)
      this.recall.release(turn, remaining.map(item => item.chatKey))
      this.log('warn', `send-side memory recall injection failed: ${String(error?.message ?? error)}`)
      return false
    }
  }
}
