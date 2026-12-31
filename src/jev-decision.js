/**
 * Bailian "jev" custom decision service client.
 *
 * A single `noul` question ("reply"): the remote service returns a 0..1
 * confidence that the current 5-minute group digest deserves a supervisor
 * reply. The runtime uses it as a wake gate for digest items only: hit ->
 * wake the LLM with the decision appended in front of the digest; miss ->
 * drop the digest item without waking anything.
 *
 * Pure logic, no host dependencies. Network access goes through an injectable
 * `fetchImpl`, so tests never touch the network and the test runner refuses a
 * real fetch unless a fake implementation is injected (`NODE_TEST_CONTEXT`).
 *
 * The API key only ever lives in the request Authorization header; error
 * messages are scrubbed of it (and of `Bearer <key>` forms) before they leave
 * this module.
 */

const DEFAULT_TIMEOUT_MS = 10_000
const MAX_MESSAGE_CHARS = 700

/**
 * Constant question instructions sent to jev. The service scores "does the
 * recent group conversation need a reply?" on a 0..1 noul scale.
 */
export const JEV_REPLY_INSTRUCTIONS = '根据最近群消息判断是否需要回复：有人提问、求助、点名或值得接话时倾向 1；纯刷屏闲聊无需回复时倾向 0。'

/** @param {unknown} value */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

/** @param {unknown} error */
function isAbortError(error) {
  return error instanceof Error && error.name === 'AbortError'
}

/** @param {AbortSignal|undefined|null} signal */
function abortedSignal(signal) {
  return signal !== undefined && signal !== null && signal.aborted === true
}

/** @param {unknown} text @param {number} max */
function clipText(text, max) {
  const value = String(text ?? '')
  return value.length > max ? `${value.slice(0, max)}…` : value
}

/**
 * Normalize one message to the wire shape jev expects. Missing sender/name
 * fields become empty strings; the raw envelope never leaves this module.
 * @param {any} message
 */
function normalizeMessage(message) {
  const entry = message !== null && typeof message === 'object' ? message : {}
  return {
    chat: typeof entry.chat === 'string' ? entry.chat : '',
    chat_name: typeof entry.chat_name === 'string' ? entry.chat_name : '',
    sender: typeof entry.sender === 'string' ? entry.sender : '',
    sender_id: typeof entry.sender_id === 'string' ? entry.sender_id : '',
    time: typeof entry.time === 'string' ? entry.time : '',
    text: typeof entry.text === 'string' ? entry.text : '',
  }
}

/**
 * @param {{ messages: any[], windowStart?: string, windowEnd?: string, now?: string }} args
 */
function buildRequestBody({ messages, windowStart, windowEnd, now }) {
  return {
    model: undefined, // filled by caller
    state: {
      now: now ?? new Date().toISOString(),
      window_start: windowStart ?? '',
      window_end: windowEnd ?? '',
      messages: Array.isArray(messages) ? messages.map(normalizeMessage) : [],
    },
    questions: {
      reply: { type: 'noul', instructions: JEV_REPLY_INSTRUCTIONS },
    },
  }
}

/**
 * Whether a jev confidence clears the threshold. A non-finite or out-of-range
 * score (or threshold) is never a hit, so a malformed response fails open in
 * the gate instead of silently dropping messages.
 * @param {unknown} score
 * @param {unknown} threshold
 */
export function jevHit(score, threshold) {
  if (typeof score !== 'number' || typeof threshold !== 'number') return false
  if (!Number.isFinite(score) || !Number.isFinite(threshold)) return false
  if (score < 0 || score > 1) return false
  return score >= threshold
}

export class JevError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message)
    this.name = 'JevError'
    this.code = code
  }
}

export class JevDecisionClient {
  /**
   * @param {{
   *   baseUrl: string,
   *   model: string,
   *   apiKey?: string,
   *   timeoutMs?: number,
   *   fetchImpl?: Function,
   * }} options
   */
  constructor(options = {}) {
    if (!isNonEmptyString(options.baseUrl)) throw new TypeError('jev decision: baseUrl is required')
    if (!isNonEmptyString(options.model)) throw new TypeError('jev decision: model is required')
    this.baseUrl = options.baseUrl.trim()
    this.model = options.model.trim()
    this.apiKey = typeof options.apiKey === 'string' ? options.apiKey : ''
    this.timeoutMs = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS
    // Only an explicitly provided function is treated as an injected
    // implementation; otherwise resolve the runtime global at call time.
    this._injectedFetch = typeof options.fetchImpl === 'function' ? options.fetchImpl : undefined
  }

