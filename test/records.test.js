import test from 'node:test'
import assert from 'node:assert/strict'

import { normalizeMessageEvent } from '../src/onebot/records.js'

test('private message normalizes to a private chat envelope record', () => {
  const record = normalizeMessageEvent({
    post_type: 'message',
    message_type: 'private',
    self_id: 10000,
    user_id: 20001,
    message_id: 123456,
    time: 1_700_000_000,
    message: [{ type: 'text', data: { text: '你好' } }],
    sender: { nickname: '小明' },
  }, { selfId: '10000', now: 1_700_000_100_000 })
  assert.equal(record.chatKey, 'private:20001')
  assert.equal(record.senderId, '20001')
  assert.equal(record.senderName, '小明')
  assert.equal(record.messageId, '123456')
  assert.equal(record.text, '你好')
  assert.equal(record.addressed, true)
  assert.equal(record.timeMs, 1_700_000_000_000)
})

test('group message without an at-self stays unaddressed and keeps the card name', () => {
  const record = normalizeMessageEvent({
    post_type: 'message',
    message_type: 'group',
    group_id: 30001,
    group_name: '测试群',
    user_id: 20001,
    message_id: 77,
    time: 1_700_000_000,
    message: '[CQ:at,qq=20002] 看这里',
    sender: { nickname: 'nick', card: '群名片' },
  }, { selfId: '10000' })
  assert.equal(record.chatKey, 'group:30001')
  assert.equal(record.chatName, '测试群')
  assert.equal(record.senderName, '群名片')
  assert.equal(record.addressed, false)
  assert.equal(record.text, '@20002 看这里')
})

test('an at-self segment addresses a group message and records a reply reference', () => {
  const record = normalizeMessageEvent({
    post_type: 'message',
    message_type: 'group',
    group_id: 30001,
    user_id: 20001,
    message_id: 78,
    time: 1_700_000_000,
    message: [
      { type: 'reply', data: { id: '55' } },
      { type: 'at', data: { qq: '10000' } },
      { type: 'text', data: { text: ' 帮我看看' } },
    ],
    sender: { nickname: '小明' },
  }, { selfId: '10000' })
  assert.equal(record.addressed, true)
  assert.equal(record.replyTo, '55')
  assert.equal(record.text, '@10000 帮我看看')
})

test('self-authored, non-message and malformed events are ignored', () => {
  const base = {
    post_type: 'message', message_type: 'private', self_id: 10000, user_id: 20001, message_id: 1, time: 1, message: 'x',
  }
  assert.equal(normalizeMessageEvent({ ...base, user_id: 10000 }, { selfId: '10000' }), null)
  assert.equal(normalizeMessageEvent({ ...base, post_type: 'message_sent' }, { selfId: '10000' }), null)
  assert.equal(normalizeMessageEvent({ ...base, post_type: 'notice' }, { selfId: '10000' }), null)
  assert.equal(normalizeMessageEvent(null, { selfId: '10000' }), null)
  assert.equal(normalizeMessageEvent({ ...base, group_id: undefined, message_type: 'group' }, { selfId: '10000' }), null)
})

test('a missing message_id gets a deterministic local fallback', () => {
  const event = {
    post_type: 'message', message_type: 'private', user_id: 20001, message_id: undefined,
    time: 1_700_000_000, message: 'same', sender: {},
  }
  const first = normalizeMessageEvent(event, { selfId: '10000' })
  const second = normalizeMessageEvent(event, { selfId: '10000' })
  assert.ok(first.messageId.startsWith('local-'))
  assert.equal(first.messageId, second.messageId)
})

test('messages without text or attachments are dropped, while image-only posts remain', () => {
  const empty = normalizeMessageEvent({
    post_type: 'message', message_type: 'private', user_id: 20001, message_id: 5, time: 1, message: [],
  }, { selfId: '10000' })
  assert.equal(empty, null)
  const whitespace = normalizeMessageEvent({
    post_type: 'message',
    message_type: 'private',
    user_id: 20001,
    message_id: 6,
    time: 1,
    message: [{ type: 'text', data: { text: ' \n  ' } }],
  }, { selfId: '10000' })
  assert.equal(whitespace, null)
  const record = normalizeMessageEvent({
    post_type: 'message',
    message_type: 'private',
    user_id: 20001,
    message_id: 7,
    time: 1,
    message: [{ type: 'image', data: { file: 'only.jpg', file_id: 'img-only', name: 'only.jpg' } }],
  }, { selfId: '10000' })
  assert.ok(record)
  assert.equal(record.text, '[图片]')
  assert.equal(record.attachments.length, 1)
  assert.equal(record.addressed, true)
})

test('image attachments get stable ids derived from chat, message and index', () => {
  const event = {
    post_type: 'message',
    message_type: 'private',
    user_id: 20001,
    message_id: 11,
    time: 1,
    message: [
      { type: 'text', data: { text: '看图' } },
      { type: 'image', data: { file: 'a.jpg', file_id: 'img-1', url: 'https://example.test/a.jpg', file_size: 123 } },
    ],
  }
  const first = normalizeMessageEvent(event, { selfId: '10000' })
  const second = normalizeMessageEvent(event, { selfId: '10000' })
  assert.equal(first.text, '看图 [图片]')
  assert.equal(first.attachments.length, 1)
  assert.match(first.attachments[0].id, /^att-[0-9a-f]{16}$/)
  assert.equal(first.attachments[0].id, second.attachments[0].id)
  assert.equal(first.attachments[0].url, 'https://example.test/a.jpg')
  assert.equal(first.attachments[0].size, 123)
})

test('a group_upload notice becomes a buffered group file record', () => {
  const record = normalizeMessageEvent({
    post_type: 'notice',
    notice_type: 'group_upload',
    group_id: 30001,
    user_id: 20001,
    time: 1_700_000_000,
    file: { id: 'F1', name: 'report.pdf', size: 42, busid: 102 },
  }, { selfId: '10000' })
  assert.equal(record.chatKey, 'group:30001')
  assert.equal(record.messageId, 'upload-F1')
  assert.equal(record.addressed, false)
  assert.equal(record.text, '[文件: report.pdf]')
  assert.equal(record.attachments.length, 1)
  assert.equal(record.attachments[0].kind, 'file')
  assert.equal(record.attachments[0].name, 'report.pdf')
  assert.equal(record.attachments[0].fileId, 'F1')
  assert.equal(record.attachments[0].busid, '102')
  assert.equal(record.attachments[0].size, 42)
})

test('includeSelf keeps the supervisor own messages for remote history', () => {
  const event = {
    post_type: 'message',
    message_type: 'private',
    user_id: 10000,
    message_id: 12,
    time: 1,
    message: 'mine',
  }
  assert.equal(normalizeMessageEvent(event, { selfId: '10000' }), null)
  const record = normalizeMessageEvent(event, { selfId: '10000', includeSelf: true })
  assert.equal(record.senderId, '10000')
  assert.equal(record.text, 'mine')
})
