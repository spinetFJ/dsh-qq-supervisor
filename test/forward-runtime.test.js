import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { QQSupervisorRuntime } from '../src/runtime.js'
import { buildForwardTool } from '../src/tools/forward.js'
import { OWNER_QQ } from '../src/owner.js'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
const PNG_DATA_URL = `data:image/png;base64,${PNG.toString('base64')}`
const OWNER_ENVELOPE = `<qq-message chat="private:${OWNER_QQ}" sender_id="${OWNER_QQ}" addressed="true">看看这个合并转发</qq-message>`
const GROUP_ENVELOPE = '<qq-message chat="group:900" sender_id="20002" addressed="true">看看这个合并转发</qq-message>'

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-forward-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

function rootNodes() {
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
              sender: { user_id: 20002, nickname: '内层甲' },
              time: 1_700_000_010,
              message: [
                { type: 'text', data: { text: '内层第一句 ' } },
                { type: 'at', data: { qq: '20003', name: '被@的人' } },
                { type: 'image', data: { summary: '动画表情', url: PNG_DATA_URL } },
              ],
            },
            {
              sender: { user_id: 20003, nickname: '内层乙' },
              time: 1_700_000_011,
              message: [{ type: 'mface', data: { summary: '笑', url: PNG_DATA_URL } }],
            },
          ],
        },
      }],
    },
    {
      sender: { user_id: 20004, nickname: '外层乙' },
      time: 1_700_000_020,
      message: [{ type: 'image', data: { summary: '需要刷新取图', file: 'forward-image', file_id: 'img-refresh' } }],
    },
  ]
}

function makeClient() {
  const calls = []
  const client = {
    ready: true,
    selfId: '999999',
    calls,
    async call(action, params) {
      calls.push({ action, params: { ...params } })
      if (action === 'get_msg') {
        if (params.message_id === 'm-owner') {
          return {
            message_type: 'private', user_id: Number(OWNER_QQ), sender: { user_id: Number(OWNER_QQ) },
            message: [{ type: 'forward', data: { id: 'root-id' } }],
          }
        }
        if (params.message_id === 'm-group') {
          return {
            message_type: 'group', group_id: 900, message: [{ type: 'forward', data: { id: 'root-group' } }],
          }
        }
        if (params.message_id === 'm-mismatch') {
          return {
            message_type: 'group', group_id: 901, message: [{ type: 'forward', data: { id: 'root-other' } }],
          }
        }
        throw new Error(`unknown test message ${params.message_id}`)
      }
      if (action === 'get_forward_msg') {
        if (params.message_id === 'root-id' || params.message_id === 'root-group' || params.message_id === 'root-other') {
          return { messages: rootNodes() }
        }
        if (params.message_id === 'inner-id') {
          throw new Error('消息已过期或者为内层消息，无法获取转发消息')
        }
        throw new Error(`unknown test forward ${params.message_id}`)
      }
      if (action === 'get_image') {
        if (params.file_id === 'img-refresh') return { url: PNG_DATA_URL }
        throw new Error(`unknown test image ${params.file_id ?? params.file}`)
      }
      if (action === 'get_file') throw new Error('get_file should not be needed in this fixture')
      throw new Error(`unexpected action ${action}`)
    },
  }
  return client
}

function makeRuntime(dir, client) {
  const runtime = new QQSupervisorRuntime(
    { logger: { info() {}, warn() {}, error() {} }, get() { return undefined } },
    { cwd: dir, historyFile: path.join(dir, 'state', 'history.sqlite') },
  )
  runtime.sessionId = 'supervisor-self'
  runtime.client = client
  runtime.currentInboundText = OWNER_ENVELOPE
  return runtime
}

