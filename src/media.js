/**
 * QQ attachment helpers: source decoding, bounded HTTP/OneBot file reads and
 * content-addressed storage under the plugin's media directory.
 *
 * The runtime is responsible for resolving OneBot file ids and calling the
 * network; this module stays independent of Cordis and of the OneBot client so
 * the byte handling and naming rules can be tested directly.
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const IMAGE_TYPES = [
  { ext: '.png', mime: 'image/png', matches: bytes => bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a },
  { ext: '.jpg', mime: 'image/jpeg', matches: bytes => bytes.length >= 3
    && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff },
  { ext: '.gif', mime: 'image/gif', matches: bytes => bytes.length >= 6
    && (Buffer.from(bytes.subarray(0, 6)).toString('ascii') === 'GIF87a'
      || Buffer.from(bytes.subarray(0, 6)).toString('ascii') === 'GIF89a') },
  { ext: '.webp', mime: 'image/webp', matches: bytes => bytes.length >= 12
    && Buffer.from(bytes.subarray(0, 4)).toString('ascii') === 'RIFF'
    && Buffer.from(bytes.subarray(8, 12)).toString('ascii') === 'WEBP' },
]

/** @param {Uint8Array} bytes */
export function sniffImageType(bytes) {
  for (const type of IMAGE_TYPES) {
    if (type.matches(bytes)) return { ext: type.ext, mime: type.mime }
  }
  return undefined
}

/** Render a Windows or POSIX path with forward slashes for model-facing data. */
export function displayPath(file) {
  return String(file).replace(/\\/g, '/')
}

/**
 * @param {string} cwd
 * @param {string} mediaDir
 */
export function resolveMediaRoot(cwd, mediaDir) {
  const raw = typeof mediaDir === 'string' && mediaDir.trim().length > 0 ? mediaDir.trim() : '.qq-media'
  return path.resolve(cwd, raw)
}

/** @param {string} name */
export function safeExtension(name) {
  const text = String(name ?? '').split(/[?#]/, 1)[0]
  const base = text.split(/[\\/]/).filter(Boolean).pop() ?? ''
  const ext = path.extname(base).toLowerCase()
  return /^\.[a-z0-9]{1,10}$/i.test(ext) ? ext : ''
}

/**
 * Save bytes under the media root using a content hash. Images accepted by the
 * DSH attachment store get their extension from the actual bytes rather than
 * from the untrusted source name. Existing equal-sized files are reused.
 *
 * @param {string} root
 * @param {{ kind: 'image'|'file', name?: string, bytes: Uint8Array }} input
 * @returns {Promise<{ path: string, kind: 'image'|'file', bytes: number, ext: string, cached: boolean, mime?: string }>}
 */
export async function saveMediaBytes(root, input) {
  const bytes = Buffer.isBuffer(input.bytes) ? input.bytes : Buffer.from(input.bytes)
  const image = sniffImageType(bytes)
  if (input.kind === 'image' && image === undefined) {
    throw new Error('unsupported image format: only PNG, JPEG, WebP and GIF can be stored as images')
  }
  const kind = image !== undefined ? 'image' : 'file'
  const ext = image !== undefined ? image.ext : safeExtension(input.name) || '.bin'
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 32)
  const directory = path.join(root, kind === 'image' ? 'images' : 'files')
  const target = path.join(directory, `${hash}${ext}`)
  await fs.mkdir(directory, { recursive: true })
  let cached = false
  try {
    const info = await fs.stat(target)
    cached = info.isFile() && info.size === bytes.length
  } catch {
    cached = false
  }
  if (!cached) {
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
    await fs.writeFile(temporary, bytes)
    try {
      await fs.rename(temporary, target)
    } catch (error) {
      try { await fs.rm(temporary, { force: true }) } catch { /* ignore cleanup failure */ }
      // Windows rename cannot replace an existing file. Retry after removing
      // a stale target with the same content hash name.
      try {
        await fs.rm(target, { force: true })
        await fs.rename(temporary, target)
      } catch {
        throw error
      }
    }
  }
  return {
    path: displayPath(target),
    kind,
    bytes: bytes.length,
    ext,
    cached,
    ...(image === undefined ? {} : { mime: image.mime }),
  }
}

function ensureSize(bytes, maxBytes) {
  if (bytes.length > maxBytes) throw new Error(`media file exceeds the ${maxBytes}-byte limit`)
  return bytes
}

async function readLocalSource(file, maxBytes) {
  const info = await fs.stat(file)
  if (!info.isFile()) throw new Error('media source is not a regular file')
  if (info.size > maxBytes) throw new Error(`media file exceeds the ${maxBytes}-byte limit`)
  const bytes = await fs.readFile(file)
  return ensureSize(bytes, maxBytes)
}

async function readHttpSource(url, { maxBytes, timeoutMs, signal, fetchImpl }) {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  timer.unref?.()
  const onAbort = () => controller.abort(signal?.reason ?? new Error('media download aborted'))
  if (signal !== undefined) {
    if (signal.aborted) {
      clearTimeout(timer)
      throw signal.reason ?? new Error('media download aborted')
    }
    signal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    let response
    try {
      response = await fetchImpl(url, { signal: controller.signal, redirect: 'follow' })
    } catch (error) {
      if (timedOut) throw new Error(`media download timed out after ${timeoutMs}ms`)
      if (signal?.aborted) throw signal.reason ?? new Error('media download aborted')
      throw error
    }
    if (!response.ok) throw new Error(`media download failed with HTTP ${response.status}`)
    const declared = Number(response.headers?.get?.('content-length'))
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`media file exceeds the ${maxBytes}-byte limit`)
    }
    const reader = response.body?.getReader?.()
    if (reader === undefined) {
      return ensureSize(Buffer.from(await response.arrayBuffer()), maxBytes)
    }
    const chunks = []
    let total = 0
    for (;;) {
      let chunk
      try {
        chunk = await reader.read()
      } catch (error) {
        if (timedOut) throw new Error(`media download timed out after ${timeoutMs}ms`)
        if (signal?.aborted) throw signal.reason ?? new Error('media download aborted')
        throw error
      }
      if (chunk.done) break
      total += chunk.value.byteLength
      if (total > maxBytes) {
        try { await reader.cancel() } catch { /* ignore */ }
        throw new Error(`media file exceeds the ${maxBytes}-byte limit`)
      }
      chunks.push(Buffer.from(chunk.value))
    }
    return Buffer.concat(chunks, total)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
  }
}

