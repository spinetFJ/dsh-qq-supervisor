/**
 * Models the model-facing result of an outgoing QQ action that was interrupted
 * by a turn cancellation. DSH's tool pipeline waits for a started tool body to
 * reach quiescence and then replaces its successful result with ABORTED. The
 * QQ action can already have been delivered at that point, so the qq_chat tool
 * installs `finalizeContent` to replace the canonical abort text with the
 * durable receipt's real delivery state. The execution is still marked
 * ABORTED/isError by DSH; the content makes clear that this is turn
 * interruption, not evidence that the send failed.
 */

const OUTBOUND_ACTIONS = new Set(['send', 'send_file', 'send_poke'])

/** @param {unknown} exec @param {unknown} result */
export function isAbortedQqChatOutbound(exec, result) {
  if (exec === null || typeof exec !== 'object') return false
  if (result === null || typeof result !== 'object' || result.isError !== true) return false
  const code = result.error?.info?.code ?? result.error?.code
  if (code !== 'ABORTED') return false
  if (exec.name !== 'qq_chat') return false
  const action = exec.arguments?.action
  return typeof action === 'string' && OUTBOUND_ACTIONS.has(action)
}

function deliveryOf(status) {
  if (status === 'confirmed') return 'confirmed'
  if (status === 'partial') return 'partial'
  if (status === 'uncertain') return 'uncertain'
  if (status === 'failed') return 'not_confirmed'
  return 'unknown'
}

function publicPart(part) {
  if (part === null || typeof part !== 'object') return undefined
  return {
    ...(Number.isSafeInteger(part.index) ? { index: part.index } : {}),
    ...(part.ok === true ? { ok: true } : { ok: false }),
    ...(part.uncertain === true ? { uncertain: true } : {}),
    ...(typeof part.messageId === 'string' && part.messageId.length > 0 ? { messageId: part.messageId } : {}),
    ...(typeof part.error === 'string' && part.error.length > 0 ? { error: part.error } : {}),
  }
}

function noticeFor(action, delivery) {
  if (action === 'send_poke' && delivery === 'unknown') {
    return '本轮被新消息打断（正常唤醒）。戳一戳没有回执，无法确认是否已送达；不要因为它显示 ABORTED 就连续重戳，先查看聊天或请主人确认。'
  }
  if (delivery === 'confirmed') {
    return action === 'send_file'
      ? '本轮被新消息打断（正常唤醒）。文件发送/上传已由 OneBot 确认成功（见 messageId/file）；不要重复上传同一文件，继续处理新消息。DSH 仍会把本次调用标为 ABORTED/isError，这是轮次打断的标记，不代表发送失败。'
      : '本轮被新消息打断（正常唤醒）。OneBot 已确认送达（messageIds 见上）；不要重发同一内容，继续处理新消息。DSH 仍会把本次调用标为 ABORTED/isError，这是轮次打断的标记，不代表发送失败。需要核对时可用 qq_chat search，设 chat 并看 isSelf=true 的近期归档。'
  }
  if (delivery === 'partial') {
    return '本轮被新消息打断（正常唤醒）。只有部分分段被 OneBot 确认（已确认见 parts/messageIds）；不要重发整条消息，否则会产生重复。先核对 qq_chat search 中 isSelf=true 的近期归档，必要时只补未确认内容。DSH 仍会把本次调用标为 ABORTED/isError。'
  }
  if (delivery === 'uncertain') {
    return '本轮被新消息打断（正常唤醒），且发送结果不确定（超时/断线）；消息可能已经送达。不要重发，先用 qq_chat search 查 chat 下 isSelf=true 的近期归档，确认没有再决定。DSH 仍会把本次调用标为 ABORTED/isError。'
  }
  if (delivery === 'not_confirmed') {
    return '本轮被新消息打断（正常唤醒）。现有回执没有确认任何内容发送成功；打断本身也不是可靠的失败证明。先 qq_chat search 查近期 isSelf=true 归档核对，再决定是否重试。DSH 仍会把本次调用标为 ABORTED/isError。'
  }
  return '本轮被新消息打断（正常唤醒）。没有拿到可确认送达的回执，结果未知；不要重发，先用 qq_chat search 查 chat 下 isSelf=true 的近期归档，确认没有再决定是否重试。DSH 仍会把本次调用标为 ABORTED/isError。'
}

/**
 * Build the JSON-compatible content exposed to the model when a started qq_chat
 * send/send_file/send_poke call is cancelled after the body reached quiescence.
 * The receipt is authoritative; a missing or pending receipt stays "unknown".
 *
 * @param {{ name?: string, callId?: string, arguments?: Record<string, any> }} exec
 * @param {any} receipt
 */
export function buildInterruptedOutboundContent(exec, receipt) {
  const action = OUTBOUND_ACTIONS.has(exec?.arguments?.action) ? exec.arguments.action : 'send'
  const sendResult = receipt?.result !== null && typeof receipt?.result === 'object' ? receipt.result : undefined
  const sendStatus = sendResult?.status ?? receipt?.status
  const delivery = action === 'send_poke' && receipt === undefined
    ? 'unknown'
    : deliveryOf(sendStatus)
  const rawParts = Array.isArray(sendResult?.parts) ? sendResult.parts : Array.isArray(receipt?.parts) ? receipt.parts : []
  const parts = rawParts.map(publicPart).filter(part => part !== undefined)
  const messageIds = []
  const addId = value => {
    if (value !== undefined && value !== null && String(value).length > 0 && !messageIds.includes(String(value))) messageIds.push(String(value))
  }
  if (Array.isArray(sendResult?.messageIds)) for (const value of sendResult.messageIds) addId(value)
  addId(sendResult?.messageId)
  for (const part of parts) if (part.ok === true) addId(part.messageId)
  const error = typeof sendResult?.error === 'string' ? sendResult.error : typeof receipt?.error === 'string' ? receipt.error : undefined
  const chat = typeof sendResult?.chat === 'string'
    ? sendResult.chat
    : typeof exec?.arguments?.chat === 'string' ? exec.arguments.chat : undefined
  return {
    status: 'interrupted',
    action,
    delivery,
    ...(chat === undefined ? {} : { chat }),
    ...(messageIds.length === 0 ? {} : { messageIds }),
    ...(parts.length === 0 ? {} : { parts }),
    ...(sendResult?.file !== null && typeof sendResult?.file === 'object' ? { file: sendResult.file } : {}),
    ...(typeof sendStatus === 'string' ? { sendStatus } : {}),
    ...(error === undefined ? {} : { error }),
    retryAdvice: delivery === 'confirmed'
      ? 'do_not_resend'
      : delivery === 'partial'
        ? 'do_not_resend_confirmed_parts'
        : 'verify_archive_before_retry',
    ...(typeof exec?.callId === 'string' && exec.callId.length > 0 ? { callId: exec.callId } : {}),
    notice: noticeFor(action, delivery),
  }
}
