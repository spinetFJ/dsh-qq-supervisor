/** Small helpers shared by the supervisor's tool definitions. */

export const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {},
  additionalProperties: true,
}

/**
 * Build one plain-object ToolDefinition (the same raw shape installed
 * third-party plugins register with ctx.tools.register).
 *
 * @param {{
 *   name: string,
 *   description: string,
 *   parameters: Record<string, unknown>,
 *   handler: (args: Record<string, any>, exec: any) => Promise<Record<string, unknown>>,
 *   runtime: any,
 * }} options
 */
export function defineRuntimeTool({ name, description, parameters, handler, runtime }) {
  return {
    name,
    host: 'independent',
    description,
    parameters,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      if (!exec?.agent || runtime.sessionId === undefined || String(exec.agent.id) !== String(runtime.sessionId)) {
        throw new Error(`${name} is available only to the QQ supervisor session`)
      }
      const input = args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {}
      const value = await handler(input, exec)
      // DSH validates successful tool results as lossless JSON. Optional
      // `undefined` properties (common in service snapshots) are not JSON;
      // one canonical round-trip removes them and rejects anything stranger
      // before the result reaches the model.
      try {
        if (value === undefined) throw new Error('no value')
        const text = JSON.stringify(value)
        if (text === undefined) throw new Error('no JSON value')
        return JSON.parse(text)
      } catch (error) {
        throw new Error(`${name} produced non-JSON output: ${String(error?.message ?? error)}`)
      }
    },
  }
}

export function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {unknown} value
 * @param {string} label
 * @param {{ optional?: boolean, nonEmpty?: boolean }} [options]
 */
export function stringArg(value, label, options = {}) {
  if (value === undefined || value === null) {
    if (options.optional === true) return undefined
    throw new Error(`${label} must be a string`)
  }
  if (typeof value !== 'string') throw new Error(`${label} must be a string`)
  if (options.nonEmpty !== false && value.trim().length === 0) throw new Error(`${label} must not be empty`)
  return value
}

/**
 * @param {unknown} value
 * @param {string} label
 * @param {{ min?: number, max?: number, default?: number, optional?: boolean }} [options]
 */
export function intArg(value, label, options = {}) {
  if (value === undefined || value === null) {
    if (options.default !== undefined) return options.default
    if (options.optional === true) return undefined
    throw new Error(`${label} must be an integer`)
  }
  const numeric = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
  if (!Number.isSafeInteger(numeric)) throw new Error(`${label} must be an integer`)
  const min = options.min ?? Number.MIN_SAFE_INTEGER
  const max = options.max ?? Number.MAX_SAFE_INTEGER
  if (numeric < min || numeric > max) throw new Error(`${label} must be between ${min} and ${max}`)
  return numeric
}

export function throwIfAborted(signal) {
  if (signal?.aborted) {
    const error = new Error('operation aborted')
    error.name = 'AbortError'
    throw error
  }
}

/**
 * Render plain text from DSH message content blocks without importing DSH
 * runtime packages.
 * @param {unknown} content
 */
export function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const pieces = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') pieces.push(block.text)
  }
  return pieces.join('\n')
}

/**
 * @param {unknown} error
 */
export function errorText(error) {
  if (error === null || error === undefined) return 'unknown error'
  const code = typeof error.code === 'string' && error.code.length > 0 ? `[${error.code}] ` : ''
  return `${code}${String(error.message ?? error)}`
}

/**
 * Extract the most likely title from a SessionSummary's projection hints.
 * @param {any} row
 */
export function sessionTitle(row) {
  const value = row?.projections?.values?.title
  if (typeof value === 'string') return value
  if (value !== null && typeof value === 'object' && typeof value.title === 'string') return value.title
  return ''
}

/**
 * Get a configurable service without making it a hard injection.
 * @param {any} ctx
 * @param {string} name
 */
export function optionalService(ctx, name) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(name) : ctx[name]
  } catch {
    return undefined
  }
}
