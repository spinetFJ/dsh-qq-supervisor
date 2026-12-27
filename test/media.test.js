import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { resolveConfig } from '../src/config.js'
import { readMediaSource, saveMediaBytes, sniffImageType } from '../src/media.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { buildTools } from '../src/tools/index.js'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-media-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

async function withServer(handler, fn) {
  const server = http.createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  try {
    return await fn(url)
  } finally {
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
  }
}

function bytesHandler(bytes, type = 'application/octet-stream') {
  return (request, response) => {
    response.writeHead(200, {
      'content-type': type,
      'content-length': bytes.length,
      connection: 'close',
    })
    response.end(bytes)
  }
}

/** Minimal in-memory storageDomain for runtime methods that read/write tables. */
function installFakeDomain(runtime) {
  const tables = new Map()
  runtime.domain = {
    table(name) {
      if (!tables.has(name)) {
        const map = new Map()
        tables.set(name, {
          map,
          api: {
            get: key => map.get(key),
            put: async (key, value) => { map.set(key, value) },
            update: async (key, change) => {
              const next = change(map.get(key))
              map.set(key, next)
              return next
            },
            entries: () => map.entries(),
          },
        })
      }
      return tables.get(name).api
    },
  }
  return { table: name => tables.get(name)?.map }
}

function makeRuntime(cwd, { client, config = {}, services = {} } = {}) {
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get(name) { return services[name] },
  }
  const runtime = new QQSupervisorRuntime(ctx, {
    cwd,
    historyFile: path.join(cwd, 'state', 'history.sqlite'),
    ...config,
  })
  runtime.sessionId = 'supervisor-test'
  runtime.client = client
  const domain = installFakeDomain(runtime)
  return { runtime, domain }
}

function downloadRow(overrides = {}) {
  return {
    id: 'att-1',
    kind: 'image',
    name: '动画表情',
    file: 'a.jpg',
    fileId: 'fid-1',
    chatKey: 'private:1',
    messageId: 'm1',
    status: 'pending',
    ...overrides,
  }
}

test('media byte helpers sniff formats and store content-addressed files', async () => {
  assert.deepEqual(sniffImageType(PNG), { ext: '.png', mime: 'image/png' })
  assert.equal(sniffImageType(Buffer.from('plain text')), undefined)
  await withTempDir(async dir => {
    const first = await saveMediaBytes(dir, { kind: 'image', name: 'whatever.bin', bytes: PNG })
    assert.match(first.path, /\/images\/[0-9a-f]{32}\.png$/)
    assert.equal(first.kind, 'image')
    assert.equal(first.cached, false)
    const second = await saveMediaBytes(dir, { kind: 'image', name: 'another', bytes: PNG })
    assert.equal(second.path, first.path)
    assert.equal(second.cached, true)
    assert.deepEqual(await fs.readFile(first.path), PNG)

    const note = await saveMediaBytes(dir, { kind: 'file', name: 'notes.txt', bytes: Buffer.from('hello') })
    assert.match(note.path, /\/files\/[0-9a-f]{32}\.txt$/)
    await assert.rejects(
      saveMediaBytes(dir, { kind: 'image', name: 'fake.jpg', bytes: Buffer.from('not an image') }),
      /unsupported image format/,
    )
  })
})

test('readMediaSource decodes base64 and enforces the byte cap', async () => {
  const decoded = await readMediaSource(`base64://${PNG.toString('base64')}`, {
    maxBytes: 1024 * 1024,
    timeoutMs: 1_000,
  })
  assert.deepEqual(decoded, PNG)
  await assert.rejects(
    readMediaSource(`base64://${PNG.toString('base64')}`, { maxBytes: 8, timeoutMs: 1_000 }),
    /exceeds the 8-byte limit/,
  )
})

