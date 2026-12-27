/** dsh_approvals: answer pending approvals and ask_user_question requests. */

import { defineRuntimeTool, stringArg } from './common.js'

/**
 * @param {any} runtime
 */
export function buildApprovalsTool(runtime) {
  return defineRuntimeTool({
    runtime,
    name: 'dsh_approvals',
    description: [
      'List and answer approvals or ask_user_question requests from other DSH sessions. New requests also arrive as <dsh-approval> / <dsh-question> notices with an id.',
      'Actions:',
      '- list: pending approvals (id, sessionId, toolName, reason, callId) and pending questions (id, sessionId, questions with id/question/header/options[].label/multiSelect).',
      '- decide: approve or deny one approval: { id, decision: "approve" | "deny" }.',
      '- answer: answer one question request: { id, answers: [{ id: <question id>, selected: [<option label>, ...], custom?: "<free text>" }] }. Supply every question id exactly once. For single-select use at most one label; for free text use selected: [] plus custom; a skipped question is { id, selected: [] } without custom.',
      'Other interfaces (such as the Web UI) may answer the same request first; the first answer wins, and a missing id means it was already settled or cancelled.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'decide', 'answer'] },
        id: { type: 'string', description: 'Pending request id from a notice or the list action.' },
        decision: { type: 'string', enum: ['approve', 'deny'] },
        answers: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              selected: { type: 'array', items: { type: 'string' } },
              custom: { type: 'string' },
            },
            required: ['id'],
            additionalProperties: false,
          },
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async handler(args) {
      const action = stringArg(args.action, 'action')
      if (action === 'list') return { pending: runtime.relay.list() }
      const id = stringArg(args.id, 'id')
      if (action === 'decide') {
        const decision = stringArg(args.decision, 'decision')
        if (decision !== 'approve' && decision !== 'deny') throw new Error('decision must be approve or deny')
        return runtime.relay.decide(id, decision)
      }
      if (action === 'answer') {
        if (!Array.isArray(args.answers)) throw new Error('answers must be an array')
        return runtime.relay.answer(id, args.answers)
      }
      throw new Error(`unknown dsh_approvals action: ${action}`)
    },
  })
}
