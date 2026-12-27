/**
 * The QQ account that owns the supervisor workspace and its administrative
 * tools. Never hard-code a deployer's QQ in the package: it is deployment
 * configuration.
 *
 * Resolution order (read once when the plugin module is loaded):
 *   1. QQ_SUPERVISOR_OWNER_QQ environment variable
 *   2. owner-qq.txt in the package root (one numeric QQ, optional whitespace)
 *
 * Restart DSH after changing either source. The file is deliberately excluded
 * from the shareable zip; owner-qq.example.txt shows the expected shape.
 */

import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

export const OWNER_ENV = 'QQ_SUPERVISOR_OWNER_QQ'
export const OWNER_QQ_FILE = fileURLToPath(new URL('../owner-qq.txt', import.meta.url))

/** @param {unknown} value @param {string} source */
export function normalizeOwnerQq(value, source = 'owner QQ') {
  const text = String(value ?? '').trim()
  if (!/^[1-9]\d{4,14}$/.test(text)) {
    throw new Error(`invalid owner QQ in ${source}: expected 5–15 digits without a leading zero`)
  }
  return text
}

/**
 * @param {{ env?: Record<string, string | undefined>, file?: string }} [options]
 */
export function resolveOwnerQq(options = {}) {
  const env = options.env ?? process.env
  const file = options.file ?? OWNER_QQ_FILE
  const fromEnv = typeof env[OWNER_ENV] === 'string' ? env[OWNER_ENV].trim() : ''
  if (fromEnv.length > 0) return normalizeOwnerQq(fromEnv, `environment variable ${OWNER_ENV}`)
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error(
        `QQ owner is not configured: set ${OWNER_ENV}, or create owner-qq.txt in the package root `
        + 'containing only the owner numeric QQ (see owner-qq.example.txt), then restart DSH',
      )
    }
    throw new Error(`could not read owner QQ file ${file}: ${String(error?.message ?? error)}`)
  }
  return normalizeOwnerQq(raw, file)
}

export const OWNER_QQ = resolveOwnerQq()
