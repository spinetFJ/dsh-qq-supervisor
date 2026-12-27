/**
 * DSH session-controller operations (adapter layer).
 *
 * forkSession is the single call site for session forking. DSH 0.4 removed
 * `origin` from SessionForkRequest (passing it is silently ignored, which
 * would turn a side fork into an ordinary one), so the side semantics now go
 * through the Host-only `controller.forkSession(sessionId, plan)` path: the
 * plan receives the stored source and returns `{ cut, meta }`, where cut is
 * `{ kind: 'exact', seq }` or `{ kind: 'latest-completed-turn' }` and meta
 * carries `origin: 'side'` plus `parentSession`. forkSession automatically
 * attaches the child to the source session's workspace. Ordinary forks keep
 * using `controller.fork(request)` unchanged.
 */

/**
 * @param {any} controller DSH sessionController
 * @param {any} request fork request, assembled by the caller
 */
export async function forkSession(controller, request) {
  const origin = request?.origin
  if (origin === undefined) return await controller.fork(request)
  if (origin !== 'side') throw new Error('origin must be "side" when provided')
  const { sessionId, atSeq } = request
  const cut = atSeq === undefined ? { kind: 'latest-completed-turn' } : { kind: 'exact', seq: atSeq }
  return await controller.forkSession(sessionId, source => {
    if (source.header.origin === 'subagent' || source.header.origin === 'side') {
      throw new Error('a subagent or side conversation cannot be the source of a side conversation')
    }
    return { cut, meta: { origin: 'side', parentSession: sessionId } }
  })
}
