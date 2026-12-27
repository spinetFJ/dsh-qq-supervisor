/**
 * Sticker cache helpers. The cache is an ordinary directory of named image
 * files (PNG/JPEG/WebP/GIF). Scans are the source of truth, so files dropped
 * into the directory by hand are immediately listable and sendable.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { displayPath, sniffImageType } from './media.js'

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp'])

/** @param {Uint8Array} bytes */
function stickerDigest(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Refusal raised before a duplicate sticker would be written. The message
 * names every existing copy and its path so a tool caller can point at the
 * file it should reuse instead.
 */
export class StickerDuplicateError extends Error {
  /** @param {any[]} duplicates @param {string} digest */
  constructor(duplicates, digest) {
    const ordered = [...duplicates].sort((left, right) => left.file.localeCompare(right.file))
    const labels = ordered.map(item => `「${item.name}」 (${item.path})`).join('; ')
    super(`sticker already exists with identical content (sha256 ${digest}): ${labels}; not saved again. Use qq_sticker list or send the existing name instead`)
    this.name = 'StickerDuplicateError'
    this.code = 'STICKER_DUPLICATE'
    this.sha256 = digest
    this.existing = ordered[0]
    this.duplicates = ordered
  }
}

/** @param {string} name */
function withExtension(name) {
  return path.extname(name).toLowerCase()
}

/**
 * Turn an arbitrary user/model-provided name into a safe single filename stem.
 * Path separators and Windows-illegal characters are removed; non-ASCII names
 * (for example Chinese) are kept. The extension is chosen from the actual
 * image bytes later, never from this untrusted name.
 *
 * @param {unknown} value
 */
export function sanitizeStickerName(value) {
  let text = String(value ?? '').normalize('NFKC').trim()
  text = text.split(/[\\/]/).filter(Boolean).pop() ?? text
  if (IMAGE_EXTENSIONS.has(withExtension(text))) text = text.slice(0, -path.extname(text).length)
  text = text
    .replace(/[<>:"|?*\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .trim()
  if (text.length > 48) text = Array.from(text).slice(0, 48).join('').trim()
  if (text.length === 0 || text === '.' || text === '..') text = 'sticker'
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(text)) text = `_${text}`
  return text
}

/**
 * @param {string} directory
 * @param {string} file
 */
async function readStickerInfo(directory, file) {
  const absolute = path.join(directory, file)
  let info
  try {
    info = await fs.stat(absolute)
  } catch {
    return undefined
  }
  if (!info.isFile()) return undefined
  if (!IMAGE_EXTENSIONS.has(path.extname(file).toLowerCase())) return undefined
  let head
  try {
    const handle = await fs.open(absolute, 'r')
    try {
      head = Buffer.alloc(Math.min(16, info.size))
      if (head.length > 0) await handle.read(head, 0, head.length, 0)
    } finally {
      await handle.close()
    }
  } catch {
    return undefined
  }
  const type = sniffImageType(head)
  if (type === undefined) return undefined
  return {
    name: path.basename(file, path.extname(file)),
    file,
    path: displayPath(absolute),
    bytes: info.size,
    ext: path.extname(file).toLowerCase(),
    mime: type.mime,
    modifiedAt: info.mtimeMs,
  }
}

/**
 * List cache files. `total` is the number of valid image files before the
 * limit; `stickers` is the (possibly filtered and limited) page.
 *
 * @param {string} directory
 * @param {{ query?: string, limit?: number }} [options]
 */
export async function listStickers(directory, options = {}) {
  let entries
  try {
    entries = await fs.readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return { directory: displayPath(directory), total: 0, stickers: [] }
    throw error
  }
  const query = typeof options.query === 'string' ? options.query.trim().toLowerCase() : ''
  const limit = Number.isSafeInteger(options.limit) && options.limit > 0 ? options.limit : 100
  const rows = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (!IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue
    const info = await readStickerInfo(directory, entry.name)
    if (info !== undefined) rows.push(info)
  }
  const filtered = query.length > 0
    ? rows.filter(row => row.file.toLowerCase().includes(query))
    : rows
  filtered.sort((left, right) => (right.modifiedAt - left.modifiedAt) || left.file.localeCompare(right.file))
  return {
    directory: displayPath(directory),
    total: rows.length,
    stickers: filtered.slice(0, limit),
  }
}

/**
 * Resolve a sticker name (with or without its image extension) inside the
 * cache. Paths are deliberately rejected: only cache files can be sent.
 *
 * @param {string} directory
 * @param {unknown} spec
 */
export async function resolveSticker(directory, spec) {
  const raw = String(spec ?? '').trim()
  if (raw.length === 0) throw new Error('sticker name must not be empty')
  if (/[\\/]/.test(raw) || raw === '.' || raw === '..') {
    throw new Error('sticker must be a name from the sticker cache, not a path; use qq_sticker list to see names')
  }
  let entries
  try {
    entries = await fs.readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error('sticker cache is empty; save a sticker first with qq_sticker save')
    throw error
  }
  const names = entries.filter(entry => entry.isFile() && IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase()))
    .map(entry => entry.name)
  const lower = raw.toLowerCase()
  let matches = names.filter(file => file.toLowerCase() === lower)
  if (matches.length === 0) {
    matches = names.filter(file => path.basename(file, path.extname(file)).toLowerCase() === lower)
  }
  if (matches.length === 0) throw new Error(`sticker not found: ${raw}; use qq_sticker list to see cached names`)
  if (matches.length > 1) {
    throw new Error(`sticker name ${raw} matches several files (${matches.join(', ')}); use the full file name`)
  }
  const info = await readStickerInfo(directory, matches[0])
  if (info === undefined) throw new Error(`not a readable image sticker: ${matches[0]}`)
  return info
}

/**
 * Save image bytes as a sticker. Names are sanitized and extensions come from
 * the actual image signature. Before writing, the SHA-256 of the bytes is
 * compared with every cached sticker; identical content is refused with a
 * StickerDuplicateError naming the existing sticker(s), even under another
 * name. Different content may share a name and gets a numeric suffix instead
 * of overwriting.
 *
 * @param {string} directory
 * @param {{ bytes: Uint8Array, name?: unknown, maxBytes: number, maxCount: number }} input
 * @returns {Promise<ReturnType<typeof readStickerInfo> & { created: boolean, sha256: string }>}
 */
export async function saveSticker(directory, input) {
  const bytes = Buffer.isBuffer(input.bytes) ? input.bytes : Buffer.from(input.bytes)
  const type = sniffImageType(bytes)
  if (type === undefined) throw new Error('sticker must be a PNG, JPEG, WebP or GIF image')
  if (bytes.length > input.maxBytes) {
    throw new Error(`sticker is ${bytes.length} bytes, over the ${input.maxBytes}-byte sticker limit`)
  }
  await fs.mkdir(directory, { recursive: true })
  const sha256 = stickerDigest(bytes)
  const cached = await listStickers(directory, { limit: 100_000 })
  const duplicates = []
  for (const row of cached.stickers) {
    if (row.bytes !== bytes.length) continue
    let other
    try {
      other = await fs.readFile(path.join(directory, row.file))
    } catch {
      continue
    }
    if (stickerDigest(other) === sha256) duplicates.push({ ...row, sha256 })
  }
  if (duplicates.length > 0) throw new StickerDuplicateError(duplicates, sha256)
  if (Number.isFinite(input.maxCount) && cached.total >= input.maxCount) {
    throw new Error(`sticker cache already holds ${cached.total} stickers (limit ${input.maxCount}); remove one before saving more`)
  }
  const base = sanitizeStickerName(input.name)
  let suffix = 1
  for (;;) {
    const file = `${base}${suffix === 1 ? '' : `-${suffix}`}${type.ext}`
    const target = path.join(directory, file)
    try {
      await fs.writeFile(target, bytes, { flag: 'wx' })
      const info = await readStickerInfo(directory, file)
      return { ...info, created: true, sha256 }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      let existing
      try { existing = await fs.readFile(target) } catch { existing = undefined }
      if (existing !== undefined && existing.equals(bytes)) {
        const info = await readStickerInfo(directory, file)
        if (info !== undefined) throw new StickerDuplicateError([{ ...info, sha256 }], sha256)
      }
      suffix += 1
      if (suffix > 9999) throw new Error('could not find a free sticker filename')
    }
  }
}

/**
 * Remove one cached sticker by name. Only cache files can be removed.
 *
 * @param {string} directory
 * @param {unknown} spec
 */
export async function removeSticker(directory, spec) {
  const info = await resolveSticker(directory, spec)
  await fs.unlink(path.join(directory, info.file))
  return info
}
