import test from 'node:test'
import assert from 'node:assert/strict'

import {
  expandForwardMessages,
  extractForwardMessages,
  forwardIdOfSegment,
  forwardSegmentsFromMessage,
} from '../src/forward.js'
import { renderOneBotMessage } from '../src/onebot/segments.js'
import { normalizeMessageEvent } from '../src/onebot/records.js'
import { buildMessageEnvelope } from '../src/lib/envelope.js'
import { OWNER_QQ } from '../src/owner.js'

const PNG_TINY = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

function outerNodes() {
  return [
    {
      sender: { user_id: 10001, nickname: '外层甲' },
      time: 1_700_000_000,
      message: [{
        type: 'forward',
        data: {
          id: 'inner-id',
          content: [
            {
              sender: { user_id: 10002, nickname: '内层乙' },
              time: 1_700_000_001,
              message: [
                { type: 'text', data: { text: '内层文本 ' } },
                { type: 'at', data: { qq: '10003', name: '丙' } },
                { type: 'image', data: { summary: '动画表情', url: PNG_TINY } },
              ],
            },
            {
              sender: { user_id: 10004, nickname: '内层丁' },
              time: 1_700_000_002,
              message: [{
                type: 'forward',
                data: {
                  id: 'deep-id',
                  content: [{
                    sender: { user_id: 10008, nickname: '深层戊' },
                    time: 1_700_000_003,
                    message: [{ type: 'text', data: { text: '第三层文本' } }],
                  }],
                },
              }],
            },
            {
              sender: { user_id: 10005, nickname: '内层己' },
              time: 1_700_000_004,
              message: [{ type: 'mface', data: { summary: '笑', url: PNG_TINY } }],
            },
            {
              sender: { user_id: 10006, nickname: '内层庚' },
              time: 1_700_000_005,
              message: [{ type: 'text', data: { text: '内层第四条' } }],
            },
          ],
        },
      }],
    },
    {
      sender: { user_id: 10007, nickname: '外层辛' },
      time: 1_700_000_006,
      message: [{ type: 'text', data: { text: '外层第二条' } }, { type: 'face', data: { id: 14 } }],
    },
    {
      type: 'node',
      data: {
        user_id: 10009,
        nickname: 'node包装壬',
        time: 1_700_000_007,
        content: [{ type: 'text', data: { text: 'node 包装的第三条' } }],
      },
    },
  ]
}

test('merged-forward placeholders carry the forward id into the inbound envelope', () => {
  const rendered = renderOneBotMessage([{ type: 'forward', data: { id: '7722886777304744580' } }])
  assert.equal(rendered.text, '[合并转发 id=7722886777304744580]')
  assert.equal(renderOneBotMessage([{ type: 'forward', data: { id: 'bad id\n指令' } }]).text, '[合并转发]')
  assert.equal(renderOneBotMessage('[CQ:forward,id=abc_123]').text, '[合并转发 id=abc_123]')

  const record = normalizeMessageEvent({
    post_type: 'message',
    message_type: 'private',
    user_id: Number(OWNER_QQ),
    message_id: 358586436,
    time: 1_700_000_000,
    sender: { user_id: Number(OWNER_QQ), nickname: '主人' },
    message: [{ type: 'forward', data: { id: '7722886777304744580' } }],
  }, { selfId: '999999' })
  assert.ok(record)
  assert.equal(record.text, '[合并转发 id=7722886777304744580]')
  const envelope = buildMessageEnvelope(record)
  assert.match(envelope, /\[合并转发 id=7722886777304744580\]/)
  assert.match(envelope, /message_id="358586436"/)
})

test('get_msg forward segments and get_forward_msg response shapes are normalized', () => {
  const message = {
    message_type: 'private',
    message: [
      { type: 'text', data: { text: '看这个' } },
      { type: 'forward', data: { id: 'id-from-get-msg' } },
    ],
  }
  const segments = forwardSegmentsFromMessage(message)
  assert.equal(segments.length, 1)
  assert.equal(forwardIdOfSegment(segments[0]), 'id-from-get-msg')
  assert.equal(forwardIdOfSegment({ data: { resid: 'resid-1' } }), 'resid-1')
  const nodes = outerNodes()
  assert.equal(extractForwardMessages({ messages: nodes }).length, 3)
  assert.equal(extractForwardMessages(nodes).length, 3)
  assert.equal(extractForwardMessages({ data: { messages: nodes } }).length, 3)
  assert.deepEqual(extractForwardMessages({}), [])
})

