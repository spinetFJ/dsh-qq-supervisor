/**
 * Durable plugin state. Session logs remain the source of truth for what the
 * model saw; this domain only keeps the QQ bridge's own bookkeeping: the
 * supervisor session id, known chats, a bounded QQ message ledger, undelivered
 * inbound envelopes and send receipts.
 *
 * The spec is passed straight to `ctx.storageDomain.open`, so the plugin needs
 * no import from DSH's storage packages (only zod, already a dependency).
 */

import { z } from 'zod'

export const mediaKindSchema = z.enum(['image', 'file'])
export const mediaStatusSchema = z.enum(['pending', 'downloaded', 'failed'])

/** Public attachment metadata that can appear in message envelopes and history. */
export const inboundAttachmentSchema = z.object({
  id: z.string(),
  kind: mediaKindSchema,
  name: z.string().optional(),
  size: z.number().optional(),
  path: z.string().optional(),
  status: mediaStatusSchema.optional(),
  error: z.string().optional(),
})

/** Raw attachment metadata kept out of model-visible history. */
export const mediaRecordSchema = z.object({
  id: z.string(),
  kind: mediaKindSchema,
  name: z.string().optional(),
  file: z.string().optional(),
  fileId: z.string().optional(),
  url: z.string().optional(),
  size: z.number().optional(),
  busid: z.string().optional(),
  chatKey: z.string(),
  messageId: z.string(),
  senderId: z.string().optional(),
  senderName: z.string().optional(),
  timeMs: z.number().optional(),
  path: z.string().optional(),
  mime: z.string().optional(),
  bytes: z.number().optional(),
  status: mediaStatusSchema.optional(),
  error: z.string().optional(),
  createdAt: z.number().optional(),
  updatedAt: z.number().optional(),
})

export const inboundRecordSchema = z.object({
  chatKey: z.string(),
  chatName: z.string().optional(),
  senderId: z.string(),
  senderName: z.string(),
  messageId: z.string(),
  timeMs: z.number(),
  text: z.string(),
  addressed: z.boolean(),
  replyTo: z.string().optional(),
  replyExcerpt: z.string().optional(),
  attachments: z.array(inboundAttachmentSchema).optional(),
})

export const chatRecordSchema = z.object({
  key: z.string(),
  kind: z.enum(['private', 'group']),
  id: z.string(),
  name: z.string().optional(),
  updatedAt: z.number(),
})

export const metaSchema = z.object({
  supervisorSessionId: z.string().optional(),
  createdAt: z.number().optional(),
  workspaceCwd: z.string().optional(),
  workspaceConfigCwd: z.string().optional(),
  seen: z.array(z.string()).default([]),
})

export const historySchema = z.object({
  items: z.array(inboundRecordSchema),
  updatedAt: z.number(),
})

export const bufferSchema = z.object({
  items: z.array(inboundRecordSchema),
})

export const inboxItemSchema = z.object({
  id: z.string(),
  kind: z.enum(['immediate', 'digest']),
  interrupt: z.boolean().optional(),
  text: z.string(),
  createdAt: z.number(),
})

export const inboxSchema = z.object({
  items: z.array(inboxItemSchema),
})

export const receiptPartSchema = z.object({
  index: z.number().int().nonnegative(),
  ok: z.boolean(),
  messageId: z.string().optional(),
  error: z.string().optional(),
  uncertain: z.boolean().optional(),
})

export const receiptSchema = z.object({
  key: z.string(),
  argsHash: z.string(),
  status: z.enum(['pending', 'confirmed', 'partial', 'failed', 'uncertain']),
  parts: z.array(receiptPartSchema),
  error: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  result: z.record(z.string(), z.unknown()).optional(),
})

/**
 * Per-chat signed sticker combo. Positive counts are the consecutive
 * same-image sticker streak; 0 is a just-broken streak; negative counts are
 * consecutive non-sticker misses (-1, -2, ...). A sticker send always returns
 * to a positive streak starting at 1.
 */
export const stickerComboSchema = z.object({
  chatKey: z.string(),
  stickerHash: z.string().default(''),
  stickerName: z.string().default(''),
  count: z.number().int().default(0),
  updatedAt: z.number(),
  lastAction: z.string().optional(),
})

export const qqSupervisorDomainSpec = {
  // Storage unit names must match /^[a-z][a-z0-9_]*$/ (no hyphens).
  name: 'qq_supervisor',
  version: 1,
  tables: {
    meta: { valueSchema: metaSchema },
    chats: { valueSchema: chatRecordSchema },
    history: { valueSchema: historySchema },
    buffer: { valueSchema: bufferSchema },
    inbox: { valueSchema: inboxSchema },
    receipts: { valueSchema: receiptSchema },
    media: { valueSchema: mediaRecordSchema },
    sticker_combos: { valueSchema: stickerComboSchema },
  },
}

export const DEFAULT_META = { seen: [] }

export const META_KEY = 'state'
export const BUFFER_KEY = 'pending'
export const INBOX_KEY = 'inbox'
