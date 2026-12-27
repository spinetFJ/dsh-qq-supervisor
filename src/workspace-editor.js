/**
 * Safe, bounded text-file editing inside the supervisor workspace.
 *
 * These helpers are shared by the settings-page workspace panel and its Host
 * HTTP route. Every path is relative to the current workspace root: absolute
 * paths, `..` segments, NUL bytes and symlinks in the path are rejected.
 * Files are read as strict UTF-8 text and written with an optimistic revision
 * check, so a stale editor tab cannot silently overwrite another edit.
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

/** Largest text file the editor will read or write. */
export const WORKSPACE_EDIT_MAX_BYTES = 1024 * 1024
/** Largest number of files returned in one workspace listing. */
export const WORKSPACE_LIST_MAX_FILES = 1000
/** Probe this many bytes when marking likely-binary files in the listing. */
const BINARY_PROBE_BYTES = 4096

/** @param {string} code @param {string} message @param {Record<string, any>} [extra] */
export function workspaceEditError(code, message, extra) {
  const error = new Error(message)
  error.code = code
  if (extra !== undefined) Object.assign(error, extra)
  return error
}

/** @param {Buffer | string} value */
export function workspaceRevision(value) {
  return createHash('sha256').update(value).digest('hex')
}

/**
 * Normalize a user-facing relative path (forward slashes) and reject anything
 * that could escape the workspace or name an absolute path.
 * @param {unknown} input
 * @returns {string}
 */
export function normalizeWorkspaceRelativePath(input) {
  if (typeof input !== 'string' || input.length === 0) {
    throw workspaceEditError('WORKSPACE_INVALID_PATH', 'a non-empty relative file path is required')
  }
  if (input.includes('\0')) {
    throw workspaceEditError('WORKSPACE_INVALID_PATH', 'the file path contains a NUL byte')
  }
  const slashes = input.replace(/\\/g, '/')
  if (slashes.startsWith('/') || /^[A-Za-z]:/.test(slashes)) {
    throw workspaceEditError('WORKSPACE_INVALID_PATH', 'the file path must be relative to the workspace root')
  }
  const parts = slashes.split('/')
  if (parts.some(part => part.length === 0 || part === '.' || part === '..')) {
    throw workspaceEditError('WORKSPACE_INVALID_PATH', 'the file path contains an empty, "." or ".." segment')
  }
  if (parts.some(part => /[\u0000-\u001f]/.test(part))) {
    throw workspaceEditError('WORKSPACE_INVALID_PATH', 'the file path contains control characters')
  }
  return parts.join('/')
}

/**
 * Walk a relative path one segment at a time. Symlinks are never followed.
 * With `create`, missing intermediate directories are created one at a time so
 * a concurrent symlink cannot redirect the remaining walk.
 *
 * @param {string} root
 * @param {string[]} parts
 * @param {{ create?: boolean }} [options]
 */
async function locate(root, parts, options = {}) {
  let current = path.resolve(root)
  for (let index = 0; index < parts.length; index += 1) {
    const target = path.join(current, parts[index])
    let info
    try {
      info = await fs.lstat(target)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      if (options.create === true && index < parts.length - 1) {
        try {
          await fs.mkdir(target)
        } catch (mkdirError) {
          if (mkdirError?.code !== 'EEXIST') throw mkdirError
        }
        info = await fs.lstat(target)
      } else {
        return { target, exists: false, info: undefined }
      }
    }
    if (info.isSymbolicLink()) {
      throw workspaceEditError('WORKSPACE_SYMLINK', `symlinks cannot be edited through the workspace panel: ${parts.slice(0, index + 1).join('/')}`)
    }
    if (index < parts.length - 1) {
      if (!info.isDirectory()) {
        throw workspaceEditError('WORKSPACE_NOT_DIRECTORY', `not a directory: ${parts.slice(0, index + 1).join('/')}`)
      }
    } else {
      if (!info.isFile()) {
        throw workspaceEditError('WORKSPACE_NOT_FILE', `not a regular file: ${parts.join('/')}`)
      }
      return { target, exists: true, info }
    }
    current = target
  }
  return { target: current, exists: false, info: undefined }
}