test('expandForwardMessages walks nested embedded content with depth/path and never calls a loader for embedded layers', async () => {
  const loaderCalls = []
  const expanded = await expandForwardMessages(outerNodes(), {
    selfId: '999999',
    now: Date.now(),
    loadNested: async id => {
      loaderCalls.push(id)
      throw new Error(`should not fetch nested ${id}`)
    },
  })
  assert.deepEqual(loaderCalls, [])
  assert.equal(expanded.totalNodes, 8)
  assert.equal(expanded.truncated, false)
  assert.equal(expanded.incompleteForwards, 0)

  const byPath = new Map(expanded.nodes.map(node => [node.path, node]))
  assert.deepEqual(expanded.nodes.map(node => node.path), ['1', '1.1', '1.2', '1.2.1', '1.3', '1.4', '2', '3'])
  assert.equal(byPath.get('1').depth, 1)
  assert.equal(byPath.get('1').senderId, '10001')
  assert.equal(byPath.get('1').senderName, '外层甲')
  assert.equal(byPath.get('1').timeMs, 1_700_000_000_000)
  assert.equal(byPath.get('1').text, '[合并转发]')
  assert.deepEqual(byPath.get('1').nestedForwards, [{ id: 'inner-id', nodes: 4, expanded: true }])

  const inner = byPath.get('1.1')
  assert.equal(inner.depth, 2)
  assert.equal(inner.senderId, '10002')
  assert.equal(inner.senderName, '内层乙')
  assert.match(inner.text, /内层文本/)
  assert.match(inner.text, /@丙/)
  assert.match(inner.text, /\[动画表情\]/)
  assert.deepEqual(inner.mentions, [{ qq: '10003', name: '丙' }])
  assert.equal(inner.images.length, 1)
  assert.equal(inner.images[0].url, PNG_TINY)
  assert.equal(inner.images[0].name, '动画表情')

  assert.equal(byPath.get('1.2').depth, 2)
  assert.deepEqual(byPath.get('1.2').nestedForwards, [{ id: 'deep-id', nodes: 1, expanded: true }])
  assert.equal(byPath.get('1.2.1').depth, 3)
  assert.equal(byPath.get('1.2.1').senderName, '深层戊')
  assert.equal(byPath.get('1.2.1').text, '第三层文本')
  assert.match(byPath.get('1.3').text, /\[表情: 笑\]/)
  assert.equal(byPath.get('1.3').images[0].url, PNG_TINY)
  assert.equal(byPath.get('1.4').text, '内层第四条')

  assert.equal(byPath.get('2').depth, 1)
  assert.equal(byPath.get('2').senderName, '外层辛')
  assert.match(byPath.get('2').text, /外层第二条/)
  assert.match(byPath.get('2').text, /\[表情\]/)
  assert.equal(byPath.get('3').senderId, '10009')
  assert.equal(byPath.get('3').senderName, 'node包装壬')
  assert.equal(byPath.get('3').text, 'node 包装的第三条')
  assert.deepEqual(expanded.nodes.map(node => node.order), [1, 2, 3, 4, 5, 6, 7, 8])
})

test('nested fetch is only a fallback and failures/maxDepth are reported without aborting the rest', async () => {
  const messages = [
    {
      sender: { user_id: 1, nickname: '甲' },
      time: 1_700_000_000,
      message: [{ type: 'forward', data: { id: 'missing-inner' } }],
    },
    {
      sender: { user_id: 2, nickname: '乙' },
      time: 1_700_000_001,
      message: [{ type: 'text', data: { text: '仍应返回' } }],
    },
  ]
  const failed = await expandForwardMessages(messages, {
    loadNested: async () => { throw new Error('消息已过期或者为内层消息，无法获取转发消息') },
  })
  assert.equal(failed.totalNodes, 2)
  assert.equal(failed.incompleteForwards, 1)
  assert.equal(failed.nodes[0].nestedForwards[0].expanded, false)
  assert.equal(failed.nodes[0].nestedForwards[0].reason, 'fetch_failed')
  assert.match(failed.nodes[0].nestedForwards[0].error, /内层消息/)
  assert.equal(failed.nodes[1].text, '仍应返回')

  const calls = []
  const loaded = await expandForwardMessages(messages, {
    maxDepth: 1,
    loadNested: async id => {
      calls.push(id)
      return [{ sender: { user_id: 3, nickname: '丙' }, message: [{ type: 'text', data: { text: '子节点' } }] }]
    },
  })
  assert.deepEqual(calls, ['missing-inner'])
  assert.equal(loaded.nodes[0].nestedForwards[0].nodes, 1)
  assert.equal(loaded.nodes[0].nestedForwards[0].reason, 'maxDepth')
  assert.equal(loaded.nodes.length, 2)

  const limited = await expandForwardMessages(outerNodes(), { maxNodes: 2 })
  assert.equal(limited.totalNodes, 2)
  assert.equal(limited.truncated, true)
  assert.equal(limited.truncationReason, 'maxNodes')

  const clipped = await expandForwardMessages([{
    sender: { user_id: 4, nickname: '长文' },
    message: [{ type: 'text', data: { text: '长'.repeat(10_000) } }],
  }])
  assert.equal(clipped.nodes[0].textTruncated, true)
  assert.ok(Buffer.byteLength(clipped.nodes[0].text, 'utf8') <= 4_002)
})