test('qq_media downloads an image through the get_image fallback and caches it', async () => {
  await withTempDir(async dir => {
    await withServer(bytesHandler(PNG, 'image/png'), async url => {
      const calls = []
      const client = {
        ready: true,
        selfId: '10000',
        async call(action, params) {
          calls.push([action, params])
          if (action === 'get_image') return { url: `${url}/a.png` }
          throw new Error(`unexpected OneBot action ${action}`)
        },
      }
      const { runtime, domain } = makeRuntime(dir, { client })
      await runtime.domain.table('media').put('att-1', downloadRow())
      const result = await runtime.downloadAttachments(['att-1'], new AbortController().signal)
      assert.equal(result.results.length, 1)
      const item = result.results[0]
      assert.equal(item.ok, true)
      assert.match(item.path, /\.qq-media\/images\/[0-9a-f]{32}\.png$/)
      assert.equal(item.bytes, PNG.length)
      assert.deepEqual(await fs.readFile(item.path), PNG)
      assert.deepEqual(calls[0], ['get_image', { file_id: 'fid-1', file: 'a.jpg' }])
      assert.equal(domain.table('media').get('att-1').status, 'downloaded')

      const callCount = calls.length
      const cached = await runtime.downloadAttachments(['att-1'])
      assert.equal(cached.results[0].ok, true)
      assert.equal(cached.results[0].path, item.path)
      assert.equal(calls.length, callCount)
    })
  })
})

test('a failed direct URL falls back to a refreshed OneBot URL', async () => {
  await withTempDir(async dir => {
    await withServer((request, response) => {
      if (request.url.startsWith('/expired')) {
        response.writeHead(403, { connection: 'close' })
        response.end('expired')
        return
      }
      response.writeHead(200, { 'content-type': 'image/png', 'content-length': PNG.length, connection: 'close' })
      response.end(PNG)
    }, async url => {
      const client = {
        ready: true,
        selfId: '10000',
        calls: [],
        async call(action, params) {
          this.calls.push([action, params])
          if (action === 'get_image') return { url: `${url}/fresh.png` }
          throw new Error(`unexpected OneBot action ${action}`)
        },
      }
      const { runtime } = makeRuntime(dir, { client })
      await runtime.domain.table('media').put('att-expired', downloadRow({
        id: 'att-expired', url: `${url}/expired`,
      }))
      const result = await runtime.downloadAttachments(['att-expired'])
      assert.equal(result.results[0].ok, true)
      assert.deepEqual(await fs.readFile(result.results[0].path), PNG)
      assert.equal(client.calls[0][0], 'get_image')
    })
  })
})

test('a group file is resolved through get_group_file_url and saved with a safe extension', async () => {
  await withTempDir(async dir => {
    const bytes = Buffer.from('quarterly report bytes\n', 'utf8')
    await withServer(bytesHandler(bytes), async url => {
      const calls = []
      const client = {
        ready: true,
        selfId: '10000',
        async call(action, params) {
          calls.push([action, params])
          if (action === 'get_group_file_url') return { url: `${url}/report` }
          throw new Error(`unexpected OneBot action ${action}`)
        },
      }
      const { runtime, domain } = makeRuntime(dir, { client })
      await runtime.domain.table('media').put('att-file', downloadRow({
        id: 'att-file', kind: 'file', name: 'report.pdf', file: 'report.pdf', fileId: 'F9', busid: '102',
        chatKey: 'group:900', messageId: 'm2',
      }))
      const result = await runtime.downloadAttachments(['att-file'])
      const item = result.results[0]
      assert.equal(item.ok, true)
      assert.match(item.path, /\.qq-media\/files\/[0-9a-f]{32}\.pdf$/)
      assert.deepEqual(await fs.readFile(item.path), bytes)
      assert.deepEqual(calls[0], ['get_group_file_url', { group_id: 900, file_id: 'F9', busid: 102 }])
      assert.equal(domain.table('media').get('att-file').status, 'downloaded')
    })
  })
})

test('an image response with unsupported bytes fails and records the failure', async () => {
  await withTempDir(async dir => {
    await withServer(bytesHandler(Buffer.from('not an image')), async url => {
      const { runtime, domain } = makeRuntime(dir)
      await runtime.domain.table('media').put('att-bad', downloadRow({ id: 'att-bad', file: undefined, fileId: undefined, url: url }))
      const result = await runtime.downloadAttachments(['att-bad'])
      assert.equal(result.results[0].ok, false)
      assert.match(result.results[0].error, /unsupported image format/)
      assert.equal(domain.table('media').get('att-bad').status, 'failed')
      assert.equal((await runtime.downloadAttachments(['missing'])).results[0].ok, false)
    })
  })
})

test('mediaDownload=false disables qq_media downloads explicitly', async () => {
  await withTempDir(async dir => {
    const { runtime } = makeRuntime(dir, { config: { mediaDownload: false } })
    await runtime.domain.table('media').put('att-off', downloadRow({ id: 'att-off' }))
    const result = await runtime.downloadAttachments(['att-off'])
    assert.equal(result.results[0].ok, false)
    assert.match(result.results[0].error, /disabled/)
  })
})

