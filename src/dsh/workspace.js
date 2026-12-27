/**
 * Workspace registry helpers.
 *
 * DSH's sidebar lists sessions through Workspace accounting: a session created
 * with `sessionController.create({ cwd })` exists in the session store but is
 * not listed until its Workspace attaches it. These helpers are deliberately
 * registry-shape tolerant so the plugin still runs when no Workspace registry
 * is mounted.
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
 * The DSH `attachSession` method validates that the stored session cwd equals
 * the Workspace path and is idempotent, so calling this on every start also
 * repairs sessions created before this plugin learned to attach them.
 *
 * @param {any} registry the DSH workspace registry, when available
 * @param {{ cwd: string, title?: string, sessionId: string, log?: (message: string) => void }} options
 * @returns {Promise<boolean>} whether the session is now accounted
 */
export async function attachSessionToWorkspace(registry, options) {
  const { cwd, title, sessionId, log } = options ?? {}
  if (!registry || typeof sessionId !== 'string' || sessionId.length === 0) return false
  try {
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
 * Read a workspace's main directory. On DSH 0.3 this is `workspace.path`;
 * this helper is the single read point reserved for the 0.4 removal of
 * Workspace.path (registry environments lookup), with `fallback` preserving
 * the original `workspace.path ?? fallback` behavior today.
 * @param {any} registry the DSH workspace registry, when available
 * @param {any} workspace
 * @param {string} fallback
 */
export function workspaceMainDirectory(registry, workspace, fallback) {
  if (typeof workspace?.path === 'string' && workspace.path.length > 0) return workspace.path
  const main = registry?.environments?.mainDirectory?.(workspace?.defaultEnvironmentId)
  return typeof main === 'string' && main.length > 0 ? main : fallback
}
