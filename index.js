/**
 * @local/dsh-qq-supervisor — Host entry.
 *
 * One persistent DSH "QQ supervisor" session is fed by an OneBot 11 link
 * (NapCat and compatible implementations). The session gets a lean set of
 * management tools; it delegates hands-on work to other DSH sessions.
 */

import fs from 'node:fs'
import { QQSupervisorRuntime } from './src/runtime.js'
import { Config } from './src/config.js'

export const name = 'qq-supervisor'
export { Config }
export const inject = ['storageDomain', 'sessionController', 'agents', 'tools', 'systemPrompt']

// Optional local startup diagnostics. Set QQ_SUPERVISOR_DEBUG_FILE to a path
// to append a few lines about apply/start/cleanup; unset means no file I/O.
function debug(...args) {
  const file = process.env.QQ_SUPERVISOR_DEBUG_FILE
  if (typeof file !== 'string' || file.length === 0) return
  try {
    fs.appendFileSync(file, `${new Date().toISOString()} ${args.map(String).join(' ')}\n`)
  } catch { /* ignore */ }
}

debug('module loaded')

/**
 * @param {any} ctx
 * @param {Record<string, any>} config
 */
export function apply(ctx, config) {
  debug('apply called')
  let runtime
  ctx.effect(async () => {
    debug('effect start')
    try {
      runtime = new QQSupervisorRuntime(ctx, config)
      await runtime.start()
      debug('runtime started')
    } catch (error) {
      debug('start failed', error?.stack ?? String(error))
      throw error
    }
    return () => {
      debug('cleanup')
      return runtime.stop()
    }
  }, 'qq-supervisor')
}
