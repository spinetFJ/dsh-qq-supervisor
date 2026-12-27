/**
 * Minimal OneBot 11 link supporting both directions:
 *
 * - `mode: 'client'` (forward WebSocket): dial an OneBot implementation's WS
 *   server with an optional bearer token.
 * - `mode: 'server'` (reverse WebSocket): listen on a local host/port/path and
 *   accept the OneBot implementation's WS connection, checking its token.
 *
 * Once a socket is connected the behaviour is identical: login handshake,
 * action RPC with echo correlation, heartbeat monitoring and typed errors.
 */

import { EventEmitter } from 'node:events'
import WebSocket, { WebSocketServer } from 'ws'

export class OneBotError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   * @param {Record<string, unknown>} [details]
   */
  constructor(message, code, details = {}) {
    super(message)
    this.name = 'OneBotError'
    this.code = code
    this.details = details
  }
}

export class OneBotClient extends EventEmitter {
  /**
   * @param {{
   *   mode?: 'client' | 'server',
   *   url?: string,
   *   listenHost?: string,
   *   listenPort?: number,
   *   listenPath?: string,
   *   token?: string,
   *   expectedSelfId?: string,
   *   actionTimeoutMs?: number,
   *   heartbeatIntervalMs?: number,
   *   heartbeatTimeoutMs?: number,
   *   reconnectMinMs?: number,
   *   reconnectMaxMs?: number,
   *   logger?: { info?: Function, warn?: Function, error?: Function },
   * }} options
   */
  constructor(options) {
    super()
    this.mode = options.mode === 'server' ? 'server' : 'client'
    if (this.mode === 'client' && (typeof options.url !== 'string' || options.url.length === 0)) {
      throw new TypeError('OneBot url is required in client mode')
    }
    if (this.mode === 'server') {
      const port = options.listenPort
      if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
        throw new TypeError('OneBot listenPort must be an integer between 1 and 65535 in server mode')
      }
    }
    this.url = typeof options.url === 'string' ? options.url : undefined
    this.listenHost = typeof options.listenHost === 'string' && options.listenHost.length > 0 ? options.listenHost : '127.0.0.1'
    this.listenPort = options.listenPort
    this.listenPath = typeof options.listenPath === 'string' && options.listenPath.length > 0
      ? options.listenPath.startsWith('/') ? options.listenPath : `/${options.listenPath}`
      : '/'
    this.token = typeof options.token === 'string' && options.token.length > 0 ? options.token : undefined
    this.expectedSelfId = options.expectedSelfId === undefined || options.expectedSelfId === null || String(options.expectedSelfId).length === 0
      ? undefined
      : String(options.expectedSelfId)
    this.actionTimeoutMs = options.actionTimeoutMs ?? 15_000
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 30_000
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 90_000
    this.reconnectMinMs = options.reconnectMinMs ?? 1_000
    this.reconnectMaxMs = options.reconnectMaxMs ?? 30_000
    this.logger = options.logger ?? {}