/** @param {string} root @param {string} relative */
async function locateRelative(root, relative, options) {
  const normalized = normalizeWorkspaceRelativePath(relative)
  const result = await locate(root, normalized.split('/'), options)
  return { normalized, ...result }
}

/** @param {Buffer} bytes */
function decodeUtf8(bytes) {
  if (bytes.includes(0)) {
    throw workspaceEditError('WORKSPACE_FILE_BINARY', 'this file looks like binary data and cannot be edited as UTF-8 text')
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw workspaceEditError('WORKSPACE_FILE_BINARY', 'this file is not valid UTF-8 text and cannot be edited here')
  }
}

/**
 * Read a text file from the workspace.
 *
 * @param {string} root
 * @param {string} relative
 * @param {{ maxBytes?: number }} [options]
 */
export async function readWorkspaceFile(root, relative, options = {}) {
  const maxBytes = options.maxBytes ?? WORKSPACE_EDIT_MAX_BYTES
  const { normalized, target, exists, info } = await locateRelative(root, relative, { create: false })
  if (!exists || info === undefined) {
    throw workspaceEditError('WORKSPACE_FILE_NOT_FOUND', `workspace file not found: ${normalized}`)
  }
  if (info.size > maxBytes) {
    throw workspaceEditError('WORKSPACE_FILE_TOO_LARGE', `workspace file is ${info.size} bytes, over the ${maxBytes}-byte text limit: ${normalized}`)
  }
  const bytes = await fs.readFile(target)
  const content = decodeUtf8(bytes)
  return {
    path: normalized,
    content,
    revision: workspaceRevision(bytes),
    bytes: bytes.length,
    mtimeMs: Number(info.mtimeMs ?? 0),
  }
}

/**
 * Verify that a file is still at the revision an editor loaded. New files must
 * pass `null` (or `undefined`); an existing file must pass its exact revision.
 *
 * @param {string} root
 * @param {string} relative
 * @param {string | null | undefined} expectedRevision
 */
export async function assertWorkspaceRevision(root, relative, expectedRevision) {
  const { normalized, target, exists, info } = await locateRelative(root, relative, { create: false })
  if (!exists || info === undefined) {
    if (expectedRevision === undefined || expectedRevision === null) {
      return { path: normalized, exists: false, target, revision: null }
    }
    throw workspaceEditError('WORKSPACE_CONFLICT', `workspace file no longer exists: ${normalized}`, {
      currentRevision: null,
      path: normalized,
    })
  }
  if (typeof expectedRevision !== 'string' || expectedRevision.length === 0) {
    throw workspaceEditError('WORKSPACE_CONFLICT', `workspace file already exists; reload it before saving: ${normalized}`, {
      currentRevision: workspaceRevision(await fs.readFile(target)),
      path: normalized,
    })
  }
  const bytes = await fs.readFile(target)
  const revision = workspaceRevision(bytes)
  if (revision !== expectedRevision) {
    throw workspaceEditError('WORKSPACE_CONFLICT', `workspace file changed since it was loaded: ${normalized}`, {
      currentRevision: revision,
      path: normalized,
    })
  }
  return { path: normalized, exists: true, target, revision }
}

/**
 * Write one UTF-8 text file inside the workspace. Existing files require the
 * exact revision from the last read; missing files are created only when the
 * caller passes `null`. Parent directories are created as needed.
 *
 * @param {string} root
 * @param {string} relative
 * @param {string} content
 * @param {string | null | undefined} expectedRevision
 * @param {{ maxBytes?: number }} [options]
 */
