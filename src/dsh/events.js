/**
 * DSH host event names and subscription (adapter layer).
 *
 * Every host-event subscription in the plugin goes through subscribe() with a
 * DSH_EVENTS constant, so a future DSH upgrade only needs to change src/dsh/.
 * Listeners and options are passed through unchanged.
 */

export const DSH_EVENTS = Object.freeze({
  agentCreated: 'agent/created',
  agentDisposed: 'agent/disposed',
  agentStatus: 'agent/status',
  agentInboxClaimed: 'agent/inbox/claimed',
  agentInboxDiscarded: 'agent/inbox/discarded',
  agentTurnStopping: 'agent/turn-stopping',
  agentPreStep: 'agent/pre-step',
  sessionEvent: 'session/event',
  loaderVolatileUpdate: 'loader/volatile-update',
  llmStream: 'llm/stream',
  approvalRequest: 'approval/request',
  userQuestionsRequest: 'user-questions/request',
  systemPromptAssemble: 'system-prompt/assemble',
})

/**
 * Thin wrapper around ctx.on; options are forwarded verbatim.
 * @param {any} ctx
 * @param {string} event
 * @param {Function} listener
 * @param {any} [options]
 */
export function subscribe(ctx, event, listener, options) {
  return ctx.on(event, listener, options)
}