  /** Resolve the fetch implementation, refusing real network in tests unless injected. */
  _resolveFetch() {
    if (typeof this._injectedFetch === 'function') return this._injectedFetch
    if (typeof process !== 'undefined' && process.env?.NODE_TEST_CONTEXT !== undefined) {
      throw new JevError(
        'JEV_FAILED',
        'jev decision network access is blocked in test mode; inject fetchImpl to stub the provider',
      )
    }
    const fetchImpl = globalThis.fetch
    if (typeof fetchImpl !== 'function') {
      throw new JevError('JEV_FAILED', 'jev decision unavailable: this runtime has no fetch implementation')
    }
    return fetchImpl
  }

  /** @param {unknown} message */
  _scrub(message) {
    const key = this.apiKey
    let text = String(message ?? '')
    if (typeof key === 'string' && key.length > 0) {
      const bearer = `Bearer ${key}`
      if (bearer !== key) text = text.split(bearer).join('Bearer [REDACTED]')
      text = text.split(key).join('[REDACTED]')
    }
    return clipText(text, MAX_MESSAGE_CHARS)
  }

  /**
   * Ask jev for one reply-decision score on a digest window.
   * @param {{ messages: any[], windowStart?: string, windowEnd?: string, now?: string }} args
   * @returns {Promise<{ score: number, answer: any }>}
   */
  async decide({ messages, windowStart, windowEnd, now } = {}) {
    const body = buildRequestBody({ messages, windowStart, windowEnd, now })
    body.model = this.model
    const fetchImpl = this._resolveFetch()
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs)
    let response
    try {
      response = await fetchImpl(this.baseUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: timeoutSignal,
      })
    } catch (error) {
      if (error instanceof JevError) throw error
      if (abortedSignal(timeoutSignal)) {
        throw new JevError('JEV_TIMEOUT', `jev decision timed out after ${this.timeoutMs}ms; the request may or may not have completed`)
      }
      if (isAbortError(error)) {
        throw new JevError('JEV_FAILED', 'jev decision request was aborted')
      }
      throw new JevError('JEV_FAILED', this._scrub(`jev decision request failed: ${error?.message ?? error}`))
    }
    let rawText
    try {
      rawText = typeof response?.text === 'function' ? await response.text() : ''
    } catch (error) {
      if (abortedSignal(timeoutSignal)) {
        throw new JevError('JEV_TIMEOUT', `jev decision timed out after ${this.timeoutMs}ms while reading the response`)
      }
      throw new JevError('JEV_FAILED', this._scrub(`jev decision response read failed: ${error?.message ?? error}`))
    }
    const ok = response?.ok === true || (typeof response?.status === 'number' && response.status >= 200 && response.status < 300)
    const status = typeof response?.status === 'number' ? response.status : 0
    const clippedBody = this._scrub(rawText).slice(0, 400)
    if (!ok) {
      const detail = clippedBody.length > 0 ? `: ${clippedBody}` : ''
      if (status === 401 || status === 403) {
        throw new JevError('JEV_UNAUTHORIZED', `jev decision unauthorized (HTTP ${status})${detail}`)
      }
      if (status === 429) {
        throw new JevError('JEV_RATE_LIMITED', `jev decision rate limited (HTTP ${status})${detail}`)
      }
      throw new JevError('JEV_FAILED', `jev decision failed (HTTP ${status})${detail}`)
    }
    let data
    try {
      data = rawText.length > 0 ? JSON.parse(rawText) : undefined
    } catch {
      throw new JevError('JEV_BAD_RESPONSE', `jev decision returned unparseable JSON: ${clippedBody}`)
    }
    const answer = data?.answers?.reply
    if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) {
      throw new JevError('JEV_BAD_RESPONSE', 'jev decision returned a malformed response: missing answers.reply')
    }
    const score = answer.noul
    if (typeof score !== 'number' || !Number.isFinite(score)) {
      throw new JevError('JEV_BAD_RESPONSE', `jev decision returned a malformed response: answers.reply.noul is not a finite number (${JSON.stringify(score)})`)
    }
    return { score, answer }
  }
}

export default JevDecisionClient
