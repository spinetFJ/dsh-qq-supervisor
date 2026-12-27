/** qq_workspace: create a new independent DSH workspace. */

import { defineRuntimeTool, stringArg } from './common.js'

/**
 * @param {any} runtime
 */
export function buildWorkspaceTool(runtime) {
  return defineRuntimeTool({
    runtime,
    name: 'qq_workspace',
    description: [
      'Create a brand-new, empty DSH workspace from a directory you choose. You choose path and optional title.',
      'A missing directory (including parent directories) is created first; an existing ordinary directory can also be registered. The DSH workspace is created immediately and appears in the sidebar, even before it has any session.',
      'The new workspace is independent: this tool does not move the supervisor session, does not copy or move MEMORY.md/PERSONA.md/media/sticker files, does not change QQ routing, and does not archive any session. The supervisor stays in its current workspace. Creating sessions inside the new workspace can be done separately with dsh_sessions create (which attaches them to the workspace).',
      'The display title defaults to the directory name. Pass title only when you want a different name for this new workspace (max 80 characters). The tool refuses a directory that is already a registered workspace: it never renames, silently reuses or replaces an existing workspace. Choose a fresh directory in that case.',
      'Do not use this tool to switch or migrate the supervisor workspace or to rename an existing workspace; those are different operations and are not provided here. Call without path to inspect the current supervisor workspace.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Directory for a new workspace: absolute, ~-prefixed, or relative to the current workspace. Missing directories are created. Omit to inspect the current workspace without creating anything.',
        },
        title: {
          type: 'string',
          description: 'Optional display title for the new workspace only (max 80 characters). Defaults to the directory name. Requires path; never renames an existing workspace.',
        },
      },
      additionalProperties: false,
    },
    async handler(args) {
      const target = args.path === undefined || args.path === null
        ? undefined
        : stringArg(args.path, 'path')
      const title = args.title === undefined || args.title === null
        ? undefined
        : stringArg(args.title, 'title')
      if (target === undefined) {
        if (title !== undefined) {
          throw new Error('path is required when creating a new workspace; qq_workspace does not rename existing workspaces')
        }
        return await runtime.workspaceStatus()
      }
      return await runtime.createWorkspace(target, title)
    },
  })
}
