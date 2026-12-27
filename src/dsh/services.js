/**
 * DSH host service lookups (adapter layer).
 *
 * All optional-service probing goes through this module so a future DSH
 * upgrade only needs to change src/dsh/. The two lookup semantics below are
 * deliberately distinct and must stay behavior-identical to the original
 * inline expressions they replace.
 */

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

/**
 * Resolve a service via ctx.get with a direct-property fallback, matching the
 * original `ctx.get?.('NAME') ?? ctx.NAME` expressions: no try/catch, so a
 * throwing getter still propagates exactly as before.
 * @param {any} ctx
 * @param {string} name
 */
export function lookupService(ctx, name) {
  return (typeof ctx.get === 'function' ? ctx.get(name) : undefined) ?? ctx[name]
}