/**
 * Read a media source returned by OneBot or a message segment. Supports
 * http(s), base64://, data:, file:// and absolute local paths.
 *
 * @param {string} source
 * @param {{ maxBytes: number, timeoutMs: number, signal?: AbortSignal, fetchImpl?: typeof fetch }} options
 * @returns {Promise<Buffer>}
 */
export async function readMediaSource(source, options) {
  if (typeof source !== 'string' || source.length === 0) throw new Error('empty media source')
  const { maxBytes, timeoutMs, signal } = options
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') throw new Error('fetch is unavailable in this runtime')
  if (signal?.aborted) throw signal.reason ?? new Error('media download aborted')
  if (/^https?:\/\//i.test(source)) return readHttpSource(source, { maxBytes, timeoutMs, signal, fetchImpl })
  if (/^base64:\/\//i.test(source)) {
    const bytes = Buffer.from(source.slice('base64://'.length), 'base64')
    return ensureSize(bytes, maxBytes)
  }
  if (/^data:/i.test(source)) {
    const comma = source.indexOf(',')
    if (comma < 0) throw new Error('invalid data URL')
    const header = source.slice(0, comma)
    const body = source.slice(comma + 1)
    const bytes = /;base64/i.test(header) ? Buffer.from(body, 'base64') : Buffer.from(decodeURIComponent(body), 'utf8')
    return ensureSize(bytes, maxBytes)
  }
  if (/^file:\/\//i.test(source)) {
    let file
    try {
      file = fileURLToPath(source)
    } catch {
      let fallback = source.slice('file://'.length)
      try { fallback = decodeURIComponent(fallback) } catch { /* keep raw */ }
      if (/^\/[A-Za-z]:[\\/]/.test(fallback)) fallback = fallback.slice(1)
      file = fallback
    }
    return readLocalSource(file, maxBytes)
  }
  if (path.isAbsolute(source)) return readLocalSource(source, maxBytes)
  throw new Error('unsupported media source')
}

export const MEDIA_LIMITS_DEFAULT = {
  maxBytes: 50 * 1024 * 1024,
  timeoutMs: 30_000,
}
