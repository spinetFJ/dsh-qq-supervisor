/**
 * Workspace registry helpers.
 *
 * DSH 0.4 workspace model: a Workspace record has no `path`/`status()`; its
 * main directory comes from `registry.environments.mainDirectory(record.
 * defaultEnvironmentId)` (synchronous, resources[0].path). Session ownership
 * is account-based, not cwd-based: `attachSession` no longer validates cwd,
 * attaching a session owned by another workspace throws
 * WORKSPACE_SESSION_OWNED, and re-attaching an already-owned session of this
 * workspace is idempotent. Multiple workspaces may share one main directory;
 * `resolveByPath` only matches the default environment's main directory and
 * returns the first match in registration order. Q-dsh keeps its own
 * one-workspace-per-main-directory product semantics on top of that.
 * These helpers stay registry-shape tolerant so the plugin still runs when
 * no Workspace registry is mounted.
 */

import path from 'node:path'

/**
 * Default display title for a workspace created at `cwd`. DSH shows workspace
 * titles in the sidebar, so use the folder's own name instead of a generic
 * plugin label; fall back only for roots without a basename (e.g. C:\).
 * @param {string} cwd
 */
export function workspaceTitleForPath(cwd) {
  const base = path.basename(path.resolve(cwd))
  return base.length > 0 ? base : 'QQ 总控'
}

/**
 * Resolve the Workspace owning `cwd`, creating it with `title` when absent.
 * On 0.4 `create` keeps the same signature and reuses the first workspace
 * registered for the same main directory.
 * @param {any} registry the DSH workspace registry, when available
 * @param {string} cwd fully qualified directory path
 * @param {string | undefined} title display title used only when creating; defaults to the directory name
 * @returns {Promise<any | undefined>}
 */
export async function ensureWorkspace(registry, cwd, title) {
  if (!registry || typeof registry.resolveByPath !== 'function' || typeof registry.create !== 'function') return undefined
  const existing = await registry.resolveByPath(cwd)
  if (existing !== undefined) return existing
  const displayTitle = typeof title === 'string' && title.trim().length > 0 ? title.trim() : workspaceTitleForPath(cwd)
  return await registry.create(cwd, displayTitle)
}

/**
 * Account `sessionId` in the Workspace that owns `cwd`.
 *
 * On 0.4 ownership is account-based: a session already resolved by
 * `registry.resolveBySession` belongs to some workspace and counts as
 * attached (calling attachSession again could throw WORKSPACE_SESSION_OWNED
 * when another workspace owns it). Otherwise ensure the workspace for `cwd`
 * and attach; `attachSession` is idempotent for this workspace's own members
 * and no longer validates the stored cwd.
 *
 * @param {any} registry the DSH workspace registry, when available
 * @param {{ cwd: string, title?: string, sessionId: string, log?: (message: string) => void }} options
 * @returns {Promise<boolean>} whether the session is now accounted
 */
export async function attachSessionToWorkspace(registry, options) {
  const { cwd, title, sessionId, log } = options ?? {}
  if (!registry || typeof sessionId !== 'string' || sessionId.length === 0) return false
  try {
    if (typeof registry.resolveBySession === 'function' && registry.resolveBySession(sessionId) !== undefined) return true
    const workspace = await ensureWorkspace(registry, cwd, title)
    if (!workspace || typeof workspace.attachSession !== 'function') return false
    await workspace.attachSession(sessionId)
    return true
  } catch (error) {
    log?.(`could not attach supervisor session ${sessionId} to its workspace: ${String(error?.message ?? error)}`)
    return false
  }
}

/**
 * Read a workspace's main directory. On DSH 0.4 the record carries
 * `defaultEnvironmentId` and the registry's environments service resolves it
 * synchronously to resources[0].path; `Workspace.path` no longer exists.
 * This helper is the single read point for that lookup, with `fallback`
 * preserving the caller's directory when the registry cannot answer.
 * @param {any} registry the DSH workspace registry, when available
 * @param {any} workspace
 * @param {string} fallback
 */
export function workspaceMainDirectory(registry, workspace, fallback) {
  try {
    const main = registry?.environments?.mainDirectory?.(workspace?.defaultEnvironmentId)
    if (typeof main === 'string' && main.length > 0) return main
  } catch { /* fall through to the caller's directory */ }
  return fallback
}
