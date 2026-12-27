/** dsh_settings: inspect and change DSH settings namespaces. */

import { defineRuntimeTool, isObject, optionalService, stringArg, errorText } from './common.js'

/**
 * @param {any} runtime
 */
export function buildSettingsTool(runtime) {
  return defineRuntimeTool({
    runtime,
    name: 'dsh_settings',
    description: [
      'Read or change DSH settings namespaces through the same Host API as the Settings page. Secret values are redacted on read.',
      'Actions:',
      '- describe: no ns → list namespaces (ns, revision, applies, autoGenerate, writable); with ns → include that namespace\'s redacted value, schema, secrets markers and revision.',
      '- update: merge a patch object into ns (update is the safe choice; omitting expected_revision writes unconditionally).',
      '- mutate: apply path operations to ns ({ op: "set", path: ["a", "b"], value: ... } or { op: "unset", path: ["a"] }).',
      'Only volatile config fields exposed as settings can be changed; unknown namespaces or non-volatile paths are rejected with the Host error. Use expected_revision from describe to avoid clobbering concurrent edits.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['describe', 'update', 'mutate'] },
        ns: { type: 'string', description: 'Settings namespace (profile entry id).' },
        patch: { type: 'object', properties: {}, additionalProperties: true },
        ops: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['set', 'unset'] },
              path: { type: 'array', items: { type: 'string' } },
              value: {},
            },
            required: ['op', 'path'],
            additionalProperties: false,
          },
        },
        expected_revision: { type: 'integer' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async handler(args) {
      const service = optionalService(runtime.ctx, 'settingsController')
      if (!service) throw new Error('settingsController service is unavailable in this profile')
      const action = stringArg(args.action, 'action')
      const summarize = view => ({
        ns: view.ns,
        revision: view.revision,
        applies: view.applies,
        autoGenerate: view.autoGenerate,
        value: view.value,
        ...(view.base === undefined ? {} : { base: view.base }),
        ...(view.user === undefined ? {} : { user: view.user }),
        ...(Array.isArray(view.secrets) && view.secrets.length > 0 ? { secrets: view.secrets } : {}),
      })
      try {
        if (action === 'describe') {
          const described = service.describe()
          if (args.ns === undefined) {
            return {
              writable: described.writable === true,
              hasDocument: described.hasDocument === true,
              namespaces: (described.namespaces ?? []).map(view => ({
                ns: view.ns,
                revision: view.revision,
                applies: view.applies,
                autoGenerate: view.autoGenerate,
                ...(Array.isArray(view.secrets) && view.secrets.length > 0 ? { secrets: view.secrets } : {}),
              })),
            }
          }
          const ns = stringArg(args.ns, 'ns')
          const view = (described.namespaces ?? []).find(candidate => candidate.ns === ns)
          if (view === undefined) throw new Error(`settings namespace not found: ${ns}`)
          return { ...summarize(view), schema: view.schema }
        }
        const ns = stringArg(args.ns, 'ns')
        const expectedRevision = args.expected_revision === undefined
          ? undefined
          : Number.isSafeInteger(args.expected_revision) ? args.expected_revision : (() => { throw new Error('expected_revision must be an integer') })()
        if (action === 'update') {
          if (!isObject(args.patch)) throw new Error('patch must be an object')
          const view = await service.update(ns, args.patch, expectedRevision)
          return summarize(view)
        }
        if (action === 'mutate') {
          if (!Array.isArray(args.ops)) throw new Error('ops must be an array')
          const ops = args.ops.map((op, index) => {
            if (!isObject(op)) throw new Error(`ops[${index}] must be an object`)
            if (op.op !== 'set' && op.op !== 'unset') throw new Error(`ops[${index}].op must be set or unset`)
            if (!Array.isArray(op.path) || op.path.length === 0 || op.path.some(part => typeof part !== 'string')) {
              throw new Error(`ops[${index}].path must be a non-empty array of strings`)
            }
            if (op.op === 'set') return { op: 'set', path: op.path, value: op.value }
            return { op: 'unset', path: op.path }
          })
          const view = await service.mutate(ns, ops, expectedRevision)
          return summarize(view)
        }
        throw new Error(`unknown dsh_settings action: ${action}`)
      } catch (error) {
        throw new Error(errorText(error))
      }
    },
  })
}