test('qq_forward reads by chat + message_id, expands embedded nested nodes, downloads images and never fetches inner ids', async () => {
  await withTempDir(async dir => {
    const client = makeClient()
    const runtime = makeRuntime(dir, client)
    const tool = buildForwardTool(runtime)
    const exec = { agent: { id: 'supervisor-self' }, signal: new AbortController().signal }

    const result = await tool.execute({ chat: `private:${OWNER_QQ}`, message_id: 'm-owner' }, exec)
    assert.equal(result.ok, true)
    assert.equal(result.forwardId, 'root-id')
    assert.equal(result.via, 'message_id')
    assert.equal(result.chat, `private:${OWNER_QQ}`)
    assert.equal(result.messageId, 'm-owner')
    assert.equal(result.rootSource, 'get_forward_msg')
    assert.equal(result.totalNodes, 4)
    assert.equal(result.returned, 4)
    assert.equal(result.hasMore, false)
    assert.deepEqual(result.layers, [{ depth: 1, nodes: 2 }, { depth: 2, nodes: 2 }])
    assert.equal(result.truncated, false)
    assert.deepEqual(result.nodes.map(node => node.path), ['1', '1.1', '1.2', '2'])
    assert.deepEqual(result.nodes.map(node => node.order), [1, 2, 3, 4])

    const outer = result.nodes[0]
    assert.equal(outer.depth, 1)
    assert.equal(outer.senderId, '10001')
    assert.equal(outer.senderName, '外层甲')
    assert.equal(outer.text, '[合并转发]')
    assert.equal(typeof outer.time, 'string')
    assert.equal(outer.timeMs, 1_700_000_000_000)
    assert.deepEqual(outer.nestedForwards, [{ id: 'inner-id', nodes: 2, expanded: true }])

    const inner = result.nodes.find(node => node.path === '1.1')
    assert.equal(inner.depth, 2)
    assert.equal(inner.senderId, '20002')
    assert.equal(inner.senderName, '内层甲')
    assert.match(inner.text, /内层第一句/)
    assert.match(inner.text, /@被@的人/)
    assert.deepEqual(inner.mentions, [{ qq: '20003', name: '被@的人' }])
    assert.equal(inner.images.length, 1)
    assert.equal(inner.images[0].status, 'downloaded')
    assert.equal(inner.images[0].mime, 'image/png')
    assert.deepEqual(await fs.readFile(inner.images[0].path), PNG)

    const emoji = result.nodes.find(node => node.path === '1.2')
    assert.match(emoji.text, /\[表情: 笑\]/)
    assert.equal(emoji.images[0].status, 'downloaded')
    assert.deepEqual(await fs.readFile(emoji.images[0].path), PNG)

    const fallbackImage = result.nodes.find(node => node.path === '2').images[0]
    assert.equal(fallbackImage.status, 'downloaded')
    assert.deepEqual(await fs.readFile(fallbackImage.path), PNG)

    const serialized = JSON.stringify(result)
    assert.doesNotMatch(serialized, /data:image\/png/)
    assert.doesNotMatch(serialized, /img-refresh/)
    assert.doesNotMatch(serialized, /"url"/)
    assert.equal(client.calls.filter(call => call.action === 'get_msg').length, 1)
    assert.deepEqual(client.calls.find(call => call.action === 'get_msg').params, { message_id: 'm-owner' })
    assert.deepEqual(client.calls.filter(call => call.action === 'get_forward_msg').map(call => call.params), [{ message_id: 'root-id' }])
    assert.equal(client.calls.some(call => call.action === 'get_forward_msg' && call.params.message_id === 'inner-id'), false)
    assert.equal(client.calls.filter(call => call.action === 'get_image').length, 1)
    assert.equal(client.calls.find(call => call.action === 'get_image').params.file_id, 'img-refresh')
    assert.equal(client.calls.some(call => call.action === 'get_file'), false)
  })
})

