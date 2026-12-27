/**
 * DSH session-controller operations (adapter layer).
 *
 * forkSession is the single call site for sessionController.fork; when DSH
 * 0.4 removes the `origin` request field, only this module changes. Today the
 * request is passed through unchanged.
 */

/**
 * @param {any} controller DSH sessionController
 * @param {any} request fork request, assembled by the caller
 */
export async function forkSession(controller, request) {
  return await controller.fork(request)
}
