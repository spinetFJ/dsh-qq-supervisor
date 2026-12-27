/** qq_cd: change the supervisor session's working directory for local tools. */

import { defineRuntimeTool, stringArg } from './common.js'

/**
 * @param {any} runtime
 */
export function buildCdTool(runtime) {
  return defineRuntimeTool({
    runtime,
    name: 'qq_cd',
    description: [
      'Show or change the working directory of this supervisor session.',
      'The chosen directory persists and is used for relative paths in the DSH file/search tools and as the default work directory of pwsh. Changing it automatically moves the plugin\'s own MEMORY.md, PERSONA.md, media cache and sticker cache into the new directory; unrelated project files are not moved. Existing files with the same name are preserved (identical files are deduplicated, different files are backed up or given a suffix).',
      'This only works inside the current supervisor session: DSH workspace membership stays with the session\'s original cwd, and no new session is created. Use qq_workspace (or the settings-page workspace migration) to create or switch the actual DSH workspace and start a new supervisor session for future QQ messages.',
      'Actions:',
      '- call without path to return the current directory;',
      '- pass path (absolute, or relative to the current directory, including "..") to change it. The directory must already exist. The result reports a migration summary when plugin files moved.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Target directory. Omit to read the current working directory.' },
      },
      additionalProperties: false,
    },
    async handler(args, exec) {
      const target = args.path === undefined || args.path === null
        ? undefined
        : stringArg(args.path, 'path')
      return runtime.changeWorkingDirectory(exec.agent, target, exec.signal)
    },
  })
}