test('fetchRemoteHistory includes self messages and remembers attachment metadata', async () => {
  await withTempDir(async dir => {
    const calls = []
    const client = {
      ready: true,
      selfId: '10000',
      async call(action, params) {
        calls.push([action, params])
        if (action !== 'get_group_msg_history') throw new Error(`unexpected action ${action}`)
        return {
          messages: [
            {
              message_id: 101,
              message_seq: 501,
              time: 1_700_000_000,
              sender: { user_id: 20001, nickname: '小明' },
              message: [
                { type: 'text', data: { text: '看图' } },
                { type: 'image', data: { file: 'remote.jpg', file_id: 'remote-img', url: 'https://example.test/remote.jpg' } },
              ],
            },
            {
              message_id: 102,
              message_seq: 500,
              time: 1_700_000_010,
              sender: { user_id: 10000, nickname: '我' },
              message: '收到',
            },
          ],
        }
      },
    }
    const { runtime } = makeRuntime(dir, { client })
    const messages = await runtime.fetchRemoteHistory('group:300', { limit: 5, messageSeq: '500' })
    assert.deepEqual(calls, [['get_group_msg_history', { group_id: 300, count: 5, message_seq: '500' }]])
    assert.equal(messages.length, 2)
    assert.equal(messages[0].text, '看图 [图片]')
    assert.equal(messages[0].messageSeq, '501')
    assert.equal(messages[0].attachments.length, 1)
    assert.equal(messages[0].attachments[0].kind, 'image')
    assert.match(messages[0].attachments[0].id, /^att-[0-9a-f]{16}$/)
    assert.equal(messages[1].senderId, '10000')
    assert.equal(messages[1].text, '收到')
    const stored = runtime.domain.table('media').get(messages[0].attachments[0].id)
    assert.equal(stored.url, 'https://example.test/remote.jpg')
    assert.equal(stored.status, 'pending')
    assert.equal('url' in messages[0].attachments[0], false, 'raw URLs are not exposed in history results')
    runtime.client = undefined
    await assert.rejects(runtime.fetchRemoteHistory('group:300'), /not connected/)
  })
})

test('qq_cd changes the session working directory through the official service', async () => {
  await withTempDir(async dir => {
    const first = path.join(dir, 'first')
    const second = path.join(dir, 'second')
    const third = path.join(dir, 'third')
    await fs.mkdir(first, { recursive: true })
    await fs.mkdir(second, { recursive: true })
    await fs.mkdir(third, { recursive: true })
    await fs.writeFile(path.join(first, 'MEMORY.md'), 'memory to move', 'utf8')
    await fs.mkdir(path.join(first, '.qq-media', 'images'), { recursive: true })
    await fs.writeFile(path.join(first, '.qq-media', 'images', 'old.png'), PNG)
    await fs.mkdir(path.join(first, '.qq-stickers'), { recursive: true })
    await fs.writeFile(path.join(first, '.qq-stickers', 'cat.png'), PNG)
    let current = first
    const service = {
      get(session) {
        assert.equal(session, agent.session)
        return current
      },
      async set(givenAgent, target) {
        assert.equal(givenAgent, agent)
        current = path.resolve(target)
        return current
      },
    }
    const { runtime } = makeRuntime(first, { services: { workingDirectory: service } })
    const agent = { id: 'supervisor-test', session: { id: 'session-1' } }
    assert.deepEqual(await runtime.changeWorkingDirectory(agent), { cwd: first })
    const moved = await runtime.changeWorkingDirectory(agent, second)
    assert.equal(moved.cwd, second)
    assert.equal(moved.previous, first)
    assert.equal(moved.migration.migrated, true)
    assert.equal(moved.migration.to, second)
    assert.equal(runtime.workspaceRoot, second)
    assert.equal(runtime.memoryPath, path.join(second, 'MEMORY.md'))
    assert.equal(await fs.readFile(path.join(second, 'MEMORY.md'), 'utf8'), 'memory to move')
    assert.equal(await fs.stat(path.join(second, '.qq-media', 'images', 'old.png')).then(info => info.isFile()), true)
    assert.equal(await fs.stat(path.join(second, '.qq-stickers', 'cat.png')).then(info => info.isFile()), true)
    await assert.rejects(fs.stat(path.join(first, 'MEMORY.md')))

    const tool = buildTools(runtime).find(candidate => candidate.name === 'qq_cd')
    const next = await tool.execute({ path: third }, { agent, signal: new AbortController().signal })
    assert.equal(next.cwd, third)
    assert.equal(next.previous, second)
    assert.equal(next.migration.to, third)
    assert.equal(runtime.workspaceRoot, third)
    assert.equal(await fs.readFile(path.join(third, 'MEMORY.md'), 'utf8'), 'memory to move')
    assert.equal(await fs.stat(path.join(third, '.qq-stickers', 'cat.png')).then(info => info.isFile()), true)
    assert.deepEqual(await runtime.changeWorkingDirectory(agent), { cwd: third })
  })
})

