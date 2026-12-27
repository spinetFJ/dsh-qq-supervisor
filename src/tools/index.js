/** All tools attached to the QQ supervisor agent. */

import { buildQqTools } from './qq.js'
import { buildPersonaTool } from './persona.js'
import { buildSessionsTool, buildStatusTool } from './sessions.js'
import { buildApprovalsTool } from './approvals.js'
import { buildSettingsTool } from './settings.js'
import { buildMediaTool } from './media.js'
import { buildCdTool } from './workdir.js'
import { buildWorkspaceTool } from './workspace.js'
import { buildStickerTool } from './sticker.js'
import { buildMemeTool } from './meme.js'
import { buildContactsTool } from './contacts.js'
import { buildAvatarTool } from './avatar.js'
import { buildGroupAdminTool } from './group-admin.js'
import { buildLocalDocsTool } from './local-docs.js'
import { buildForwardTool } from './forward.js'
import { buildImageSearchTool } from './image-search.js'
import { buildToolkitTool } from './toolkit.js'
import { conciseToolDescription } from './concise-descriptions.js'

/** Names that must be present in the qq-supervisor preset's tool allow list. */
export const SUPERVISOR_TOOL_NAMES = [
  'qq_chat',
  'qq_memory',
  'qq_persona',
  'qq_media',
  'qq_cd',
  'qq_workspace',
  'qq_sticker',
  'qq_meme',
  'qq_contacts',
  'qq_avatar',
  'qq_group_admin',
  'qq_local_docs',
  'qq_forward',
  'qq_image_search',
  'qq_toolkit',
  'dsh_sessions',
  'dsh_status',
  'dsh_approvals',
  'dsh_settings',
]

/**
 * Native preset tools that the supervisor must see in addition to our custom
 * tools. Hot reload rebinds a stale preset by checking this list, so newly
 * enabled filesystem/shell tools become visible without recreating the
 * persistent session.
 */
export const SUPERVISOR_NATIVE_TOOL_NAMES = [
  'read',
  'read_image',
  'write',
  'edit',
  'apply_patch',
  'glob',
  'grep',
  'web_search',
  'web_fetch',
  'skill',
  'job_output',
  'job_list',
  'job_kill',
  ...(process.platform === 'win32' ? ['pwsh'] : ['bash']),
]

/**
 * @param {any} runtime
 */
export function buildTools(runtime) {
  const tools = [
    ...buildQqTools(runtime),
    buildToolkitTool(runtime),
    buildContactsTool(runtime),
    buildAvatarTool(runtime),
    buildGroupAdminTool(runtime),
    buildLocalDocsTool(runtime),
    buildForwardTool(runtime),
    buildImageSearchTool(runtime),
    buildPersonaTool(runtime),
    buildMediaTool(runtime),
    buildCdTool(runtime),
    buildWorkspaceTool(runtime),
    buildStickerTool(runtime),
    buildMemeTool(runtime),
    buildSessionsTool(runtime),
    buildStatusTool(runtime),
    buildApprovalsTool(runtime),
    buildSettingsTool(runtime),
  ]
  return tools.map(tool => ({
    ...tool,
    description: conciseToolDescription(tool.name, tool.description),
  }))
}
