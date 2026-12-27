/** qq_persona: the supervisor's editable persona prompt and built-in presets. */

import { defineRuntimeTool, stringArg } from './common.js'

/**
 * @param {any} runtime
 */
export function buildPersonaTool(runtime) {
  return defineRuntimeTool({
    runtime,
    name: 'qq_persona',
    description: [
      'Read or edit your persona settings (the same fields shown in the QQ supervisor plugin settings). personaPreset chooses a built-in preset or "custom"; every built-in preset slot and personaPrompt are editable in the plugin settings and each has its own text. The effective persona is rendered at the very start of your system prompt and changes apply from the NEXT model step without restarting the plugin.',
      'Actions:',
      '- read: return the whole active persona, its preset id, and the preview file path.',
      '- list: list built-in persona presets (id, name, description) and the active preset id (or "custom").',
      '- use: select one built-in preset, using its currently configured text. Required: preset (an id or name from list). The built-ins include a neutral default and several community whale-girl presets.',
      '- replace: switch to "custom" and rewrite the whole persona. Required: text (non-empty).',
      '- append: add text at the end of the current persona and switch to "custom". Required: text (non-empty).',
      '- reset: restore the built-in neutral default persona and its original prompt text.',
      'Use this when a chat asks you to change your name, tone, speaking style, character or to pick a whale-girl preset. PERSONA.md is only a mirror for people to read; the plugin settings are authoritative. Only style changes: channel, tool and permission rules still apply. Do not claim a persona change without calling this tool.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['read', 'list', 'use', 'replace', 'append', 'reset'] },
        preset: { type: 'string', description: 'Preset id or name for use. See qq_persona list.' },
        text: { type: 'string', description: 'Persona text for replace, or text to add for append.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async handler(args) {
      const action = stringArg(args.action, 'action')
      if (action === 'read') return runtime.personaRead()
      if (action === 'list') return runtime.personaList()
      if (action === 'reset') return runtime.personaReset()
      if (action === 'use') {
        const preset = stringArg(args.preset, 'preset')
        return runtime.personaUse(preset)
      }
      const text = stringArg(args.text, 'text')
      if (action === 'replace') return runtime.personaReplace(text)
      if (action === 'append') return runtime.personaAppend(text)
      throw new Error(`unknown qq_persona action: ${action}`)
    },
  })
}