export async function writeWorkspaceFile(root, relative, content, expectedRevision, options = {}) {
  if (typeof content !== 'string') {
    throw workspaceEditError('WORKSPACE_INVALID_CONTENT', 'file content must be a string')
  }
  const maxBytes = options.maxBytes ?? WORKSPACE_EDIT_MAX_BYTES
  const bytes = Buffer.from(content, 'utf8')
  if (bytes.length > maxBytes) {
    throw workspaceEditError('WORKSPACE_FILE_TOO_LARGE', `file content is ${bytes.length} bytes, over the ${maxBytes}-byte limit`)
  }
  const checked = await assertWorkspaceRevision(root, relative, expectedRevision)
  const { normalized, target, exists } = await locateRelative(root, relative, { create: true })
  if (!exists && checked.exists) {
    throw workspaceEditError('WORKSPACE_CONFLICT', `workspace file changed while saving: ${normalized}`, { currentRevision: null, path: normalized })
  }
  const directory = path.dirname(target)
  const temporary = path.join(directory, `.${path.basename(target)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`)
  try {
    await fs.writeFile(temporary, bytes, { flag: 'wx' })
    try {
      await fs.rename(temporary, target)
    } catch (error) {
      if (!exists || !['EPERM', 'EACCES', 'EEXIST', 'EBUSY'].includes(error?.code)) throw error
      // Windows can refuse to replace a file held open by another reader for a
      // brief moment. Keep the edit instead of losing the user's text.
      await fs.writeFile(target, bytes)
      await fs.rm(temporary, { force: true })
    }
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {})
    throw error
  }
  const info = await fs.stat(target)
  return {
    path: normalized,
    content,
    revision: workspaceRevision(bytes),
    bytes: bytes.length,
    mtimeMs: Number(info.mtimeMs ?? 0),
  }
}

/**
 * Recursively list regular files in the workspace. Symlinks are skipped, and
 * the listing is capped so a large workspace cannot lock up the settings page.
 * `editable` is a cheap hint (size + NUL probe); the full UTF-8 check happens
 * when the file is opened.
 *
 * @param {string} root
 * @param {{ maxFiles?: number, maxEditableBytes?: number }} [options]
 */
export async function listWorkspaceFiles(root, options = {}) {
  const maxFiles = options.maxFiles ?? WORKSPACE_LIST_MAX_FILES
  const maxEditableBytes = options.maxEditableBytes ?? WORKSPACE_EDIT_MAX_BYTES
  const files = []
  let truncated = false
  const stack = [{ directory: path.resolve(root), prefix: '' }]
  while (stack.length > 0 && !truncated) {
    const { directory, prefix } = stack.pop()
    let entries
    try {
      entries = await fs.readdir(directory, { withFileTypes: true })
    } catch (error) {
      if (prefix === '' && error?.code === 'ENOENT') return { files, truncated: false }
      throw error
    }
    entries.sort((left, right) => left.name.localeCompare(right.name))
    const directories = []
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const relative = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) {
        directories.push({ directory: path.join(directory, entry.name), prefix: relative })
        continue
      }
      if (!entry.isFile()) continue
      if (files.length >= maxFiles) {
        truncated = true
        break
      }
      let info
      try {
        info = await fs.lstat(path.join(directory, entry.name))
      } catch {
        continue
      }
      let editable = info.size <= maxEditableBytes
      let reason
      if (!editable) {
        reason = 'too-large'
      } else if (info.size > 0) {
        try {
          const handle = await fs.open(path.join(directory, entry.name), 'r')
          try {
            const probe = Buffer.alloc(Math.min(BINARY_PROBE_BYTES, info.size))
            await handle.read(probe, 0, probe.length, 0)
            if (probe.includes(0)) {
              editable = false
              reason = 'binary'
            }
          } finally {
            await handle.close()
          }
        } catch {
          editable = false
          reason = 'unreadable'
        }
      }
      files.push({
        path: relative,
        size: info.size,
        mtimeMs: Number(info.mtimeMs ?? 0),
        editable,
        ...(reason === undefined ? {} : { reason }),
      })
    }
    // Depth-first order with alphabetically ascending siblings: push in reverse.
    for (let index = directories.length - 1; index >= 0; index -= 1) stack.push(directories[index])
  }
  files.sort((left, right) => left.path.localeCompare(right.path))
  return { files, truncated }
}
