/**
 * Routes pending approvals and ask_user_question requests from any DSH
 * session to the QQ supervisor. The original answerer chain (for example the
 * Web UI) is still called; whichever side answers first wins, and a QQ answer
 * is delivered through the dsh_approvals tool.
 *
 * Only pending requests live here. DSH itself does not restore pending
 * approvals or questions across a restart, and this relay doesn't either.
 */

import { escapeXmlAttr, escapeXmlText, clipUtf8 } from './lib/text.js'
import { DSH_EVENTS, subscribe } from './dsh/events.js'

export class ApprovalRelay {
  /**
   * @param {{ ctx: any, runtime: any, log?: Function }} options
   */
  constructor({ ctx, runtime, log }) {
    this.ctx = ctx
    this.runtime = runtime
    this.log = log ?? (() => {})
    this.pending = new Map()
    this.nextApprovalId = 1
    this.nextQuestionId = 1
    this.disposed = false
    this.offApproval = undefined
    this.offQuestion = undefined
  }

  install() {
    this.disposed = false
    this.offApproval = subscribe(this.ctx, DSH_EVENTS.approvalRequest, (request, next) => this.#handleApproval(request, next), { prepend: true })
    this.offQuestion = subscribe(this.ctx, DSH_EVENTS.userQuestionsRequest, (request, next) => this.#handleQuestion(request, next), { prepend: true })
  }

  dispose() {
    this.disposed = true
    try { this.offApproval?.() } catch { /* ignore */ }
    try { this.offQuestion?.() } catch { /* ignore */ }
    this.offApproval = undefined
    this.offQuestion = undefined
    for (const entry of [...this.pending.values()]) {
      try { entry.cancel?.() } catch { /* ignore */ }
    }
    this.pending.clear()
  }

  /** @param {any} agent */
  #isSupervisor(agent) {
    return this.runtime.sessionId !== undefined && String(agent?.id ?? '') === String(this.runtime.sessionId)
  }

  /** @param {any} request */
  #handleApproval(request, next) {
    if (this.disposed || request === null || typeof request !== 'object' || request.agent === undefined) {
      return Promise.resolve().then(() => next())
    }
    if (this.#isSupervisor(request.agent)) return Promise.resolve().then(() => next())
    const id = `ap-${this.nextApprovalId++}`
    return new Promise(resolve => {
      let finished = false
      /** @param {string} outcome */
      const finish = outcome => {
        if (finished) return
        finished = true
        this.pending.delete(id)
        request.signal?.removeEventListener?.('abort', onAbort)
        resolve(outcome)
      }
      const onAbort = () => finish('cancelled')
      const entry = {
        id,
        kind: 'approval',
        sessionId: String(request.agent.id ?? ''),
        createdAt: Date.now(),
        toolName: typeof request.toolName === 'string' ? request.toolName : '',
        callId: request.callId === undefined ? undefined : String(request.callId),
        reason: typeof request.reason === 'string' ? request.reason : '',
        displayReason: request.displayReason,
        finishApproval: finish,
        cancel: () => finish('unavailable'),
      }
      this.pending.set(id, entry)
      if (request.signal?.aborted) {
        finish('cancelled')
        return
      }
      request.signal?.addEventListener?.('abort', onAbort, { once: true })

      const reason = clipUtf8(entry.reason || (entry.displayReason?.en ?? ''), 600)
      const notice = [
        `<dsh-approval id="${id}" session="${escapeXmlAttr(entry.sessionId)}" tool="${escapeXmlAttr(entry.toolName)}"${entry.callId === undefined ? '' : ` call_id="${escapeXmlAttr(entry.callId)}"`}>`,
        `会话 ${escapeXmlText(entry.sessionId)} 正在请求批准工具 ${escapeXmlText(entry.toolName)}${reason.length > 0 ? `。原因：${escapeXmlText(reason)}` : '。'}`,
        `用 dsh_approvals list 查看详情，用 dsh_approvals decide 批准或拒绝。别的界面（例如 Web UI）先作答也会生效。`,
        '</dsh-approval>',
      ].join('\n')
      void this.runtime.notifySupervisor(notice, 'immediate').catch(error => this.log('warn', `approval notice failed: ${String(error?.message ?? error)}`))

      let downstream
      try {
        downstream = Promise.resolve(next())
      } catch {
        downstream = Promise.resolve('unavailable')
      }
      downstream.then(outcome => {
        // Only a real decision settles the request. "unavailable" means no
        // other answerer exists, so the QQ relay keeps waiting for its turn.
        if (outcome === 'allowed-once' || outcome === 'rejected' || outcome === 'cancelled') finish(outcome)
      }, () => {
        // A missing/other answerer failing must not cancel the QQ chance.
      })
    })
  }

  /** @param {any} request */
  #handleQuestion(request, next) {
    if (this.disposed || request === null || typeof request !== 'object' || request.agent === undefined) {
      return Promise.resolve().then(() => next())
    }
    if (this.#isSupervisor(request.agent)) return Promise.resolve().then(() => next())
    const id = `qu-${this.nextQuestionId++}`
    return new Promise((resolve, reject) => {
      let finished = false
      /** @param {unknown} error */
      const fail = error => {
        if (finished) return
        finished = true
        this.pending.delete(id)
        request.signal?.removeEventListener?.('abort', onAbort)
        reject(error)
      }
      /** @param {any} answer */
      const finish = answer => {
        if (finished) return
        finished = true
        this.pending.delete(id)
        request.signal?.removeEventListener?.('abort', onAbort)
        resolve(answer)
      }
      const onAbort = () => fail(request.signal?.reason ?? new Error('QQ relay: question aborted'))
      const questions = Array.isArray(request.questions) ? request.questions : []
      const entry = {
        id,
        kind: 'question',
        sessionId: String(request.agent.id ?? ''),
        createdAt: Date.now(),
        questions,
        wait: request.wait,
        finishQuestion: finish,
        failQuestion: fail,
        cancel: () => fail(new Error('QQ relay stopped')),
      }
      this.pending.set(id, entry)
      if (request.signal?.aborted) {
        fail(request.signal?.reason ?? new Error('QQ relay: question aborted'))
        return
      }
      request.signal?.addEventListener?.('abort', onAbort, { once: true })

      const lines = [
        `<dsh-question id="${id}" session="${escapeXmlAttr(entry.sessionId)}">`,
        `会话 ${escapeXmlText(entry.sessionId)} 在等待用户回答：`,
      ]
      for (const question of questions) {
        const qid = typeof question?.id === 'string' ? question.id : ''
        const text = typeof question?.question === 'string' ? question.question : ''
        lines.push(`- [${qid}] ${clipUtf8(text, 500)}`)
      }
      lines.push('用 dsh_approvals list 查看选项，用 dsh_approvals answer 作答。别的界面先作答也会生效。')
      lines.push('</dsh-question>')
      void this.runtime.notifySupervisor(lines.join('\n'), 'immediate').catch(error => this.log('warn', `question notice failed: ${String(error?.message ?? error)}`))

      let downstream
      try {
        downstream = Promise.resolve(next())
      } catch {
        downstream = Promise.reject(new Error('question answerer failed'))
      }
      downstream.then(answer => {
        if (answer !== null && typeof answer === 'object' && Array.isArray(answer.answers)) finish(answer)
      }, () => {
        // No other answerer (or it failed): keep waiting for the QQ answer.
      })
    })
  }

  /**
   * List pending approvals/questions in a form the model can act on.
   */
  list() {
    const items = []
    for (const entry of this.pending.values()) {
      if (entry.kind === 'approval') {
        items.push({
          id: entry.id,
          kind: 'approval',
          sessionId: entry.sessionId,
          toolName: entry.toolName,
          ...(entry.callId === undefined ? {} : { callId: entry.callId }),
          reason: clipUtf8(entry.reason, 1000),
          ...(entry.displayReason === undefined ? {} : { displayReason: entry.displayReason }),
          createdAt: entry.createdAt,
        })
      } else {
        items.push({
          id: entry.id,
          kind: 'question',
          sessionId: entry.sessionId,
          createdAt: entry.createdAt,
          questions: entry.questions.map(question => ({
            id: typeof question?.id === 'string' ? question.id : '',
            question: typeof question?.question === 'string' ? question.question : '',
            ...(question?.header === undefined ? {} : { header: question.header }),
            ...(question?.detail === undefined ? {} : { detail: question.detail }),
            ...(Array.isArray(question?.options)
              ? {
                  options: question.options.map(option => ({
                    label: typeof option?.label === 'string' ? option.label : '',
                    ...(option?.description === undefined ? {} : { description: option.description }),
                  })),
                }
              : {}),
            ...(question?.multiSelect === true ? { multiSelect: true } : {}),
            ...(question?.intent === undefined ? {} : { intent: question.intent }),
          })),
        })
      }
    }
    return items
  }

  /**
   * @param {string} id
   * @param {'approve' | 'deny' | 'allowed-once' | 'rejected'} decision
   */
  decide(id, decision) {
    const entry = this.pending.get(id)
    if (entry === undefined) throw new Error(`no pending approval with id ${id}`)
    if (entry.kind !== 'approval') throw new Error(`${id} is a question, not an approval`)
    const outcome = decision === 'approve' || decision === 'allowed-once'
      ? 'allowed-once'
      : decision === 'deny' || decision === 'rejected' ? 'rejected' : undefined
    if (outcome === undefined) throw new Error('decision must be "approve" or "deny"')
    entry.finishApproval(outcome)
    return { ok: true, id, outcome }
  }

  /**
   * @param {string} id
   * @param {{ id: string, selected?: string[], custom?: string }[]} answers
   */
  answer(id, answers) {
    const entry = this.pending.get(id)
    if (entry === undefined) throw new Error(`no pending question with id ${id}`)
    if (entry.kind !== 'question') throw new Error(`${id} is an approval, not a question`)
    if (!Array.isArray(answers)) throw new Error('answers must be an array')
    const byId = new Map()
    for (const answer of answers) {
      if (answer === null || typeof answer !== 'object') throw new Error('each answer must be an object')
      const qid = answer.id
      if (typeof qid !== 'string' || qid.length === 0) throw new Error('each answer needs a non-empty id')
      if (byId.has(qid)) throw new Error(`duplicate answer id: ${qid}`)
      byId.set(qid, answer)
    }
    const questionIds = new Set(entry.questions.map(question => question?.id).filter(qid => typeof qid === 'string'))
    for (const qid of questionIds) {
      if (!byId.has(qid)) throw new Error(`missing answer for question id: ${qid}`)
    }
    for (const qid of byId.keys()) {
      if (!questionIds.has(qid)) throw new Error(`unknown answer id: ${qid}`)
    }
    const normalized = []
    for (const question of entry.questions) {
      const qid = question?.id
      if (typeof qid !== 'string') continue
      const answer = byId.get(qid)
      const selectedRaw = answer.selected ?? []
      if (!Array.isArray(selectedRaw)) throw new Error(`answer ${qid}: selected must be an array of option labels`)
      const selected = selectedRaw.map(value => String(value))
      const optionLabels = new Set(Array.isArray(question.options)
        ? question.options.map(option => option?.label).filter(label => typeof label === 'string')
        : [])
      for (const label of selected) {
        if (optionLabels.size > 0 && !optionLabels.has(label)) {
          throw new Error(`answer ${qid}: "${label}" is not one of the option labels`)
        }
      }
      if (question.multiSelect !== true && selected.length > 1) {
        throw new Error(`answer ${qid}: this question accepts at most one option`)
      }
      const custom = typeof answer.custom === 'string' && answer.custom.length > 0 ? answer.custom : undefined
      /** @type {{id: string, selected: string[], custom?: string}} */
      const item = { id: qid, selected }
      if (custom !== undefined) item.custom = custom
      normalized.push(item)
    }
    entry.finishQuestion({ answers: normalized })
    return { ok: true, id }
  }
}
