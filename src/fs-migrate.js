/**
 * Best-effort directory migration used when a configurable cache directory
 * changes. Files are never overwritten: identical targets are deduplicated,
 * and a different same-named file gets a `.qq-moved-N` suffix.
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

/** @param {string} parent @param {string} candidate */
function isInside(parent, candidate) {
  const relative = path.relative(parent, candidate)
  return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative)
}

/** @param {string} left @param {string} right */
async function sameContent(left, right) {
  const [leftInfo, rightInfo] = await Promise.all([fs.stat(left), fs.stat(right)])
  if (!leftInfo.isFile() || !rightInfo.isFile() || leftInfo.size !== rightInfo.size) return false
  if (leftInfo.size > 64 * 1024 * 1024) return false
  const [leftHash, rightHash] = await Promise.all([
    fs.readFile(left).then(bytes => createHash('sha256').update(bytes).digest('hex')),
    fs.readFile(right).then(bytes => createHash('sha256').update(bytes).digest('hex')),
  ])
  return leftHash === rightHash
}

/** @param {string} source @param {string} target */
async function moveFile(source, target) {
  try {
    await fs.rename(source, target)
    return
  } catch (error) {
    if (error?.code !== 'EXDEV' && error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error
  }
  await fs.copyFile(source, target)
  await fs.unlink(source)
}

/** @param {string} original */
async function uniqueTarget(original) {
  const directory = path.dirname(original)
  const extension = path.extname(original)
  const stem = path.basename(original, extension)
  for (let index = 1; index < 10_000; index += 1) {
    const candidate = path.join(directory, `${stem}.qq-moved-${index}${extension}`)
    try {
      await fs.lstat(candidate)
    } catch (error) {
      if (error?.code === 'ENOENT') return candidate
      throw error
    }
  }
  throw new Error('could not find a free migration filename')
}

/** @param {string} original */
async function uniqueBackup(original) {
  const directory = path.dirname(original)
  const extension = path.extname(original)
  const stem = path.basename(original, extension)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  for (let index = 1; index < 10_000; index += 1) {
    const candidate = path.join(directory, `${stem}.qq-backup-${stamp}${index === 1 ? '' : `-${index}`}${extension}`)
    try {
      await fs.lstat(candidate)
    } catch (error) {
      if (error?.code === 'ENOENT') return candidate
      throw error
    }
  }
  throw new Error('could not find a free backup filename')
}

/**
 * Move one state file into a workspace. An identical destination is reused;
 * a different existing destination is first renamed to a timestamped
 * `.qq-backup-...` sibling, so neither file is lost.
 *
 * @param {string} sourceFile
 * @param {string} targetFile
 */
export async function moveFileSafely(sourceFile, targetFile) {
  const source = path.resolve(sourceFile)
  const target = path.resolve(targetFile)
  if (source === target) return { moved: false, deduplicated: false, skipped: true }
  try {
    const [sourceReal, targetReal] = await Promise.all([fs.realpath(source), fs.realpath(target)])
    if (sourceReal === targetReal) return { moved: false, deduplicated: false, skipped: true }
  } catch { /* target may not exist yet */ }
  let sourceInfo
  try {
    sourceInfo = await fs.stat(source)
  } catch (error) {
    if (error?.code === 'ENOENT') return { moved: false, deduplicated: false, skipped: true }
    throw error
  }
  if (!sourceInfo.isFile()) throw new Error(`not a regular file: ${source}`)
  let targetExists = true
  try {
    await fs.lstat(target)
  } catch (error) {
    if (error?.code === 'ENOENT') targetExists = false
    else throw error
  }
  if (!targetExists) {
    await moveFile(source, target)
    return { moved: true, deduplicated: false }
  }
  if (await sameContent(source, target)) {
    await fs.unlink(source)
    return { moved: false, deduplicated: true }
  }
  const backup = await uniqueBackup(target)
  await moveFile(target, backup)
  await moveFile(source, target)
  return { moved: true, deduplicated: false, backedUp: backup }
}

/**
 * Recursively move the contents of one directory into another. Existing
 * identical files are collapsed; different files with the same name are kept
 * by renaming the incoming file.
 *
 * @param {string} sourceDir
 * @param {string} targetDir
 * @returns {Promise<{ movedFiles: number, movedDirectories: number, deduplicated: number, renamed: number, errors: { path: string, message: string }[] }>}
 */
export async function moveDirectoryContents(sourceDir, targetDir) {
  const source = path.resolve(sourceDir)
  const target = path.resolve(targetDir)
  const stats = { movedFiles: 0, movedDirectories: 0, deduplicated: 0, renamed: 0, errors: [] }
  if (source === target) return stats
  try {
    const [sourceReal, targetReal] = await Promise.all([fs.realpath(source), fs.realpath(target)])
    if (sourceReal === targetReal) return stats
  } catch { /* target may not exist yet */ }
  if (isInside(source, target)) throw new Error('cannot move a directory into one of its own subdirectories')
  let entries
  try {
    entries = await fs.readdir(source, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return stats
    throw error
  }
  await fs.mkdir(target, { recursive: true })
  for (const entry of entries) {
    const from = path.join(source, entry.name)
    const baseTarget = path.join(target, entry.name)
    try {
      if (entry.isDirectory()) {
        const sub = await moveDirectoryContents(from, baseTarget)
        stats.movedFiles += sub.movedFiles
        stats.movedDirectories += sub.movedDirectories + 1
        stats.deduplicated += sub.deduplicated
        stats.renamed += sub.renamed
        stats.errors.push(...sub.errors)
        try { await fs.rmdir(from) } catch { /* non-empty or already gone */ }
        continue
      }
      if (!entry.isFile()) continue
      let destination = baseTarget
      let exists = true
      try {
        await fs.lstat(baseTarget)
      } catch (error) {
        if (error?.code === 'ENOENT') exists = false
        else throw error
      }
      if (exists) {
        if (await sameContent(from, baseTarget)) {
          await fs.unlink(from)
          stats.deduplicated += 1
          continue
        }
        destination = await uniqueTarget(baseTarget)
        stats.renamed += 1
      }
      await moveFile(from, destination)
      stats.movedFiles += 1
    } catch (error) {
      stats.errors.push({ path: from, message: String(error?.message ?? error) })
    }
  }
  try { await fs.rmdir(source) } catch { /* keeps non-empty source when a move failed */ }
  return stats
}
