/**
 * Workspace service: the supervisor workspace subsystem (settings-panel file
 * editor, owner-only HTTP route install, root restore/prepare/apply, DSH
 * workspace membership/create/status, qq_cd migration and settings relocation),
 * extracted verbatim from QQSupervisorRuntime. All shared state stays on the
 * runtime and is read dynamically through this.rt (workspaceRoot/memoryPath/
 * personaPath/mediaRoot/lastStickerRoot/workspaceSwitch/offWorkspaceRoute/
 * sessionId/config/ctx/domain/stickerMigration/stopping are replaced during the
 * lifecycle; never snapshot them). Cross-subsystem calls go through public
 * runtime methods only (stickerRoot, syncPersonaMirror, refreshMemory,
 * effectivePersona, updatePluginConfig, schedulePump, forkSupervisorSession,
 * createSupervisorSession, detachAgent, archiveSupersededSupervisorSessions);
 * within this group the service calls its own methods.
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { resolveMediaRoot } from '../media.js'
import { moveDirectoryContents, moveFileSafely } from '../fs-migrate.js'
import { ensureMemoryFile, replaceMemory, memoryPath } from '../memory.js'
import { personaPath } from '../persona.js'
import { PERSONA_PROMPT_FIELDS } from '../personas.js'
import { META_KEY } from '../state.js'
import {
  WORKSPACE_EDIT_MAX_BYTES,
  assertWorkspaceRevision,
  listWorkspaceFiles,
  normalizeWorkspaceRelativePath,
  readWorkspaceFile,
  workspaceEditError,
  writeWorkspaceFile,
} from '../workspace-editor.js'
import { WORKSPACE_ROUTE_PREFIX, createWorkspaceHandler } from '../workspace-route.js'
import { attachSessionToWorkspace, ensureWorkspace, workspaceMainDirectory, workspaceTitleForPath } from '../dsh/workspace.js'
import { lookupService } from '../dsh/services.js'

function compact(value) {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined))
}

export class WorkspaceService {
  /** @param {any} runtime */
  constructor(runtime) {
    this.rt = runtime
  }

  // -------------------------------------------------------------------------
  // Root lifecycle (start()/subscription bridges)
  // -------------------------------------------------------------------------

  /** Expose the workspace panel's owner-only API on the Web GUI's HTTP carrier. */
  installWorkspaceRoute() {
    const web = lookupService(this.rt.ctx, 'webServer')
    if (web === undefined || typeof web.register !== 'function') return
    try {
      const dispose = web.register({
        kind: 'prefix',
        path: WORKSPACE_ROUTE_PREFIX,
        auth: 'required',
        handler: createWorkspaceHandler(this.rt),
      })
      this.rt.offWorkspaceRoute = typeof dispose === 'function' ? dispose : undefined
    } catch (error) {
      this.rt.log('warn', `could not register the workspace settings route: ${String(error?.message ?? error)}`)
    }
  }

  /** Apply a new plugin workspace root without moving any files. */
  applyWorkspaceRoot(root) {
    this.rt.workspaceRoot = root
    this.rt.memoryPath = memoryPath(root, this.rt.config.memoryFile)
    this.rt.personaPath = personaPath(root, this.rt.config.personaFile)
    this.rt.mediaRoot = resolveMediaRoot(root, this.rt.config.mediaDir)
    this.rt.lastStickerRoot = this.rt.stickerRoot()
  }

  /**
   * A qq_cd migration persists the new root in meta. Use it on the next start
   * only while the configured cwd has not changed since the migration.
   */
  async restoreWorkspaceRoot(meta) {
    if (typeof meta?.workspaceCwd !== 'string' || meta.workspaceCwd.length === 0) return
    if (meta.workspaceConfigCwd !== this.rt.config.cwd) return
    if (meta.workspaceCwd === this.rt.workspaceRoot) return
    try {
      const info = await fs.stat(meta.workspaceCwd)
      if (!info.isDirectory()) return
    } catch (error) {
      this.rt.log('warn', `saved supervisor workspace ${meta.workspaceCwd} is unavailable; using configured cwd: ${String(error?.message ?? error)}`)
      return
    }
    this.applyWorkspaceRoot(meta.workspaceCwd)
  }

  async prepareWorkspace() {
    try {
      await fs.mkdir(this.rt.workspaceRoot, { recursive: true })
    } catch (error) {
      this.rt.log('error', `cannot create supervisor workspace ${this.rt.workspaceRoot}: ${String(error?.message ?? error)}`)
      throw error
    }
    try {
      await fs.mkdir(this.rt.mediaRoot, { recursive: true })
    } catch (error) {
      this.rt.log('warn', `cannot create media directory ${this.rt.mediaRoot}: ${String(error?.message ?? error)}`)
    }
    try {
      await fs.mkdir(this.rt.stickerRoot(), { recursive: true })
    } catch (error) {
      this.rt.log('warn', `cannot create sticker directory ${this.rt.stickerRoot()}: ${String(error?.message ?? error)}`)
    }
    await ensureMemoryFile(this.rt.workspaceRoot, this.rt.config.memoryFile)
    await this.rt.syncPersonaMirror(true)
    await this.rt.refreshMemory()
    try {
      await ensureWorkspace(lookupService(this.rt.ctx, 'workspaceRegistry'), this.rt.workspaceRoot)
    } catch (error) {
      this.rt.log('warn', `workspace registration skipped: ${String(error?.message ?? error)}`)
    }
  }

  /**
   * Account the supervisor session in its Workspace so the DSH sidebar lists
   * it. sessionController.create({ cwd }) does not attach a session by itself;
   * only a create({ workspaceId }) request or an explicit attachSession does.
   * On 0.4 ownership is account-based (resolveBySession), attachSession no
   * longer validates cwd, and re-attaching this workspace's own member is
   * idempotent.
   */
  async ensureWorkspaceMembership(sessionId) {
    return await attachSessionToWorkspace(lookupService(this.rt.ctx, 'workspaceRegistry'), {
      cwd: this.rt.workspaceRoot,
      sessionId,
      log: message => this.rt.log('warn', message),
    })
  }

  /** Current working directory of the calling supervisor session. */
  currentDirectory(agent) {
    const service = lookupService(this.rt.ctx, 'workingDirectory') ?? (agent?.ctx ? lookupService(agent.ctx, 'workingDirectory') : undefined)
    try {
      if (service !== undefined && typeof service.get === 'function' && agent?.session !== undefined) {
        const cwd = service.get(agent.session)
        if (typeof cwd === 'string' && cwd.length > 0) return cwd
      }
    } catch { /* fall through to the plugin workspace */ }
    return this.rt.workspaceRoot
  }

  // -------------------------------------------------------------------------
  // Editable workspace (settings page + owner-only HTTP route)
  // -------------------------------------------------------------------------

  /** @param {string} normalized */
  #workspaceFileKind(normalized) {
    if (normalized === this.rt.config.memoryFile) return 'memory'
    if (normalized === this.rt.config.personaFile) return 'persona'
    return 'file'
  }

  /**
   * Contents of the settings-page workspace panel: the current root, the
   * special file names and a bounded recursive text-file listing.
   */
  async workspaceState() {
    const listing = await listWorkspaceFiles(this.rt.workspaceRoot, {
      maxFiles: 1000,
      maxEditableBytes: WORKSPACE_EDIT_MAX_BYTES,
    })
    const priority = new Map([[this.rt.config.memoryFile, 0], [this.rt.config.personaFile, 1]])
    const files = listing.files.slice().sort((left, right) =>
      (priority.get(left.path) ?? 2) - (priority.get(right.path) ?? 2)
      || left.path.localeCompare(right.path))
    return {
      root: this.rt.workspaceRoot,
      memoryFile: this.rt.config.memoryFile,
      personaFile: this.rt.config.personaFile,
      mediaDir: this.rt.mediaRoot,
      stickerDir: this.rt.stickerRoot(),
      maxEditBytes: WORKSPACE_EDIT_MAX_BYTES,
      files,
      truncated: listing.truncated,
    }
  }

  /** @param {unknown} relativePath */
  async workspaceReadFile(relativePath) {
    const normalized = normalizeWorkspaceRelativePath(relativePath)
    const kind = this.#workspaceFileKind(normalized)
    const file = await readWorkspaceFile(this.rt.workspaceRoot, normalized)
    return {
      ...file,
      kind,
      maxBytes: kind === 'memory'
        ? this.rt.config.memoryMaxBytes
        : kind === 'persona' ? this.rt.config.personaMaxBytes : WORKSPACE_EDIT_MAX_BYTES,
    }
  }

  /**
   * Save one text file from the workspace panel. Ordinary files are written
   * directly; the live memory file immediately refreshes the prompt cache; the
   * persona mirror writes its text back to the active persona slot and stays a
   * mirror. All three paths use the same revision check.
   *
   * @param {{ path?: unknown, content?: unknown, expectedRevision?: unknown }} input
   */
  async workspaceWriteFile(input = {}) {
    const normalized = normalizeWorkspaceRelativePath(input.path)
    if (typeof input.content !== 'string') {
      throw workspaceEditError('WORKSPACE_INVALID_CONTENT', 'file content must be a string')
    }
    const content = input.content
    const expectedRevision = typeof input.expectedRevision === 'string' && input.expectedRevision.length > 0
      ? input.expectedRevision
      : null
    const kind = this.#workspaceFileKind(normalized)
    const bytes = Buffer.byteLength(content, 'utf8')

    if (kind === 'memory') {
      if (bytes > this.rt.config.memoryMaxBytes) {
        throw workspaceEditError('WORKSPACE_FILE_TOO_LARGE', `memory would be ${bytes} bytes, over the ${this.rt.config.memoryMaxBytes}-byte limit`)
      }
      await assertWorkspaceRevision(this.rt.workspaceRoot, normalized, expectedRevision)
      await replaceMemory(this.rt.workspaceRoot, this.rt.config.memoryFile, content, this.rt.config.memoryMaxBytes)
      await this.rt.refreshMemory()
      const file = await readWorkspaceFile(this.rt.workspaceRoot, normalized)
      return { ...file, kind, refreshed: true, maxBytes: this.rt.config.memoryMaxBytes }
    }

    if (kind === 'persona') {
      if (content.trim().length === 0) {
        throw workspaceEditError('WORKSPACE_INVALID_CONTENT', 'the persona text cannot be empty')
      }
      if (bytes > this.rt.config.personaMaxBytes) {
        throw workspaceEditError('WORKSPACE_FILE_TOO_LARGE', `persona would be ${bytes} bytes, over the ${this.rt.config.personaMaxBytes}-byte limit`)
      }
      await assertWorkspaceRevision(this.rt.workspaceRoot, normalized, expectedRevision)
      const active = this.rt.effectivePersona()
      const value = content.replace(/\r\n/g, '\n').trimEnd()
      if (Buffer.byteLength(value, 'utf8') > this.rt.config.personaMaxBytes) {
        throw workspaceEditError('WORKSPACE_FILE_TOO_LARGE', `persona would exceed the ${this.rt.config.personaMaxBytes}-byte limit`)
      }
      const field = active.id === 'custom' ? 'personaPrompt' : PERSONA_PROMPT_FIELDS[active.id]
      await this.rt.updatePluginConfig({ [field]: value })
      await this.rt.syncPersonaMirror(true)
      const file = await readWorkspaceFile(this.rt.workspaceRoot, normalized)
      return {
        ...file,
        kind,
        applied: true,
        preset: this.rt.effectivePersona().id,
        maxBytes: this.rt.config.personaMaxBytes,
      }
    }

    const file = await writeWorkspaceFile(this.rt.workspaceRoot, normalized, content, expectedRevision, {
      maxBytes: WORKSPACE_EDIT_MAX_BYTES,
    })
    return { ...file, kind }
  }

  /** Whether the active supervisor session is actually accounted by a DSH
   * workspace whose main directory is the current root. On 0.4 ownership is
   * resolved per session (resolveBySession), because several workspaces may
   * share one main directory and resolveByPath(root).sessionIds would miss
   * members of the other registrations. Without a registry the immutable
   * session header cwd remains the fallback. */
  async #sessionBelongsToWorkspace() {
    const sessionId = this.rt.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) return false
    const registry = lookupService(this.rt.ctx, 'workspaceRegistry')
    // 0.4: when the registry can answer per-session ownership, that answer is
    // authoritative — no account means no membership (a same-directory repair
    // must rebind). The header cwd fallback only applies without a registry.
    if (registry !== undefined && typeof registry.resolveBySession === 'function') {
      try {
        const owner = registry.resolveBySession(sessionId)
        if (owner === undefined) return false
        const main = registry.environments?.mainDirectory?.(owner.defaultEnvironmentId)
        if (typeof main !== 'string' || main.length === 0) return false
        return (await fs.realpath(main)) === (await fs.realpath(this.rt.workspaceRoot))
      } catch { /* fall through to the immutable session header */ }
    }
    const headerCwd = lookupService(this.rt.ctx, 'agents')?.get?.(sessionId)?.session?.header?.cwd
    if (typeof headerCwd !== 'string') return false
    try {
      return (await fs.realpath(headerCwd)) === (await fs.realpath(this.rt.workspaceRoot))
    } catch {
      return path.resolve(headerCwd) === path.resolve(this.rt.workspaceRoot)
    }
  }

  /**
   * Resolve a workspace directory. The agent tool can create a missing
   * directory (including parents); the settings panel keeps its existing
   * existing-directory-only contract. A leading "~" expands to the user's
   * home directory so the agent does not need a separate shell call for it.
   * @param {unknown} target
   * @param {{ create?: boolean }} [options]
   */
  async #resolveWorkspaceDirectory(target, options = {}) {
    const raw = typeof target === 'string' ? target.trim() : ''
    if (raw.length === 0) {
      throw workspaceEditError('WORKSPACE_INVALID_PATH', 'workspace directory must be a non-empty path')
    }
    if (raw.includes('\0')) {
      throw workspaceEditError('WORKSPACE_INVALID_PATH', 'workspace directory must not contain a NUL byte')
    }
    const expanded = raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')
      ? path.join(os.homedir(), raw.slice(2))
      : raw
    const absolute = path.isAbsolute(expanded) ? expanded : path.resolve(this.rt.workspaceRoot, expanded)
    let info
    let created = false
    try {
      info = await fs.stat(absolute)
    } catch (error) {
      if (error?.code === 'ENOTDIR') {
        throw workspaceEditError('WORKSPACE_DIRECTORY_NOT_FOUND', `workspace path is not a directory: ${absolute}`)
      }
      if (error?.code !== 'ENOENT') throw error
      if (options.create !== true) {
        throw workspaceEditError('WORKSPACE_DIRECTORY_NOT_FOUND', `workspace directory does not exist: ${absolute}`)
      }
      try {
        await fs.mkdir(absolute, { recursive: true })
        created = true
        info = await fs.stat(absolute)
      } catch (mkdirError) {
        throw workspaceEditError(
          'WORKSPACE_CREATE_FAILED',
          `cannot create workspace directory ${absolute}: ${String(mkdirError?.message ?? mkdirError)}`,
          { cause: mkdirError },
        )
      }
    }
    if (!info.isDirectory()) {
      throw workspaceEditError('WORKSPACE_DIRECTORY_NOT_FOUND', `workspace path is not a directory: ${absolute}`)
    }
    let nextRoot
    try {
      nextRoot = await fs.realpath(absolute)
    } catch (error) {
      throw workspaceEditError('WORKSPACE_DIRECTORY_NOT_FOUND', `workspace directory is unavailable: ${absolute}`, { cause: error })
    }
    return { absolute, nextRoot, created }
  }

  /** @param {string} first @param {string} second */
  async #sameWorkspaceDirectory(first, second) {
    try {
      return (await fs.realpath(first)) === (await fs.realpath(second))
    } catch {
      return path.resolve(first) === path.resolve(second)
    }
  }

  /** @param {unknown} value */
  #normalizeWorkspaceTitle(value) {
    if (typeof value !== 'string') throw new Error('workspace title must be a string')
    const title = value.trim()
    if (title.length === 0) throw new Error('workspace title must not be empty')
    if ([...title].length > 80) throw new Error('workspace title must be at most 80 characters')
    if (/[\u0000-\u001f\u007f]/.test(title)) throw new Error('workspace title must not contain control characters')
    return title
  }

  /**
   * Move files and rebind the supervisor to a new session/workspace. The
   * caller has already fenced workspace changes (workspaceSwitch) and checked
   * that the old agent is not running.
   * @param {{ nextRoot: string, previousRoot: string, previousSessionId: string | undefined, oldAgent: any, sameDirectory: boolean }} options
   */
  async #switchWorkspace({ nextRoot, previousRoot, previousSessionId, oldAgent, sameDirectory }) {
    const migration = sameDirectory ? undefined : await this.#migrateWorkspaceRoot(nextRoot)
    // #migrateWorkspaceRoot has already moved the files and applied the new
    // root. Prefer a forked copy of the previous supervisor history whose
    // immutable header cwd is nextRoot; only a fresh session with no
    // completed turn left to copy falls back to a blank session.
    let historyCopied = false
    let newAgent
    if (typeof previousSessionId === 'string' && previousSessionId.length > 0) {
      try {
        newAgent = await this.rt.forkSupervisorSession(previousSessionId)
        historyCopied = newAgent !== undefined
      } catch (error) {
        this.rt.log('warn', `could not copy supervisor history from ${previousSessionId}: ${String(error?.message ?? error)}`)
      }
    }
    if (newAgent === undefined) newAgent = await this.rt.createSupervisorSession()
    if (oldAgent !== undefined) this.rt.detachAgent(oldAgent)
    const archive = historyCopied
      ? await this.rt.archiveSupersededSupervisorSessions(previousSessionId)
      : { archived: [], errors: [] }
    return {
      cwd: nextRoot,
      previous: previousRoot,
      root: this.rt.workspaceRoot,
      sessionId: this.rt.sessionId,
      previousSessionId,
      sessionRebound: true,
      historyCopied,
      archivedSessions: archive.archived,
      archiveErrors: archive.errors,
      ...(migration === undefined ? {} : { migration }),
    }
  }

  /** Current supervisor workspace and session (read-only). */
  async workspaceStatus() {
    let workspace
    try {
      const registry = lookupService(this.rt.ctx, 'workspaceRegistry')
      // 0.4: prefer the session's own workspace account; resolveByPath only
      // sees the first registration for a shared main directory.
      if (typeof registry?.resolveBySession === 'function' && typeof this.rt.sessionId === 'string' && this.rt.sessionId.length > 0) {
        workspace = registry.resolveBySession(this.rt.sessionId)
      }
      if (workspace === undefined) workspace = await registry?.resolveByPath?.(this.rt.workspaceRoot)
    } catch { /* the current root and session are still useful without a registry lookup */ }
    return compact({
      root: this.rt.workspaceRoot,
      workspaceId: workspace?.id,
      title: workspace?.title,
      sessionId: this.rt.sessionId,
    })
  }

  /**
   * Create a genuinely new, independent DSH workspace for the supervisor.
   *
   * This intentionally does not touch the supervisor's current workspace,
   * session, memory files or QQ routing. DSH identifies a workspace by its
   * canonical directory. 0.4 allows several workspaces to share one main
   * directory, but Q-dsh keeps its one-workspace-per-directory product
   * semantics: any registration already started from that directory is
   * rejected instead of being silently reused, renamed or replaced.
   * @param {unknown} target
   * @param {unknown} title
   */
  async createWorkspace(target, title) {
    if (this.rt.stopping) throw new Error('the QQ supervisor is stopping')
    const registry = lookupService(this.rt.ctx, 'workspaceRegistry')
    if (
      registry === undefined
      || typeof registry.resolveByPath !== 'function'
      || typeof registry.create !== 'function'
    ) {
      throw new Error('the DSH workspace registry is unavailable in this profile')
    }
    const chosenTitle = title === undefined ? undefined : this.#normalizeWorkspaceTitle(title)
    const prepared = await this.#resolveWorkspaceDirectory(target, { create: true })
    // findByMainDirectory returns every registration for the directory;
    // resolveByPath would only report the first one. Fall back defensively
    // when the registry predates findByMainDirectory.
    let existing
    if (typeof registry.findByMainDirectory === 'function') {
      const matches = registry.findByMainDirectory(prepared.nextRoot)
      existing = Array.isArray(matches) && matches.length > 0 ? matches[0] : undefined
    } else {
      existing = await registry.resolveByPath(prepared.nextRoot)
    }
    if (existing !== undefined) {
      throw workspaceEditError(
        'WORKSPACE_ALREADY_EXISTS',
        `已有一个从该目录启动的 DSH workspace（"${prepared.nextRoot}"，标题 "${existing.title}"）。请换一个目录；qq_workspace 不会改名、复用或替换已有 workspace。`,
        { workspaceId: existing.id, workspacePath: workspaceMainDirectory(registry, existing, undefined) },
      )
    }
    let workspace
    try {
      workspace = await registry.create(prepared.nextRoot, chosenTitle ?? workspaceTitleForPath(prepared.nextRoot))
    } catch (error) {
      throw workspaceEditError(
        'WORKSPACE_CREATE_FAILED',
        `cannot register DSH workspace at ${prepared.nextRoot}: ${String(error?.message ?? error)}`,
        { cause: error },
      )
    }
    return {
      state: 'created',
      created: true,
      workspaceCreated: true,
      workspaceId: workspace.id,
      title: workspace.title,
      path: workspaceMainDirectory(registry, workspace, prepared.nextRoot),
      createdDirectory: prepared.created,
      // The supervisor stays exactly where it was; the new workspace is empty.
      supervisorWorkspaceRoot: this.rt.workspaceRoot,
      supervisorSessionId: this.rt.sessionId,
    }
  }

  /**
   * Move the supervisor workspace from the settings page. Files use the same
   * migration as qq_cd, but the DSH workspace binding cannot move with
   * workingDirectory.set: on 0.4 a session's workspace account is fixed at
   * attach time (ownership is account-based, not cwd-based). Create and
   * activate a fresh supervisor session in the new root so subsequent QQ
   * messages land there, and leave the previous session (and its history) in
   * the old workspace.
   * @param {unknown} target
   */
  async relocateWorkspaceFromSettings(target) {
    if (this.rt.workspaceSwitch !== undefined) {
      throw workspaceEditError('WORKSPACE_BUSY', 'a workspace switch is already in progress')
    }
    const previousRoot = this.rt.workspaceRoot
    const previousSessionId = this.rt.sessionId
    const task = (async () => {
      const prepared = await this.#resolveWorkspaceDirectory(target, { create: false })
      const nextRoot = prepared.nextRoot
      const sameDirectory = await this.#sameWorkspaceDirectory(previousRoot, nextRoot)
      if (sameDirectory && await this.#sessionBelongsToWorkspace()) {
        return {
          cwd: previousRoot,
          previous: previousRoot,
          root: previousRoot,
          sessionId: this.rt.sessionId,
          previousSessionId: this.rt.sessionId,
          reused: true,
        }
      }
      const oldAgent = lookupService(this.rt.ctx, 'agents')?.get?.(previousSessionId)
      if (oldAgent?.status === 'running') {
        throw workspaceEditError('WORKSPACE_BUSY', 'the QQ supervisor is handling a turn; wait for it to finish before switching workspace')
      }
      return await this.#switchWorkspace({ nextRoot, previousRoot, previousSessionId, oldAgent, sameDirectory })
    })()
    this.rt.workspaceSwitch = task
    try {
      return await task
    } finally {
      if (this.rt.workspaceSwitch === task) this.rt.workspaceSwitch = undefined
      this.rt.schedulePump()
    }
  }

  // -------------------------------------------------------------------------
  // Working-directory migration (qq_cd)
  // -------------------------------------------------------------------------

  /**
   * Move the plugin-owned state files when a working directory changes.
   * Only MEMORY.md, PERSONA.md and the media/sticker cache directories move;
   * unrelated project files are never touched.
   * @param {string} nextRoot
   */
  async #migrateWorkspaceRoot(nextRoot) {
    const oldRoot = this.rt.workspaceRoot
    if (oldRoot === nextRoot) return undefined
    try {
      const [oldReal, nextReal] = await Promise.all([fs.realpath(oldRoot), fs.realpath(nextRoot)])
      if (oldReal === nextReal) {
        this.applyWorkspaceRoot(nextRoot)
        return undefined
      }
    } catch { /* proceed with the normal migration below */ }
    await this.rt.stickerMigration.catch(() => {})
    const summary = {
      migrated: true,
      from: oldRoot,
      to: nextRoot,
      stateFiles: [],
      directories: [],
      errors: [],
    }
    const memoryTarget = memoryPath(nextRoot, this.rt.config.memoryFile)
    const personaTarget = personaPath(nextRoot, this.rt.config.personaFile)
    const mediaTarget = resolveMediaRoot(nextRoot, this.rt.config.mediaDir)
    const stickerTarget = resolveMediaRoot(nextRoot, this.rt.config.stickerDir)
    const oldStickerRoot = this.rt.lastStickerRoot
    for (const [kind, from, to] of [
      ['memory', this.rt.memoryPath, memoryTarget],
      ['persona', this.rt.personaPath, personaTarget],
    ]) {
      try {
        summary.stateFiles.push({ kind, ...(await moveFileSafely(from, to)) })
      } catch (error) {
        summary.errors.push({ path: from, message: String(error?.message ?? error) })
      }
    }
    for (const [kind, from, to] of [
      ['media', this.rt.mediaRoot, mediaTarget],
      ['stickers', oldStickerRoot, stickerTarget],
    ]) {
      if (from === to) continue
      try {
        const stats = await moveDirectoryContents(from, to)
        summary.directories.push({ kind, ...stats })
        summary.errors.push(...stats.errors)
      } catch (error) {
        summary.errors.push({ path: from, message: String(error?.message ?? error) })
      }
    }
    this.applyWorkspaceRoot(nextRoot)
    try { await fs.mkdir(this.rt.mediaRoot, { recursive: true }) } catch (error) {
      summary.errors.push({ path: this.rt.mediaRoot, message: String(error?.message ?? error) })
    }
    try { await fs.mkdir(this.rt.stickerRoot(), { recursive: true }) } catch (error) {
      summary.errors.push({ path: this.rt.stickerRoot(), message: String(error?.message ?? error) })
    }
    await ensureMemoryFile(this.rt.workspaceRoot, this.rt.config.memoryFile)
    await this.rt.syncPersonaMirror(true)
    await this.rt.refreshMemory()
    try {
      await this.rt.domain.table('meta').update(META_KEY, current => ({
        ...current,
        workspaceCwd: nextRoot,
        workspaceConfigCwd: this.rt.config.cwd,
      }))
    } catch (error) {
      summary.errors.push({ path: this.rt.workspaceRoot, message: `could not persist workspace root: ${String(error?.message ?? error)}` })
    }
    for (const error of summary.errors) {
      this.rt.log('warn', `workspace migration problem at ${error.path}: ${error.message}`)
    }
    return summary
  }

  /**
   * Change the supervisor session's working directory for DSH file/shell
   * tools. The plugin's MEMORY.md, PERSONA.md, media cache and sticker cache
   * automatically move with it. The new root is persisted for the next start.
   * The session itself keeps the workspace it was attached to: on 0.4 DSH
   * workspace ownership is account-based and does not follow cwd changes;
   * the settings-page relocation creates a fresh session when a true
   * workspace switch is needed.
   * @param {any} agent
   * @param {string | undefined} target
   * @param {AbortSignal | undefined} signal
   */
  async changeWorkingDirectory(agent, target, signal) {
    const service = lookupService(this.rt.ctx, 'workingDirectory') ?? (agent?.ctx ? lookupService(agent.ctx, 'workingDirectory') : undefined)
    if (service === undefined || typeof service.get !== 'function' || typeof service.set !== 'function') {
      throw new Error('the DSH working-directory service is unavailable in this profile')
    }
    const session = agent?.session
    if (session === undefined) throw new Error('no supervisor session is available')
    if (target === undefined || target === null || String(target).length === 0) {
      return { cwd: service.get(session) }
    }
    if (this.rt.workspaceSwitch !== undefined) {
      throw workspaceEditError('WORKSPACE_BUSY', 'a workspace switch is in progress; do not change the working directory until it finishes')
    }
    const previous = service.get(session)
    const cwd = await service.set(agent, String(target), signal)
    const migration = await this.#migrateWorkspaceRoot(cwd)
    return { cwd, previous, ...(migration === undefined ? {} : { migration }) }
  }
}
