/** qq_toolkit: progressive, on-demand directory of QQ supervisor manuals. */

import { defineRuntimeTool, stringArg } from './common.js'
import { openQqToolkit } from '../toolkit-content.js'

/**
 * @param {any} runtime
 */
export function buildToolkitTool(runtime) {
  return defineRuntimeTool({
    runtime,
    name: 'qq_toolkit',
    description: '按需打开 QQ 工具包。永远先取目录再取所需手册：不带 path 返回分类与工具/主题名+一句用途；path="send" 展开分类；path="send/qq_chat.send" 或 path="tools/qq_chat" 只返回该页完整但精炼的手册。经常要用的 qq_chat action=send 属表层核心，不必先查；遇到不确定的参数、权限、失败/重试、打断回执、群管理、媒体、工作区、记忆、DSH 管理规则时再打开。一次只返回一页/一组，未知 path 返回可用目录，不会崩溃。',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Optional. Omit for the root directory. A category name like "send" lists one category; a manual path from the directory (e.g. "send/qq_chat.send" or "tools/qq_chat") opens exactly one manual. A unique topic/tool name is also accepted.',
        },
      },
      additionalProperties: false,
    },
    async handler(args) {
      const path = args.path === undefined || args.path === null
        ? ''
        : stringArg(args.path, 'path', { nonEmpty: false })
      return openQqToolkit(path)
    },
  })
}