test('qq_forward summary and pagination bound output and only download images on the requested page', async () => {
  await withTempDir(async dir => {
    const client = makeClient()
    const runtime = makeRuntime(dir, client)
    const summary = await runtime.readForward({ forwardId: 'root-id', limit: 0 })
    assert.equal(summary.returned, 0)
    assert.deepEqual(summary.nodes, [])
    assert.equal(summary.totalNodes, 4)
    assert.equal(summary.hasMore, true)
    assert.equal(summary.nextOffset, 0)
    assert.match(summary.note, /limit=0 returns only the summary/)
    assert.equal(client.calls.filter(call => call.action === 'get_image').length, 0)

    const callsBefore = client.calls.length
    const page = await runtime.readForward({ forwardId: 'root-id', limit: 2, offset: 1 })
    assert.deepEqual(page.nodes.map(node => node.path), ['1.1', '1.2'])
    assert.equal(page.returned, 2)
    assert.equal(page.totalNodes, 4)
    assert.equal(page.hasMore, true)
    assert.equal(page.nextOffset, 3)
    assert.equal(page.nodes.some(node => node.path === '2'), false)
    assert.equal(client.calls.slice(callsBefore).some(call => call.action === 'get_image'), false)
    assert.equal(client.calls.slice(callsBefore).filter(call => call.action === 'get_forward_msg').length, 1)

    const last = await runtime.readForward({ forwardId: 'root-id', limit: 10, offset: 3 })
    assert.deepEqual(last.nodes.map(node => node.path), ['2'])
    assert.equal(last.hasMore, false)
    assert.equal(last.nodes[0].images[0].status, 'downloaded')
  })
})

test('qq_forward permission follows chat history scope: non-owners are limited to their current chat and cannot use a bare forward_id', async () => {
  await withTempDir(async dir => {
    const client = makeClient()
    const runtime = makeRuntime(dir, client)
    runtime.currentInboundText = GROUP_ENVELOPE

    const allowed = await runtime.readForward({ chat: 'group:900', messageId: 'm-group', limit: 0 })
    assert.equal(allowed.via, 'message_id')
    assert.equal(allowed.chat, 'group:900')
    assert.equal(allowed.totalNodes, 4)

    await assert.rejects(
      runtime.readForward({ chat: 'group:901', messageId: 'm-mismatch' }),
      error => error.code === 'HISTORY_FORBIDDEN' && /permission denied/.test(error.message),
    )
    await assert.rejects(
      runtime.readForward({ chat: 'group:900', messageId: 'm-mismatch' }),
      /belongs to group:901, not group:900/,
    )
    await assert.rejects(
      runtime.readForward({ forwardId: 'root-id' }),
      error => error.code === 'FORWARD_FORBIDDEN' && /bare forward_id is owner-only/.test(error.message),
    )

    const tool = buildForwardTool(runtime)
    await assert.rejects(
      tool.execute({ forward_id: 'root-id' }, { agent: { id: 'supervisor-self' }, signal: new AbortController().signal }),
      error => error.code === 'FORWARD_FORBIDDEN',
    )
    await assert.rejects(
      tool.execute({ forward_id: 'root-id' }, { agent: { id: 'ordinary-session' }, signal: new AbortController().signal }),
      /available only to the QQ supervisor session/,
    )

    runtime.currentInboundText = '<dsh-session-completions count="1">后台任务完成通知</dsh-session-completions>'
    await assert.rejects(
      runtime.readForward({ forwardId: 'root-id' }),
      error => error.code === 'HISTORY_FORBIDDEN',
    )
  })
})

test('qq_forward image failure is reported per image without losing the text node', async () => {
  await withTempDir(async dir => {
    const client = makeClient()
    client.call = async (action, params) => {
      if (action === 'get_forward_msg') {
        return {
          messages: [{
            sender: { user_id: 30001, nickname: '图失败' },
            time: 1_700_000_000,
            message: [
              { type: 'text', data: { text: '文字仍在' } },
              { type: 'image', data: { summary: '坏图', url: 'file:///definitely/not/here.png' } },
            ],
          }],
        }
      }
      throw new Error(`unexpected ${action} ${JSON.stringify(params)}`)
    }
    const runtime = makeRuntime(dir, client)
    const result = await runtime.readForward({ forwardId: 'root-id', limit: 10 })
    assert.equal(result.totalNodes, 1)
    assert.match(result.nodes[0].text, /文字仍在/)
    assert.equal(result.nodes[0].images[0].status, 'failed')
    assert.equal(result.nodes[0].images[0].name, '坏图')
    assert.equal(typeof result.nodes[0].images[0].error, 'string')
  })
})