test('a qq_cd workspace root is restored from persisted meta only while config.cwd matches', async () => {
  await withTempDir(async dir => {
    const configured = path.join(dir, 'configured')
    const migrated = path.join(dir, 'migrated')
    await fs.mkdir(configured)
    await fs.mkdir(migrated)
    const { runtime } = makeRuntime(configured)
    await runtime.restoreWorkspaceRoot({ workspaceCwd: migrated, workspaceConfigCwd: configured })
    assert.equal(runtime.workspaceRoot, migrated)
    assert.equal(runtime.memoryPath, path.join(migrated, 'MEMORY.md'))
    assert.equal(runtime.personaPath, path.join(migrated, 'PERSONA.md'))
    assert.equal(runtime.mediaRoot, path.join(migrated, '.qq-media'))
    assert.equal(runtime.lastStickerRoot, path.join(migrated, '.qq-stickers'))

    const different = path.join(dir, 'different')
    await fs.mkdir(different)
    const other = makeRuntime(configured).runtime
    await other.restoreWorkspaceRoot({ workspaceCwd: migrated, workspaceConfigCwd: different })
    assert.equal(other.workspaceRoot, configured)
    await other.restoreWorkspaceRoot({ workspaceCwd: path.join(dir, 'missing'), workspaceConfigCwd: configured })
    assert.equal(other.workspaceRoot, configured)
  })
})

test('qq_chat send attaches a cached sticker as an image segment and remains idempotent', async () => {
  await withTempDir(async dir => {
    await fs.mkdir(path.join(dir, '.qq-stickers'), { recursive: true })
    await fs.writeFile(path.join(dir, '.qq-stickers', 'cat.png'), PNG)
    const calls = []
    const client = {
      async call(action, params) {
        calls.push({ action, params })
        return { message_id: `msg-${calls.length}` }
      },
    }
    const { runtime } = makeRuntime(dir, { client })
    const result = await runtime.sendQQ({ chat: 'private:1', text: '', sticker: 'cat', callId: 'sticker-call-1' })
    assert.equal(result.status, 'confirmed')
    assert.deepEqual(result.sticker, { name: 'cat', file: 'cat.png' })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].action, 'send_private_msg')
    assert.equal(calls[0].params.user_id, 1)
    assert.deepEqual(calls[0].params.message, [{
      type: 'image',
      data: { file: `base64://${PNG.toString('base64')}`, sub_type: 1 },
    }])

    const cached = await runtime.sendQQ({ chat: 'private:1', text: '', sticker: 'cat', callId: 'sticker-call-1' })
    assert.equal(cached.cached, true)
    assert.equal(calls.length, 1)

    const caption = await runtime.sendQQ({
      chat: 'group:2', text: 'hello', sticker: 'cat', at: ['100'], callId: 'sticker-call-2',
    })
    assert.equal(caption.status, 'confirmed')
    assert.deepEqual(calls[1].params.message.map(segment => segment.type), ['at', 'text', 'image', 'text'])
    await assert.rejects(
      runtime.sendQQ({ chat: 'private:1', text: '', sticker: 'missing' }),
      /sticker not found/,
    )

    const tool = buildTools(runtime).find(candidate => candidate.name === 'qq_chat')
    const viaTool = await tool.execute(
      { action: 'send', chat: 'private:1', sticker: 'cat' },
      { agent: { id: 'supervisor-test' }, callId: 'sticker-tool-1', signal: new AbortController().signal },
    )
    assert.equal(viaTool.status, 'confirmed')
  })
})

