/**
 * Owner-only HTTP routes for the settings-page workspace panel.
 *
 * The browser half of the plugin cannot touch the filesystem directly, so the
 * runtime exposes one authenticated, same-origin route for the workspace:
 *
 *   GET  /qq-supervisor/workspace/state
 *   GET  /qq-supervisor/workspace/setup-status
 *   GET  /qq-supervisor/workspace/file?path=<relative path>
 *   POST /qq-supervisor/workspace/file      { path, content, expectedRevision }
 *   POST /qq-supervisor/workspace/relocate  { path }
 *
 * Only structurally valid JSON is accepted, bodies are bounded, and every
 * runtime error is returned as JSON so the settings page can show the actual
 * reason instead of an empty failed response.
 */

import { WORKSPACE_EDIT_MAX_BYTES } from './workspace-editor.js'

export const WORKSPACE_ROUTE_PREFIX = '/qq-supervisor/workspace'
const MAX_BODY_BYTES = WORKSPACE_EDIT_MAX_BYTES * 2 + 64 * 1024

/** @param {any} res @param {number} status @param {any} payload */
function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

/** @param {any} res @param {'GET' | 'POST'} allow */
function methodNotAllowed(res, allow) {
  res.statusCode = 405
  res.setHeader('allow', allow)
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.end(JSON.stringify({ ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: `use ${allow}` } }))
}

/** @param {any} req @param {number} limit */
async function readBoundedBody(req, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > limit) {
      req.resume?.()
      return { tooLarge: true, text: '' }
    }
    chunks.push(buffer)
  }
  return { tooLarge: false, text: Buffer.concat(chunks, size).toString('utf8') }
}

/** @param {unknown} error */
function statusForError(error) {
  switch (error?.code) {
    case 'WORKSPACE_FILE_NOT_FOUND':
    case 'WORKSPACE_DIRECTORY_NOT_FOUND':
    case 'ENOENT':
    case 'ENOTDIR':
      return 404
    case 'WORKSPACE_CONFLICT':
    case 'WORKSPACE_BUSY':
      return 409
    case 'WORKSPACE_FILE_TOO_LARGE':
      return 413
    case 'WORKSPACE_FILE_BINARY':
    case 'WORKSPACE_INVALID_PATH':
    case 'WORKSPACE_INVALID_CONTENT':
    case 'WORKSPACE_SYMLINK':
    case 'WORKSPACE_NOT_FILE':
    case 'WORKSPACE_NOT_DIRECTORY':
      return 400
    default:
      return 500
  }
}

/** @param {unknown} error */
function errorPayload(error) {
  return {
    ok: false,
    error: {
      code: typeof error?.code === 'string' ? error.code : 'WORKSPACE_ERROR',
      message: String(error?.message ?? error),
      ...(error?.currentRevision !== undefined ? { currentRevision: error.currentRevision } : {}),
      ...(error?.path !== undefined ? { path: error.path } : {}),
    },
  }
}

/**
 * Build the route handler bound to one runtime. The runtime methods perform
 * the actual state updates, so the settings page and agent tools share them.
 * @param {any} runtime
 */
export function createWorkspaceHandler(runtime) {
  return async (req, res, peer) => {
    try {
      if (peer?.principal?.kind !== 'owner') {
        sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'owner access required' } })
        return
      }
      const url = new URL(String(req.url ?? '/'), 'http://localhost')
      const suffix = url.pathname === WORKSPACE_ROUTE_PREFIX
        ? ''
        : url.pathname.startsWith(`${WORKSPACE_ROUTE_PREFIX}/`)
          ? url.pathname.slice(WORKSPACE_ROUTE_PREFIX.length + 1)
          : undefined
      if (suffix === undefined) {
        sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'unknown workspace route' } })
        return
      }

      if (suffix === 'state') {
        if (req.method !== 'GET') {
          methodNotAllowed(res, 'GET')
          return
        }
        sendJson(res, 200, { ok: true, ...(await runtime.workspaceState()) })
        return
      }

      if (suffix === 'setup-status') {
        if (req.method !== 'GET') {
          methodNotAllowed(res, 'GET')
          return
        }
        sendJson(res, 200, { ok: true, ...(await runtime.setupStatus()) })
        return
      }

      if (suffix === 'file') {
        if (req.method === 'GET') {
          const path = url.searchParams.get('path')
          sendJson(res, 200, { ok: true, ...(await runtime.workspaceReadFile(path)) })
          return
        }
        if (req.method !== 'POST') {
          methodNotAllowed(res, 'GET, POST')
          return
        }
        const essence = String(req.headers['content-type']).split(';', 1)[0]?.trim().toLowerCase()
        if (essence !== 'application/json') {
          sendJson(res, 415, { ok: false, error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'content-type must be application/json' } })
          return
        }
        const body = await readBoundedBody(req, MAX_BODY_BYTES)
        if (body.tooLarge) {
          sendJson(res, 413, { ok: false, error: { code: 'PAYLOAD_TOO_LARGE', message: 'request body is too large' } })
          return
        }
        let parsed
        try {
          parsed = JSON.parse(body.text)
        } catch {
          sendJson(res, 400, { ok: false, error: { code: 'BAD_REQUEST', message: 'request body must be valid JSON' } })
          return
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          sendJson(res, 400, { ok: false, error: { code: 'BAD_REQUEST', message: 'request body must be a JSON object' } })
          return
        }
        sendJson(res, 200, {
          ok: true,
          ...(await runtime.workspaceWriteFile({
            path: parsed.path,
            content: parsed.content,
            expectedRevision: parsed.expectedRevision,
          })),
        })
        return
      }

      if (suffix === 'relocate') {
        if (req.method !== 'POST') {
          methodNotAllowed(res, 'POST')
          return
        }
        const essence = String(req.headers['content-type']).split(';', 1)[0]?.trim().toLowerCase()
        if (essence !== 'application/json') {
          sendJson(res, 415, { ok: false, error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'content-type must be application/json' } })
          return
        }
        const body = await readBoundedBody(req, MAX_BODY_BYTES)
        if (body.tooLarge) {
          sendJson(res, 413, { ok: false, error: { code: 'PAYLOAD_TOO_LARGE', message: 'request body is too large' } })
          return
        }
        let parsed
        try {
          parsed = JSON.parse(body.text)
        } catch {
          sendJson(res, 400, { ok: false, error: { code: 'BAD_REQUEST', message: 'request body must be valid JSON' } })
          return
        }
        if (parsed === null || typeof parsed !== 'object' || typeof parsed.path !== 'string') {
          sendJson(res, 400, { ok: false, error: { code: 'BAD_REQUEST', message: 'request body must be a JSON object with a string path' } })
          return
        }
        sendJson(res, 200, { ok: true, ...(await runtime.relocateWorkspaceFromSettings(parsed.path)) })
        return
      }

      sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'unknown workspace route' } })
    } catch (error) {
      sendJson(res, statusForError(error), errorPayload(error))
    }
  }
}