    /** @type {WebSocket | undefined} */
    this.socket = undefined
    /** @type {WebSocketServer | undefined} */
    this.server = undefined
    this.stopped = true
    this.ready = false
    this.fatal = undefined
    this.selfId = undefined
    this.selfName = undefined
    this.status = 'idle'
    this.lastError = undefined
    this.connectedAt = undefined
    this.lastActivityAt = 0
    this.reconnectAttempts = 0
    this.reconnectTimer = undefined
    this.heartbeatTimer = undefined
    this.echoCounter = 0
    /** @type {Map<string, { resolve: Function, reject: Function, timer: NodeJS.Timeout, action: string }>} */
    this.pending = new Map()
    /** @type {any[]} */
    this.preReady = []
  }

  get state() {
    return {
      mode: this.mode,
      status: this.status,
      ready: this.ready,
      ...(this.mode === 'client'
        ? { url: this.url }
        : { listenHost: this.listenHost, listenPort: this.listenPort, listenPath: this.listenPath }),
      selfId: this.selfId,
      selfName: this.selfName,
      connectedAt: this.connectedAt,
      lastActivityAt: this.lastActivityAt || undefined,
      lastError: this.lastError,
      reconnectAttempts: this.reconnectAttempts,
      pendingActions: this.pending.size,
    }
  }

  start() {
    if (!this.stopped) return
    this.stopped = false
    this.fatal = undefined
    if (this.mode === 'server') this.#startServer()
    else this.#connect()
  }

  async stop() {
    this.stopped = true
    this.#clearTimers()
    const socket = this.socket
    const server = this.server
    this.socket = undefined
    this.server = undefined
    this.ready = false
    this.#rejectPending(new OneBotError('OneBot connection stopped', 'ONEBOT_STOPPED'))
    if (server !== undefined) {
      await new Promise(resolve => {
        try {
          for (const client of server.clients) {
            try { client.terminate() } catch { /* ignore */ }
          }
          server.close(() => resolve())
        } catch {
          resolve()
        }
      })
    }
    if (socket !== undefined) {
      await new Promise(resolve => {
        if (socket.readyState === WebSocket.CLOSED) {
          resolve()
          return
        }
        const timer = setTimeout(() => {
          try { socket.terminate() } catch { /* ignore */ }
          resolve()
        }, 1_000)
        timer.unref?.()
        socket.once('close', () => {
          clearTimeout(timer)
          resolve()
        })
        try { socket.close() } catch { resolve() }
      })
    }
    this.status = 'closed'
    this.#emitState()
  }

  /**
   * Call one OneBot action and resolve with its `data` payload. Non-zero
   * retcodes, failed statuses, timeouts and disconnects reject.
   * @param {string} action
   * @param {Record<string, unknown>} [params]
   * @param {{ timeoutMs?: number }} [options]
   */
  async call(action, params = {}, options = {}) {
    if (this.fatal !== undefined) throw this.fatal
    if (!this.ready) throw new OneBotError('OneBot is not connected', 'ONEBOT_NOT_READY', { action })
    return this.#request(action, params, options.timeoutMs ?? this.actionTimeoutMs)
  }

  #emitState() {
    try {
      this.emit('state', this.state)
    } catch { /* listeners must not break the socket */ }
  }

  #log(level, ...args) {
    const logger = this.logger?.[level]
    if (typeof logger === 'function') {
      try { logger.call(this.logger, ...args) } catch { /* ignore */ }
    }
  }

  #clearTimers() {
    if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = undefined
    if (this.heartbeatTimer !== undefined) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = undefined
  }

  #rejectPending(error) {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
  }

  // -------------------------------------------------------------------------
  // Forward WebSocket (client) mode
  // -------------------------------------------------------------------------

  #connect() {
    if (this.stopped || this.fatal !== undefined) return
    if (this.socket !== undefined && (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING)) return
    this.status = 'connecting'
    this.ready = false
    this.preReady = []
    this.#emitState()

    let socket
    try {
      socket = new WebSocket(this.url, {
        ...(this.token === undefined ? {} : { headers: { Authorization: `Bearer ${this.token}` } }),
        handshakeTimeout: 10_000,
      })
    } catch (error) {
      this.lastError = String(error?.message ?? error)
      this.status = 'error'
      this.#emitState()
      this.#scheduleReconnect()
      return
    }
    this.socket = socket
    this.logger.info?.('OneBot: connecting')

    socket.on('open', () => {
      if (this.socket !== socket) return
      this.#beginSession(socket)
    })

    socket.on('error', error => {
      if (this.socket !== socket) return
      this.lastError = String(error?.message ?? error)
      this.logger.warn?.(`OneBot: socket error: ${this.lastError}`)
    })

    socket.on('close', (code, reason) => {
      this.#handleSocketClose(socket, code, reason)
    })
  }

  // -------------------------------------------------------------------------
  // Reverse WebSocket (server) mode
  // -------------------------------------------------------------------------

  #startServer() {
    this.status = 'connecting'
    this.ready = false
    this.preReady = []
    this.#emitState()
    let server
    try {
      server = new WebSocketServer({
        host: this.listenHost,
        port: this.listenPort,
        path: this.listenPath,
      })
    } catch (error) {
      this.lastError = String(error?.message ?? error)
      this.status = 'failed'
      this.#emitState()
      this.logger.error?.(`OneBot: cannot listen: ${this.lastError}`)
      return
    }
    this.server = server
    server.on('listening', () => {
      if (this.server !== server) return
      this.status = 'listening'
      this.lastError = undefined
      this.logger.info?.(`OneBot: listening for reverse WebSocket on ${this.listenHost}:${this.listenPort}${this.listenPath}`)
      this.#emitState()
    })
    server.on('error', error => {
      if (this.server !== server) return
      this.lastError = String(error?.message ?? error)
      this.status = 'failed'
      this.logger.error?.(`OneBot: listen error: ${this.lastError}`)
      this.#emitState()
    })
    server.on('connection', (socket, request) => this.#acceptServerSocket(socket, request))
  }

  #acceptServerSocket(socket, request) {
    if (this.stopped) {
      try { socket.close(1001, 'stopping') } catch { /* ignore */ }
      return
    }
    if (this.token !== undefined && !this.#serverAuthOk(request)) {
      this.logger.warn?.('OneBot: rejected reverse WebSocket with a bad access token')
      try { socket.close(1008, 'unauthorized') } catch { /* ignore */ }
      return
    }
    const headerSelfId = request.headers['x-self-id']
    if (this.expectedSelfId !== undefined && headerSelfId !== undefined && String(headerSelfId) !== this.expectedSelfId) {
      this.logger.warn?.('OneBot: rejected reverse WebSocket from an unexpected self id')
      try { socket.close(1008, 'self id mismatch') } catch { /* ignore */ }
      return
    }
    if (this.socket !== undefined && this.socket !== socket) {
      // A reconnect supersedes the old socket. Pending action promises cannot
      // be answered on the old socket, so fail them now instead of waiting.
      this.#rejectPending(new OneBotError('OneBot connection replaced', 'ONEBOT_DISCONNECTED'))
      if (this.heartbeatTimer !== undefined) clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = undefined
      const old = this.socket
      this.socket = undefined
      try { old.close(1000, 'replaced') } catch { /* ignore */ }
    }
    this.socket = socket
    this.ready = false
    this.logger.info?.('OneBot: reverse WebSocket connected')
    socket.on('message', data => {
      if (this.socket !== socket) return
      this.lastActivityAt = Date.now()
      this.#onFrame(data)
    })
    socket.on('pong', () => {
      if (this.socket !== socket) return
      this.lastActivityAt = Date.now()
    })
    socket.on('error', error => {
      if (this.socket !== socket) return
      this.lastError = String(error?.message ?? error)
      this.logger.warn?.(`OneBot: socket error: ${this.lastError}`)
    })
    socket.on('close', (code, reason) => {
      this.#handleSocketClose(socket, code, reason)
    })
    this.#beginSession(socket)
  }

  #serverAuthOk(request) {
    const header = request.headers.authorization
    let provided
    if (typeof header === 'string' && header.toLowerCase().startsWith('bearer ')) provided = header.slice(7).trim()
    if (provider(provided) === undefined) {
      try {
        const parsed = new URL(request.url ?? '/', 'http://localhost')
        const queryToken = parsed.searchParams.get('access_token')
        if (queryToken !== null) provided = queryToken
      } catch { /* ignore */ }
    }
    return provided === this.token
  }

  // -------------------------------------------------------------------------
  // Shared socket session
  // -------------------------------------------------------------------------

  #beginSession(socket) {
    if (this.socket !== socket) return
    this.connectedAt = Date.now()
    this.lastActivityAt = Date.now()
    this.ready = false
    this.status = 'connecting'
    this.#emitState()
    if (!socket.listenerCount('message')) {
      socket.on('message', data => {
        if (this.socket !== socket) return
        this.lastActivityAt = Date.now()
        this.#onFrame(data)
      })
      socket.on('pong', () => {
        if (this.socket !== socket) return
        this.lastActivityAt = Date.now()
      })
    }
    this.logger.info?.('OneBot: socket open, logging in')
    void this.#login(socket)
  }

  #handleSocketClose(socket, code, reason) {
    if (this.socket !== socket) return
    this.socket = undefined
    this.ready = false
    if (this.heartbeatTimer !== undefined) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = undefined
    this.preReady = []
    this.#rejectPending(new OneBotError('OneBot connection closed', 'ONEBOT_DISCONNECTED', { code }))
    if (this.fatal !== undefined) {
      this.status = 'failed'
    } else if (this.stopped) {
      this.status = 'closed'
    } else if (this.mode === 'server') {
      this.status = 'listening'
      this.ready = false
      this.connectedAt = undefined
      this.logger.warn?.('OneBot: reverse WebSocket closed; waiting for the next connection')
    } else {
      this.status = 'reconnecting'
      const detail = reason !== undefined && reason.length > 0 ? ` (${code} ${String(reason)})` : ''
      this.logger.warn?.(`OneBot: socket closed${detail}; will reconnect`)
      this.#scheduleReconnect()
    }
    this.#emitState()
  }

  async #login(socket) {
    try {
      const data = await this.#request('get_login_info', {}, this.actionTimeoutMs)
      if (this.socket !== socket) return
      const selfId = data && (data.user_id ?? data.userId)
      if (selfId === undefined || selfId === null || String(selfId).length === 0) {
        throw new OneBotError('get_login_info returned no user_id', 'ONEBOT_LOGIN_INVALID')
      }
      this.selfId = String(selfId)
      const selfName = data && (data.nickname ?? data.nickName ?? data.name)
      this.selfName = typeof selfName === 'string' && selfName.trim().length > 0 ? selfName.trim() : undefined
      if (this.expectedSelfId !== undefined && this.selfId !== this.expectedSelfId) {
        this.fatal = new OneBotError(
          `OneBot logged in as ${this.selfId}, expected ${this.expectedSelfId}`,
          'ONEBOT_SELF_ID_MISMATCH',
        )
        this.lastError = this.fatal.message
        this.status = 'failed'
        this.#emitState()
        this.logger.error?.(`OneBot: ${this.fatal.message}`)
        try { socket.close(1008, 'self id mismatch') } catch { /* ignore */ }
        if (this.mode === 'server' && this.server !== undefined) {
          const server = this.server
          this.server = undefined
          try { server.close() } catch { /* ignore */ }
        }
        return
      }
      this.ready = true
      this.status = 'connected'
      this.reconnectAttempts = 0
      this.lastError = undefined
      this.#startHeartbeat(socket)
      this.logger.info?.(`OneBot: connected as ${this.selfId}`)
      this.#emitState()
      const queued = this.preReady
      this.preReady = []
      for (const event of queued) this.#emitEvent(event)
    } catch (error) {
      if (this.socket !== socket) return
      this.lastError = String(error?.message ?? error)
      this.logger.warn?.(`OneBot: login failed: ${this.lastError}`)
      try { socket.close(1011, 'login failed') } catch { /* ignore */ }
    }
  }

  #onFrame(data) {
    let message
    try {
      message = JSON.parse(typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : String(data))
    } catch {
      this.logger.warn?.('OneBot: ignored a non-JSON frame')
      return
    }
    if (message === null || typeof message !== 'object' || Array.isArray(message)) return
    if (typeof message.echo === 'string' && this.pending.has(message.echo)) {
      const entry = this.pending.get(message.echo)
      this.pending.delete(message.echo)
      clearTimeout(entry.timer)
      const status = message.status
      const retcode = message.retcode
      if ((status !== undefined && status !== 'ok' && status !== 'async') || (typeof retcode === 'number' && retcode !== 0)) {
        const wording = typeof message.wording === 'string' && message.wording.length > 0
          ? message.wording
          : typeof message.msg === 'string' && message.msg.length > 0
            ? message.msg
            : `OneBot action ${entry.action} failed`
        entry.reject(new OneBotError(wording, 'ONEBOT_ACTION_FAILED', { action: entry.action, status, retcode, wording }))
        return
      }
      entry.resolve(message.data ?? null)
      return
    }
    if (typeof message.post_type === 'string') {
      this.lastActivityAt = Date.now()
      if (!this.ready) {
        if (this.preReady.length >= 200) this.preReady.shift()
        this.preReady.push(message)
        return
      }
      this.#emitEvent(message)
    }
  }

  #emitEvent(event) {
    try {
      this.emit('event', event)
    } catch (error) {
      this.logger.error?.(`OneBot: event listener failed: ${String(error?.message ?? error)}`)
    }
  }

  #request(action, params, timeoutMs) {
    const socket = this.socket
    if (socket === undefined || socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new OneBotError('OneBot is not connected', 'ONEBOT_NOT_READY', { action }))
    }
    const echo = `qqsv-${Date.now().toString(36)}-${this.echoCounter++}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(echo)
        reject(new OneBotError(`OneBot action ${action} timed out after ${timeoutMs}ms`, 'ONEBOT_TIMEOUT', { action, timeoutMs }))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(echo, { resolve, reject, timer, action })
      try {
        socket.send(JSON.stringify({ action, params, echo }), error => {
          if (error === undefined || error === null) return
          const entry = this.pending.get(echo)
          if (entry !== undefined) {
            this.pending.delete(echo)
            clearTimeout(timer)
            entry.reject(new OneBotError(`OneBot send failed: ${String(error.message ?? error)}`, 'ONEBOT_SEND_FAILED', { action }))
          }
        })
      } catch (error) {
        this.pending.delete(echo)
        clearTimeout(timer)
        reject(new OneBotError(`OneBot send failed: ${String(error?.message ?? error)}`, 'ONEBOT_SEND_FAILED', { action }))
      }
    })
  }

  #startHeartbeat(socket) {
    if (this.heartbeatTimer !== undefined) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = setInterval(() => {
      if (this.socket !== socket || !this.ready) return
      const now = Date.now()
      if (now - this.lastActivityAt > this.heartbeatTimeoutMs) {
        this.lastError = 'OneBot heartbeat timed out'
        this.logger.warn?.('OneBot: heartbeat timed out; reconnecting')
        try { socket.terminate() } catch { /* ignore */ }
        return
      }
      try { socket.ping() } catch { /* ignore */ }
    }, this.heartbeatIntervalMs)
    this.heartbeatTimer.unref?.()
  }

  #scheduleReconnect() {
    if (this.mode !== 'client') return
    if (this.stopped || this.fatal !== undefined || this.reconnectTimer !== undefined) return
    const exponential = Math.min(this.reconnectMaxMs, this.reconnectMinMs * 2 ** Math.min(this.reconnectAttempts, 20))
    const delay = Math.max(50, Math.round(exponential * (0.8 + Math.random() * 0.4)))
    this.reconnectAttempts += 1
    this.status = 'reconnecting'
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      this.#connect()
    }, delay)
    this.reconnectTimer.unref?.()
    this.#emitState()
  }
}

// A tiny guard used by #serverAuthOk; kept outside the class so an accidental
// `undefined` comparison stays readable.
function provider(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}
