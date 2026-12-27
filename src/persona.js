/**
 * Persona helpers. The live persona lives in the plugin settings' volatile
 * Config fields; PERSONA.md is only a mirror written by the runtime for
 * people to preview. These helpers keep the default preset text and the
 * mirror-file I/O in one place.
 */

import { readFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { clipUtf8 } from './lib/text.js'
import { presetTextById } from './personas.js'

/** Built-in neutral supervisor persona; also the initial PERSONA.md content. */
export const DEFAULT_PERSONA = presetTextById('default')

/**
 * @param {string} cwd
 * @param {string} fileName
 */
export function personaPath(cwd, fileName) {
  const safeName = path.basename(String(fileName || 'PERSONA.md'))
  return path.join(cwd, safeName)
}

/**
 * Create PERSONA.md with the default persona when it does not exist yet.
 * An existing file (including an intentionally empty one) is left untouched.
 * @param {string} cwd
 * @param {string} fileName
 */
export async function ensurePersonaFile(cwd, fileName) {
  const file = personaPath(cwd, fileName)
  await fs.mkdir(cwd, { recursive: true })
  try {
    await fs.access(file)
  } catch {
    await fs.writeFile(file, DEFAULT_PERSONA, 'utf8')
  }
  return file
}

/**
 * @param {string} cwd
 * @param {string} fileName
 * @returns {Promise<string>} empty string when the file is missing
 */
export async function readPersona(cwd, fileName) {
  const file = personaPath(cwd, fileName)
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
 * @returns {string | undefined} undefined when the file is missing
 */
export function readPersonaSync(cwd, fileName) {
  try {
    return readFileSync(personaPath(cwd, fileName), 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return undefined
    throw error
  }
}

/**
 * @param {string} cwd
 * @param {string} fileName
 * @param {string} content
 */
async function writeAtomic(cwd, fileName, content) {
  const file = personaPath(cwd, fileName)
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
export async function replacePersona(cwd, fileName, text, maxBytes) {
  if (typeof text !== 'string') throw new Error('persona text must be a string')
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > maxBytes) throw new Error(`persona would be ${bytes} bytes, over the ${maxBytes}-byte limit; shorten it or use qq_persona reset`)
  await writeAtomic(cwd, fileName, text)
  return { bytes }
}

/**
 * @param {string} cwd
 * @param {string} fileName
 * @param {string} text
 * @param {number} maxBytes
 */
export async function appendPersona(cwd, fileName, text, maxBytes) {
  const before = await readPersona(cwd, fileName)
  const separator = before.length === 0 || before.endsWith('\n') ? '' : '\n'
  const after = `${before}${separator}${text.endsWith('\n') ? text : `${text}\n`}`
  const bytes = Buffer.byteLength(after, 'utf8')
  if (bytes > maxBytes) {
    throw new Error(`persona would be ${bytes} bytes, over the ${maxBytes}-byte limit; shorten it or use qq_persona replace`)
  }
  await writeAtomic(cwd, fileName, after)
  return { bytes, added: bytes - Buffer.byteLength(before, 'utf8') }
}

/**
 * Restore the built-in default persona.
 * @param {string} cwd
 * @param {string} fileName
 * @param {number} maxBytes
 */
export async function resetPersona(cwd, fileName, maxBytes) {
  return replacePersona(cwd, fileName, DEFAULT_PERSONA, maxBytes)
}

/**
 * Bound the persona section injected into the system prompt. The full file
 * stays on disk and can be read with qq_persona read.
 * @param {string} content
 * @param {number} maxBytes
 */
export function personaForPrompt(content, maxBytes) {
  const suffix = '\n…（人格提示词较长，已截断；用 qq_persona read 读取完整内容）'
  return clipUtf8(content.trim(), maxBytes, suffix)
}
