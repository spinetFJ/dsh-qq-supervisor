/**
 * QQ-supervisor-specific guard for DSH's native Computer Use tools.
 *
 * Computer Use is disabled for the supervisor by owner decision (2026-12-27).
 * The supervisor-only registry overlay hides `cua_run_code` (and the raw
 * `cua` tool) from its tool declarations and root lookups. This guard is the
 * last line of defence for a call that still reaches the execution pipeline,
 * for example a ToolStep captured before the overlay was attached. It returns
 * a ToolGuard result (undefined means "not my concern, allow") and only
 * applies to the QQ supervisor session; every other agent keeps its normal
 * Computer Use capability.
 */

export const CUA_RUN_TOOL = 'cua_run_code'
export const CUA_RAW_TOOL = 'cua'

export const CUA_DISABLED_REASON = 'Computer Use is disabled for the QQ supervisor by owner decision (2026-12-27). cua_run_code is not available in this session; use the other supervisor tools instead. Other DSH sessions keep their own Computer Use tools.'

/**
 * Return a denial only for a CUA call made by the QQ supervisor agent. Other
 * agents (including the Web GUI coding session), other tools, and calls with
 * no supervisor identity are untouched.
 *
 * @param {{ name?: string, agent?: { id?: string | number } }} execution
 * @param {{ sessionId?: string }} context
 * @returns {{ reason: string, info: { name: string, code: string } } | undefined}
 */
export function cuaDisabledDenial(execution, context) {
  if (execution?.name !== CUA_RUN_TOOL && execution?.name !== CUA_RAW_TOOL) return undefined
  if (context?.sessionId === undefined || String(execution?.agent?.id ?? '') !== String(context.sessionId)) {
    return undefined
  }
  return {
    reason: CUA_DISABLED_REASON,
    info: { name: 'CuaDisabledError', code: 'CUA_DISABLED' },
  }
}
