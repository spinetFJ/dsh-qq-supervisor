/**
 * The supervisor's curated long-term memory is a plain markdown file in its
 * workspace. It is loaded into the supervisor's prompt (bounded) and edited
 * through the qq_memory tool; it is not a database or a vector index.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { clipUtf8 } from './lib/text.js'

const TEMPLATE = [
  '# QQ 总控长期记忆',
  '',
  '> 这是 QQ 总控通过 qq_memory 工具维护的长期记忆：值得长期记住的人、偏好、约定和未完成事项。',
  '> 不要在这里保存 token、密码等凭据。',
  '',
].join('\n')

/**
 * @param {string} cwd
 * @param {string} fileName
 */
export function memoryPath(cwd, fileName) {
  const safeName = path.basename(String(fileName || 'MEMORY.md'))
  return path.join(cwd, safeName)
}

/**
 * @param {string} cwd
 * @param {string} fileName
 */
export async function ensureMemoryFile(cwd, fileName) {
  const file = memoryPath(cwd, fileName)
  await fs.mkdir(cwd, { recursive: true })
  try {
    await fs.access(file)
  } catch {
    await fs.writeFile(file, TEMPLATE, 'utf8')
  }
  return file
}

/**
 * @param {string} cwd
 * @param {string} fileName
 */
export async function readMemory(cwd, fileName) {
  const file = memoryPath(cwd, fileName)
  try {
    return await fs.readFile(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return ''
    throw error
  }
}

/**
 * @param {string} cwd
 * @param {string} fileName
 * @param {string} content
 */
async function writeAtomic(cwd, fileName, content) {
  const file = memoryPath(cwd, fileName)
  await fs.mkdir(cwd, { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  await fs.writeFile(tmp, content, 'utf8')
  await fs.rename(tmp, file)
}

/**
 * @param {string} cwd
 * @param {string} fileName
 * @param {string} text
 * @param {number} maxBytes
 */
export async function appendMemory(cwd, fileName, text, maxBytes) {
  const before = await readMemory(cwd, fileName)
  const separator = before.length === 0 || before.endsWith('\n') ? '' : '\n'
  const after = `${before}${separator}${text.endsWith('\n') ? text : `${text}\n`}`
  const bytes = Buffer.byteLength(after, 'utf8')
  if (bytes > maxBytes) {
    throw new Error(`memory would be ${bytes} bytes, over the ${maxBytes}-byte limit; use a file editor to shorten it first`)
  }
  await writeAtomic(cwd, fileName, after)
  return { bytes, added: Buffer.byteLength(after, 'utf8') - Buffer.byteLength(before, 'utf8') }
}

/**
 * @param {string} cwd
 * @param {string} fileName
 * @param {string} text
 * @param {number} maxBytes
 */
export async function replaceMemory(cwd, fileName, text, maxBytes) {
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > maxBytes) throw new Error(`memory would be ${bytes} bytes, over the ${maxBytes}-byte limit`)
  await writeAtomic(cwd, fileName, text)
  return { bytes }
}

/**
 * Append one text block to an existing absolute Markdown file. Used for the
 * separate group-slang table, whose configured path is not necessarily a
 * basename in the workspace root. The file must already exist.
 *
 * @param {string} filePath
 * @param {string} text
 * @param {number} maxBytes
 */
export async function appendMarkdownFile(filePath, text, maxBytes) {
  const before = await fs.readFile(filePath, 'utf8')
  const separator = before.length === 0 || before.endsWith('\n') ? '' : '\n'
  const after = `${before}${separator}${text.endsWith('\n') ? text : `${text}\n`}`
  const bytes = Buffer.byteLength(after, 'utf8')
  if (bytes > maxBytes) {
    throw new Error(`file would be ${bytes} bytes, over the ${maxBytes}-byte limit; append a shorter row or use a file editor`)
  }
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  const temporary = `${filePath}.${process.pid}.${Date.now()}.tmp`
  try {
    await fs.writeFile(temporary, after, 'utf8')
    await fs.rename(temporary, filePath)
  } catch (error) {
    try { await fs.unlink(temporary) } catch { /* ignore cleanup failure */ }
    throw error
  }
  return { bytes, added: bytes - Buffer.byteLength(before, 'utf8') }
}

/**
 * @param {string} content
 * @param {number} maxBytes
 */
export function memoryForPrompt(content, maxBytes) {
  const suffix = '\n…（记忆较长，已截断；用 qq_memory read 读取完整内容）'
  return clipUtf8(content.trim(), maxBytes, suffix)
}