test('qq_sticker saves a local image, lists it and removes it', async () => {
  await withTempDir(async dir => {
    await fs.mkdir(path.join(dir, 'incoming'), { recursive: true })
    await fs.writeFile(path.join(dir, 'incoming', '猫猫.png'), PNG)
    const { runtime } = makeRuntime(dir)
    const tool = buildTools(runtime).find(candidate => candidate.name === 'qq_sticker')
    const agent = { id: 'supervisor-test', session: { id: 's' } }
    const exec = { agent, signal: new AbortController().signal }
    const saved = await tool.execute({ action: 'save', path: 'incoming/猫猫.png', name: '猫猫' }, exec)
    assert.equal(saved.file, '猫猫.png')
    assert.equal(saved.created, true)
    assert.deepEqual(await fs.readFile(path.join(dir, '.qq-stickers', '猫猫.png')), PNG)
    const listed = await tool.execute({ action: 'list', query: '猫猫' }, exec)
    assert.equal(listed.total, 1)
    assert.equal(listed.stickers[0].file, '猫猫.png')
    const removed = await tool.execute({ action: 'remove', sticker: '猫猫' }, exec)
    assert.equal(removed.file, '猫猫.png')
    assert.equal((await runtime.stickerList()).total, 0)
  })
})

test('qq_sticker can copy a downloaded QQ attachment into the cache', async () => {
  await withTempDir(async dir => {
    await withServer(bytesHandler(PNG, 'image/png'), async url => {
      const client = {
        ready: true,
        selfId: '10000',
        async call(action) {
          if (action === 'get_image') return { url: `${url}/sticker.png` }
          throw new Error(`unexpected OneBot action ${action}`)
        },
      }
      const { runtime } = makeRuntime(dir, { client })
      await runtime.domain.table('media').put('att-sticker', downloadRow({ id: 'att-sticker' }))
      const tool = buildTools(runtime).find(candidate => candidate.name === 'qq_sticker')
      const saved = await tool.execute(
        { action: 'save', attachment_id: 'att-sticker', name: '笑死' },
        { agent: { id: 'supervisor-test', session: { id: 's' } }, signal: new AbortController().signal },
      )
      assert.equal(saved.file, '笑死.png')
      assert.deepEqual(await fs.readFile(saved.path), PNG)
    })
  })
})

test('changing stickerDir moves the existing sticker cache', async () => {
  await withTempDir(async dir => {
    let setting = '.qq-stickers'
    const holder = { get: () => setting, set: next => { setting = next } }
    await fs.mkdir(path.join(dir, '.qq-stickers'), { recursive: true })
    await fs.writeFile(path.join(dir, '.qq-stickers', 'cat.png'), PNG)
    const { runtime } = makeRuntime(dir, { config: { stickerDir: holder } })
    assert.equal(runtime.lastStickerRoot, path.join(dir, '.qq-stickers'))
    holder.set('assets/stickers')
    await runtime.relocateStickerCacheIfNeeded()
    assert.equal(runtime.lastStickerRoot, path.join(dir, 'assets', 'stickers'))
    await assert.rejects(fs.stat(path.join(dir, '.qq-stickers', 'cat.png')))
    assert.deepEqual(await fs.readFile(path.join(dir, 'assets', 'stickers', 'cat.png')), PNG)
    assert.equal((await runtime.stickerList()).total, 1)
  })
})

test('resolveConfig keeps media defaults and explicit media options', () => {
  const config = resolveConfig({})
  assert.equal(config.mediaDir, '.qq-media')
  assert.equal(config.mediaDownload, true)
  assert.equal(config.mediaDownloadAmbient, false)
  assert.equal(config.mediaMaxBytes, 50 * 1024 * 1024)
  assert.equal(config.mediaTimeoutMs, 30_000)
  const explicit = resolveConfig({ mediaDir: 'shared', mediaDownload: false, mediaDownloadAmbient: true, mediaMaxBytes: 4096, mediaTimeoutMs: 5000 })
  assert.equal(explicit.mediaDir, 'shared')
  assert.equal(explicit.mediaDownload, false)
  assert.equal(explicit.mediaDownloadAmbient, true)
  assert.equal(explicit.mediaMaxBytes, 4096)
  assert.equal(explicit.mediaTimeoutMs, 5000)
  assert.equal(config.stickerDir, '.qq-stickers')
  assert.equal(config.stickerMaxBytes, 8 * 1024 * 1024)
  assert.equal(config.stickerMaxCount, 200)
})
